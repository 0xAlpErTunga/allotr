// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

/// @title SpendController
/// @notice Kullanıcının cüzdanındaki paraya dokunmadan AI agent'lara limitli, iptal edilebilir, hiyerarşik
///         harcama izni verir. "Doldurma" (topUp) parayı kullanıcının cüzdanından DOĞRUDAN izindeki agent'ın
///         adresine aktarır; kontrat hiçbir zaman token tutmaz.
/// @dev Tasarım: docs/design/spend-controller.md
///      - Zincirde uygulanan sınırlar: dönemsel limit, toplam limit, zorunlu bitiş tarihi.
///      - Alt izinden yapılan doldurma tüm üst izinlerin sayaçlarına işlenir (alt agent üst limiti aşamaz).
///      - Yönetici, duraklatma, yükseltme YOK. Yeni sürüm = yeni adres.
///      - Kullanıcı ve agent'lar ETH tutmak zorunda değil: her işlemin imzalı (EIP-712) bir sürümü var;
///        imzayı herhangi biri (ör. relay) zincire gönderebilir.
///      - İmzalı işlemlerde isteğe bağlı gönderim ücreti (relay'in gas'ı ve hizmeti): imzalayan ücreti ve alıcısını
///        imzalar, ücret sahibin cüzdanından alıcıya DOĞRUDAN gider. Doldurma ve alt izinde ücret iznin (alt izinde
///        üst iznin) limitlerinden düşer; kök izinde limitten bağımsızdır (sahip kendisi imzalar, allowance'tan çekilir).
///        Kendi gönderdiğin işlemler (createGrant, createSubGrant, topUp) ücretsizdir.
contract SpendController is EIP712, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    // ─────────────────────────────────────────────────────────────────────
    // Tipler
    // ─────────────────────────────────────────────────────────────────────

    /// @notice İzin oluştururken verilen parametreler (token kök izinde ayrı verilir, alt izin üstünden devralır).
    struct GrantParams {
        address agent; // doldurmanın TEK alıcısı ve doldurma isteğini imzalayan adres
        uint96 periodLimit; // dönem başına en fazla (0 = dönemsel limit yok)
        uint32 period; // dönem uzunluğu, saniye (periodLimit varsa zorunlu)
        uint96 totalLimit; // izin boyunca toplam en fazla (0 = toplam limit yok)
        uint40 expiry; // bu andan SONRA izin geçersiz (zorunlu)
        bool canDelegate; // agent alt izin oluşturabilir mi (orkestratör)
    }

    /// @notice EIP-2612 permit imzası (createGrantWithPermit: permit + izin + ücret tek işlemde).
    struct PermitData {
        uint256 value;
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    /// @dev Depolama düzeni: doldurmada okunan/yazılan alanlar mümkün olduğunca az sayıda yuvada.
    struct Grant {
        // yuva 0
        address owner; // parayı veren kullanıcı (alt izinlerde kökten kopyalanır)
        uint40 expiry;
        uint32 period;
        uint8 depth; // kök = 0
        bool canDelegate;
        // yuva 1
        address agent;
        uint96 periodLimit;
        // yuva 2
        address token;
        uint96 totalLimit;
        // yuva 3
        uint256 parent; // kök izinde 0
        // yuva 4 — durum: doldurma başına TEK depolama yazımı
        uint96 spent; // izin boyunca toplam doldurulan
        uint96 spentInPeriod; // içinde bulunulan dönemde doldurulan
        uint40 periodStart; // içinde bulunulan dönemin başlangıcı
        bool revoked;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Sabitler ve durum
    // ─────────────────────────────────────────────────────────────────────

    /// @notice En fazla izin derinliği (kök dahil). Doldurmada zincirin tamamı gezildiği için gas sınırı.
    uint8 public constant MAX_DEPTH = 4;

    bytes32 public constant CREATE_GRANT_TYPEHASH = keccak256(
        "CreateGrant(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)"
    );
    bytes32 public constant CREATE_SUBGRANT_TYPEHASH = keccak256(
        "CreateSubGrant(uint256 parentId,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)"
    );
    bytes32 public constant TOP_UP_TYPEHASH =
        keccak256("TopUp(uint256 grantId,uint256 amount,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)");
    bytes32 public constant REVOKE_TYPEHASH =
        keccak256("Revoke(uint256 grantId,address signer,bytes32 nonce,uint256 deadline)");

    /// @notice Son oluşturulan iznin numarası (numaralar 1'den başlar; 0 = "üst izin yok").
    uint256 public grantCount;

    mapping(uint256 grantId => Grant) internal _grants;

    /// @notice Kullanılmış imza nonce'ları (EIP-3009 gibi sırasız, rastgele 32 bayt).
    mapping(address signer => mapping(bytes32 nonce => bool)) public nonceUsed;

    // ─────────────────────────────────────────────────────────────────────
    // Olaylar ve hatalar
    // ─────────────────────────────────────────────────────────────────────

    event GrantCreated(
        uint256 indexed grantId,
        uint256 indexed parentId,
        address indexed owner,
        address agent,
        address token,
        uint96 periodLimit,
        uint32 period,
        uint96 totalLimit,
        uint40 expiry,
        bool canDelegate
    );
    event ToppedUp(uint256 indexed grantId, address indexed agent, uint256 amount);
    event FeePaid(uint256 indexed grantId, address indexed recipient, uint256 fee);
    event Revoked(uint256 indexed grantId, address indexed by);
    event NonceInvalidated(address indexed signer, bytes32 indexed nonce);

    error InvalidParams(string reason);
    error UnknownGrant(uint256 grantId);
    error GrantInactive(uint256 grantId); // iptal edilmiş ya da süresi dolmuş (zincirdeki herhangi bir halka)
    error NotAuthorized();
    error NotDelegable(uint256 parentId);
    error MaxDepthExceeded();
    error ExceedsParent(string field);
    error PeriodLimitExceeded(uint256 grantId, uint256 available);
    error TotalLimitExceeded(uint256 grantId, uint256 available);
    error ZeroAmount();
    error SignatureExpired();
    error NonceAlreadyUsed();
    error InvalidSignature();

    constructor() EIP712("Allotr SpendController", "1") {}

    // ─────────────────────────────────────────────────────────────────────
    // İzin oluşturma
    // ─────────────────────────────────────────────────────────────────────

    /// @notice Kök izin: çağıran (msg.sender) kendi cüzdanından `p.agent`'a izin verir.
    /// @dev Doldurmanın çalışması için ayrıca token'da bu kontrata allowance (approve/permit) gerekir.
    function createGrant(address token, GrantParams calldata p) external returns (uint256 grantId) {
        return _createRoot(msg.sender, token, p);
    }

    /// @notice Kök izin, sahibin imzasıyla (sahibin ETH tutması gerekmez; imzayı herkes gönderebilir).
    /// @param fee         gönderim ücreti (0 olabilir); sahibin cüzdanından `feeRecipient`'a, bu kontrata verilmiş
    ///                    allowance'tan çekilir. İznin limitlerinden düşmez.
    function createGrantWithSig(
        address owner,
        address token,
        GrantParams calldata p,
        uint256 fee,
        address feeRecipient,
        bytes32 nonce,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant returns (uint256 grantId) {
        _useSignature(owner, _createGrantHash(owner, token, p, fee, feeRecipient, nonce, deadline), nonce, deadline, signature);
        grantId = _createRoot(owner, token, p);
        _payFee(grantId, token, owner, fee, feeRecipient);
    }

    /// @notice createGrantWithSig + token permit'i TEK işlemde. Relay önce simüle eder: sahibin ücreti ödeyecek
    ///         bakiyesi/izni yoksa hiçbir işlem gönderilmez (geçerli ama karşılıksız permit'lerle relay'in gas'ını
    ///         tüketme saldırısı kapanır). Permit başkası tarafından önce gönderildiyse hata yutulur: allowance
    ///         yetiyorsa işlem devam eder, yetmiyorsa ücret transferinde geri alınır.
    function createGrantWithPermit(
        address owner,
        address token,
        GrantParams calldata p,
        uint256 fee,
        address feeRecipient,
        bytes32 nonce,
        uint256 deadline,
        bytes calldata signature,
        PermitData calldata permit
    ) external nonReentrant returns (uint256 grantId) {
        _useSignature(owner, _createGrantHash(owner, token, p, fee, feeRecipient, nonce, deadline), nonce, deadline, signature);
        grantId = _createRoot(owner, token, p); // token doğrulaması permit çağrısından önce
        try IERC20Permit(token).permit(owner, address(this), permit.value, permit.deadline, permit.v, permit.r, permit.s) {}
            catch {}
        _payFee(grantId, token, owner, fee, feeRecipient);
    }

    /// @notice Alt izin: üst iznin agent'ı (orkestratör) kendi izninden daha dar bir izin oluşturur.
    function createSubGrant(uint256 parentId, GrantParams calldata p) external returns (uint256 grantId) {
        return _createSub(msg.sender, parentId, p);
    }

    /// @notice Alt izin, üst iznin agent'ının imzasıyla.
    /// @param fee gönderim ücreti (0 olabilir); sahibin cüzdanından alınır ve ÜST iznin zincirinin limitlerinden
    ///            düşer: agent ücretler yoluyla sahibin parasını kendi limitinin ötesinde harcatamaz.
    function createSubGrantWithSig(
        uint256 parentId,
        GrantParams calldata p,
        uint256 fee,
        address feeRecipient,
        bytes32 nonce,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant returns (uint256 grantId) {
        address parentAgent = _existing(parentId).agent;
        _useSignature(parentAgent, _createSubGrantHash(parentId, p, fee, feeRecipient, nonce, deadline), nonce, deadline, signature);
        grantId = _createSub(parentAgent, parentId, p); // üst zincirin etkin olduğunu da kontrol eder
        if (fee != 0) {
            uint96 amt = fee.toUint96();
            uint256 id = parentId;
            while (id != 0) {
                Grant storage g = _grants[id];
                _consume(id, g, amt);
                id = g.parent;
            }
            Grant storage parent = _grants[parentId];
            _payFee(grantId, parent.token, parent.owner, fee, feeRecipient);
        }
    }

    // ─────────────────────────────────────────────────────────────────────
    // Doldurma
    // ─────────────────────────────────────────────────────────────────────

    /// @notice İznin agent'ı kendi harcama cüzdanını doldurur. Para sahibin cüzdanından DOĞRUDAN agent'a gider.
    function topUp(uint256 grantId, uint256 amount) external {
        if (msg.sender != _existing(grantId).agent) revert NotAuthorized();
        _topUp(grantId, amount, 0, address(0));
    }

    /// @notice Doldurma, agent'ın imzasıyla (agent'ın ETH tutması gerekmez). Alıcı yine izindeki agent'tır:
    ///         imzayı gönderen (relay) parayı başka bir yere yönlendiremez.
    /// @param fee         gönderim ücreti (relay'in gas'ı ve hizmeti); 0 olabilir. Sahibin cüzdanından `feeRecipient`'a
    ///                    gider ve limitlerden tutarla birlikte düşer.
    /// @param feeRecipient ücretin alıcısı; imzaya dahil olduğu için imzayı başkası gönderse de ücret ona gitmez.
    function topUpWithSig(
        uint256 grantId,
        uint256 amount,
        uint256 fee,
        address feeRecipient,
        bytes32 nonce,
        uint256 deadline,
        bytes calldata signature
    ) external {
        address agent = _existing(grantId).agent;
        _useSignature(
            agent,
            keccak256(abi.encode(TOP_UP_TYPEHASH, grantId, amount, fee, feeRecipient, nonce, deadline)),
            nonce,
            deadline,
            signature
        );
        _topUp(grantId, amount, fee, feeRecipient);
    }

    // ─────────────────────────────────────────────────────────────────────
    // İptal
    // ─────────────────────────────────────────────────────────────────────

    /// @notice İzni kalıcı olarak iptal eder. Yetkili: sahip, iznin kendi agent'ı ya da herhangi bir üst iznin agent'ı.
    ///         Alt izinler ayrıca iptal edilmez; doldurmada zincir kontrol edildiği için kendiliğinden geçersizdir.
    function revoke(uint256 grantId) external {
        _revoke(msg.sender, grantId);
    }

    /// @notice İptal, yetkili bir tarafın imzasıyla (ör. ETH'si olmayan kullanıcı).
    function revokeWithSig(uint256 grantId, address signer, bytes32 nonce, uint256 deadline, bytes calldata signature)
        external
    {
        _useSignature(signer, keccak256(abi.encode(REVOKE_TYPEHASH, grantId, signer, nonce, deadline)), nonce, deadline, signature);
        _revoke(signer, grantId);
    }

    /// @notice Henüz gönderilmemiş bir imzayı geçersiz kılar (ör. relay'e verilmiş ama vazgeçilmiş istek).
    function invalidateNonce(bytes32 nonce) external {
        if (nonceUsed[msg.sender][nonce]) revert NonceAlreadyUsed();
        nonceUsed[msg.sender][nonce] = true;
        emit NonceInvalidated(msg.sender, nonce);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Okuma
    // ─────────────────────────────────────────────────────────────────────

    function getGrant(uint256 grantId) external view returns (Grant memory) {
        return _existing(grantId);
    }

    /// @notice Şu an bu izinden doldurulabilecek en fazla tutar (zincirdeki tüm halkaların limitleri, iptal ve
    ///         süre dikkate alınır). Sahibin bakiyesi ve allowance'ı DAHİL DEĞİL; onları token'dan okuyun.
    function available(uint256 grantId) external view returns (uint256 amount) {
        amount = type(uint256).max;
        uint256 id = grantId;
        _existing(id);
        while (id != 0) {
            Grant storage g = _grants[id];
            if (g.revoked || block.timestamp > g.expiry) return 0;
            if (g.totalLimit != 0) amount = _min(amount, uint256(g.totalLimit) - g.spent);
            if (g.periodLimit != 0) {
                (, uint256 inPeriod) = _currentPeriod(g);
                amount = _min(amount, uint256(g.periodLimit) - inPeriod);
            }
            id = g.parent;
        }
    }

    /// @notice EIP-712 alanı ayıracı (istemcilerin imza için kullanması).
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ─────────────────────────────────────────────────────────────────────
    // İç mantık
    // ─────────────────────────────────────────────────────────────────────

    function _createRoot(address owner, address token, GrantParams calldata p) internal returns (uint256 grantId) {
        if (owner == address(0)) revert InvalidParams("owner"); // _existing() sahibi 0 olan izni "yok" sayar
        if (token == address(0) || token.code.length == 0) revert InvalidParams("token");
        _validate(p);
        grantId = _store(owner, token, 0, 0, p);
    }

    function _createSub(address caller, uint256 parentId, GrantParams calldata p) internal returns (uint256 grantId) {
        Grant storage parent = _existing(parentId);
        if (caller != parent.agent) revert NotAuthorized();
        if (!parent.canDelegate) revert NotDelegable(parentId);
        if (parent.depth + 1 >= MAX_DEPTH) revert MaxDepthExceeded();
        _requireChainActive(parentId);
        _validate(p);
        // Alt izin, üst izninin aynı türdeki limitinden geniş olamaz. Alt izin bir limit türünü hiç koymayabilir
        // (ör. orkestratör "günde 1", alt agent "bu görev için toplam 0.10"): doldurmada tüm zincirin sayaçları
        // kontrol edildiği için üstteki limit alt izne de uygulanır. Bu kontroller güvenlik için değil, hiçbir zaman
        // kullanılamayacak yanıltıcı izinlerin oluşmasını engellemek içindir.
        if (p.expiry > parent.expiry) revert ExceedsParent("expiry");
        if (parent.totalLimit != 0 && p.totalLimit > parent.totalLimit) revert ExceedsParent("totalLimit");
        if (parent.periodLimit != 0 && p.periodLimit > parent.periodLimit) revert ExceedsParent("periodLimit");
        grantId = _store(parent.owner, parent.token, parentId, parent.depth + 1, p);
    }

    /// @dev Gönderim ücreti: sahipten alıcıya doğrudan (kontrat token tutmaz). 0 ise bir şey yapmaz.
    function _payFee(uint256 grantId, address token, address owner, uint256 fee, address recipient) internal {
        if (fee == 0) return;
        if (recipient == address(0)) revert InvalidParams("feeRecipient");
        IERC20(token).safeTransferFrom(owner, recipient, fee);
        emit FeePaid(grantId, recipient, fee);
    }

    function _createGrantHash(
        address owner,
        address token,
        GrantParams calldata p,
        uint256 fee,
        address feeRecipient,
        bytes32 nonce,
        uint256 deadline
    ) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                CREATE_GRANT_TYPEHASH, owner, token, p.agent, p.periodLimit, p.period, p.totalLimit, p.expiry,
                p.canDelegate, fee, feeRecipient, nonce, deadline
            )
        );
    }

    function _createSubGrantHash(
        uint256 parentId,
        GrantParams calldata p,
        uint256 fee,
        address feeRecipient,
        bytes32 nonce,
        uint256 deadline
    ) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                CREATE_SUBGRANT_TYPEHASH, parentId, p.agent, p.periodLimit, p.period, p.totalLimit, p.expiry,
                p.canDelegate, fee, feeRecipient, nonce, deadline
            )
        );
    }

    function _validate(GrantParams calldata p) internal view {
        if (p.agent == address(0) || p.agent == address(this)) revert InvalidParams("agent");
        if (p.expiry <= block.timestamp) revert InvalidParams("expiry");
        if ((p.periodLimit == 0) != (p.period == 0)) revert InvalidParams("period");
        if (p.periodLimit == 0 && p.totalLimit == 0) revert InvalidParams("no limit");
    }

    function _store(address owner, address token, uint256 parentId, uint8 depth, GrantParams calldata p)
        internal
        returns (uint256 grantId)
    {
        grantId = ++grantCount;
        Grant storage g = _grants[grantId];
        g.owner = owner;
        g.expiry = p.expiry;
        g.period = p.period;
        g.depth = depth;
        g.canDelegate = p.canDelegate;
        g.agent = p.agent;
        g.periodLimit = p.periodLimit;
        g.token = token;
        g.totalLimit = p.totalLimit;
        g.parent = parentId;
        g.periodStart = uint40(block.timestamp);
        emit GrantCreated(
            grantId, parentId, owner, p.agent, token, p.periodLimit, p.period, p.totalLimit, p.expiry, p.canDelegate
        );
    }

    function _topUp(uint256 grantId, uint256 amount, uint256 fee, address feeRecipient) internal nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (fee != 0 && feeRecipient == address(0)) revert InvalidParams("feeRecipient"); // durum değişmeden önce
        uint96 amt = (amount + fee).toUint96(); // limitlerden tutar + ücret düşer

        // Yapraktan köke: her halka etkin olmalı ve tutar her halkanın limitine sığmalı.
        // Durum transferden ÖNCE güncellenir (CEI); transfer başarısız olursa her şey geri alınır.
        uint256 id = grantId;
        while (id != 0) {
            Grant storage g = _grants[id];
            if (g.revoked || block.timestamp > g.expiry) revert GrantInactive(id);
            _consume(id, g, amt);
            id = g.parent;
        }

        Grant storage leaf = _grants[grantId];
        IERC20(leaf.token).safeTransferFrom(leaf.owner, leaf.agent, amount);
        emit ToppedUp(grantId, leaf.agent, amount);
        _payFee(grantId, leaf.token, leaf.owner, fee, feeRecipient);
    }

    function _consume(uint256 id, Grant storage g, uint96 amt) internal {
        uint96 spent = g.spent;
        if (g.totalLimit != 0 && uint256(spent) + amt > g.totalLimit) {
            revert TotalLimitExceeded(id, uint256(g.totalLimit) - spent);
        }
        (uint40 start, uint256 inPeriod) = _currentPeriod(g);
        if (g.periodLimit != 0 && inPeriod + amt > g.periodLimit) {
            revert PeriodLimitExceeded(id, uint256(g.periodLimit) - inPeriod);
        }
        // spent toplam limitle sınırlı değilse bile uint96 taşmasını SafeCast yakalar (pratikte imkânsız).
        g.spent = (uint256(spent) + amt).toUint96();
        g.spentInPeriod = (inPeriod + amt).toUint96();
        g.periodStart = start;
    }

    /// @dev Sabit pencereler: dönemler iznin oluşturulduğu andan itibaren period uzunluğunda ardışık aralıklardır.
    ///      Dönem değiştiyse sayaç sıfırdan başlar.
    function _currentPeriod(Grant storage g) internal view returns (uint40 start, uint256 inPeriod) {
        start = g.periodStart;
        if (g.period == 0) return (start, g.spentInPeriod);
        uint256 elapsed = block.timestamp - start;
        if (elapsed < g.period) return (start, g.spentInPeriod);
        start = uint40(start + (elapsed / g.period) * g.period);
        return (start, 0);
    }

    function _revoke(address caller, uint256 grantId) internal {
        Grant storage g = _existing(grantId);
        if (g.revoked) return; // zaten iptal: tekrarı zararsız
        bool authorized = caller == g.owner || caller == g.agent;
        uint256 id = g.parent;
        while (!authorized && id != 0) {
            Grant storage up = _grants[id];
            authorized = caller == up.agent;
            id = up.parent;
        }
        if (!authorized) revert NotAuthorized();
        g.revoked = true;
        emit Revoked(grantId, caller);
    }

    function _requireChainActive(uint256 grantId) internal view {
        uint256 id = grantId;
        while (id != 0) {
            Grant storage g = _grants[id];
            if (g.revoked || block.timestamp > g.expiry) revert GrantInactive(id);
            id = g.parent;
        }
    }

    function _useSignature(address signer, bytes32 structHash, bytes32 nonce, uint256 deadline, bytes calldata signature)
        internal
    {
        if (block.timestamp > deadline) revert SignatureExpired();
        if (nonceUsed[signer][nonce]) revert NonceAlreadyUsed();
        // ECDSA (normal hesap) ya da ERC-1271 (akıllı cüzdan, 7702 ile yükseltilmiş hesap dahil).
        if (!SignatureChecker.isValidSignatureNow(signer, _hashTypedDataV4(structHash), signature)) {
            revert InvalidSignature();
        }
        nonceUsed[signer][nonce] = true;
    }

    function _existing(uint256 grantId) internal view returns (Grant storage g) {
        g = _grants[grantId];
        if (g.owner == address(0)) revert UnknownGrant(grantId);
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }
}
