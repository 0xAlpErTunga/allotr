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
/// @notice Gives AI agents capped, revocable, hierarchical spending permissions without touching the money in the
///         user's wallet. A "top-up" moves funds from the user's wallet DIRECTLY to the address of the grant's agent;
///         the contract never holds tokens.
/// @dev Design: docs/design/spend-controller.md
///      - Limits enforced on-chain: periodic limit, total limit, mandatory expiry.
///      - A top-up from a sub-grant is recorded against the counters of every parent grant (a sub-agent cannot
///        exceed a parent limit).
///      - NO admin, pause or upgrade. A new version means a new address.
///      - Users and agents don't need to hold ETH: every action has a signed (EIP-712) variant, and anyone
///        (e.g. a relay) can submit the signature.
///      - Signed actions can carry an optional submission fee (the relay's gas and service): the signer signs the
///        fee and its recipient, and the fee goes from the owner's wallet DIRECTLY to the recipient. For top-ups and
///        sub-grants the fee counts against the grant's limits (for a sub-grant, the parent's); for a root grant it
///        is independent of the limits (the owner signs it, and it is drawn from the allowance).
///        Actions you submit yourself (createGrant, createSubGrant, topUp) are free.
contract SpendController is EIP712, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    // ─────────────────────────────────────────────────────────────────────
    // Types
    // ─────────────────────────────────────────────────────────────────────

    /// @notice Parameters for creating a grant (the token is passed separately for a root grant; a sub-grant
    ///         inherits it from its parent).
    struct GrantParams {
        address agent; // the ONLY recipient of top-ups and the address that signs top-up requests
        uint96 periodLimit; // maximum per period (0 = no periodic limit)
        uint32 period; // period length in seconds (required if periodLimit is set)
        uint96 totalLimit; // maximum over the grant's lifetime (0 = no total limit)
        uint40 expiry; // the grant is invalid AFTER this time (required)
        bool canDelegate; // whether the agent may create sub-grants (orchestrator)
    }

    /// @notice EIP-2612 permit signature (createGrantWithPermit: permit + grant + fee in one transaction).
    struct PermitData {
        uint256 value;
        uint256 deadline;
        uint256 nonce; // the token's permit nonce for `owner` this permit was signed with (bound by the grant signature)
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    /// @dev Storage layout: the fields read and written during a top-up sit in as few slots as possible.
    struct Grant {
        // slot 0
        address owner; // the user providing the funds (copied from the root for sub-grants)
        uint40 expiry;
        uint32 period;
        uint8 depth; // root = 0
        bool canDelegate;
        // slot 1
        address agent;
        uint96 periodLimit;
        // slot 2
        address token;
        uint96 totalLimit;
        // slot 3
        uint256 parent; // 0 for a root grant
        // slot 4 — state: ONE storage write per top-up
        uint96 spent; // total topped up over the grant's lifetime
        uint96 spentInPeriod; // topped up in the current period
        uint40 periodStart; // start of the current period
        bool revoked;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Constants and state
    // ─────────────────────────────────────────────────────────────────────

    /// @notice Maximum grant depth (including the root). A gas bound, since a top-up walks the whole chain.
    uint8 public constant MAX_DEPTH = 4;

    bytes32 public constant CREATE_GRANT_TYPEHASH = keccak256(
        "CreateGrant(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)"
    );
    /// @dev createGrantWithPermit signs the permit's value and deadline too: the same signature can't be used by
    ///      createGrantWithSig (another type), and a submitter can't drop or swap the permit.
    bytes32 public constant CREATE_GRANT_WITH_PERMIT_TYPEHASH = keccak256(
        "CreateGrantWithPermit(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,uint256 permitValue,uint256 permitDeadline,uint256 permitNonce,bytes32 nonce,uint256 deadline)"
    );
    bytes32 public constant CREATE_SUBGRANT_TYPEHASH = keccak256(
        "CreateSubGrant(uint256 parentId,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)"
    );
    bytes32 public constant TOP_UP_TYPEHASH =
        keccak256("TopUp(uint256 grantId,uint256 amount,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)");
    bytes32 public constant REVOKE_TYPEHASH =
        keccak256("Revoke(uint256 grantId,address signer,bytes32 nonce,uint256 deadline)");

    /// @notice ID of the most recently created grant (IDs start at 1; 0 = "no parent").
    uint256 public grantCount;

    mapping(uint256 grantId => Grant) internal _grants;

    /// @notice Used signature nonces (unordered random 32 bytes, as in EIP-3009).
    mapping(address signer => mapping(bytes32 nonce => bool)) public nonceUsed;

    // ─────────────────────────────────────────────────────────────────────
    // Events and errors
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
    error GrantInactive(uint256 grantId); // revoked or expired (any link in the chain)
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
    // Creating grants
    // ─────────────────────────────────────────────────────────────────────

    /// @notice Root grant: the caller (msg.sender) grants `p.agent` a permission over their own wallet.
    /// @dev For top-ups to work, this contract also needs an allowance on the token (approve/permit).
    function createGrant(address token, GrantParams calldata p) external returns (uint256 grantId) {
        return _createRoot(msg.sender, token, p);
    }

    /// @notice Root grant, by the owner's signature (the owner needn't hold ETH; anyone can submit the signature).
    /// @param fee         submission fee (may be 0); drawn from the owner's wallet to `feeRecipient` via the
    ///                    allowance given to this contract. Not counted against the grant's limits.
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

    /// @notice Root grant + the token permit in ONE transaction, by the owner's signature over both (type
    ///         CreateGrantWithPermit: the permit's value, deadline and token nonce are signed). The relay simulates first: if the
    ///         owner has no balance/allowance to pay the fee, nothing is submitted (this closes the attack of draining
    ///         the relay's gas with valid but unfunded permits). If someone else submitted the permit first, its error
    ///         is swallowed; either way the allowance must then be at least the permit's value, else the whole call
    ///         reverts (a grant is never created without the allowance the owner signed for). The owner's permit with
    ///         the signed token nonce must also have been used (the token's nonce is past it): the permit part can't be
    ///         stripped while an older, larger allowance still covers `permitValue`, leaving the owner's permit unspent.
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
        _useSignature(
            owner,
            _createGrantWithPermitHash(owner, token, p, fee, feeRecipient, permit, nonce, deadline),
            nonce,
            deadline,
            signature
        );
        grantId = _createRoot(owner, token, p); // token is validated before the permit call
        try IERC20Permit(token).permit(owner, address(this), permit.value, permit.deadline, permit.v, permit.r, permit.s) {}
            catch {}
        if (IERC20(token).allowance(owner, address(this)) < permit.value) revert InvalidParams("permit");
        if (IERC20Permit(token).nonces(owner) <= permit.nonce) revert InvalidParams("permit");
        _payFee(grantId, token, owner, fee, feeRecipient);
    }

    /// @notice Sub-grant: the parent grant's agent (the orchestrator) creates a grant narrower than its own.
    function createSubGrant(uint256 parentId, GrantParams calldata p) external returns (uint256 grantId) {
        return _createSub(msg.sender, parentId, p);
    }

    /// @notice Sub-grant, by the signature of the parent grant's agent.
    /// @param fee submission fee (may be 0); drawn from the owner's wallet and counted against the limits of the
    ///            PARENT grant's chain: through fees, the agent cannot make the owner spend beyond its own limit.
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
        grantId = _createSub(parentAgent, parentId, p); // also checks that the parent chain is active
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
    // Top-ups
    // ─────────────────────────────────────────────────────────────────────

    /// @notice The grant's agent tops up its own spending wallet. Funds go from the owner's wallet DIRECTLY to the
    ///         agent.
    function topUp(uint256 grantId, uint256 amount) external {
        if (msg.sender != _existing(grantId).agent) revert NotAuthorized();
        _topUp(grantId, amount, 0, address(0));
    }

    /// @notice Top-up by the agent's signature (the agent needn't hold ETH). The recipient is still the grant's
    ///         agent: whoever submits the signature (the relay) cannot redirect the funds elsewhere.
    /// @param fee         submission fee (the relay's gas and service); may be 0. Goes from the owner's wallet to
    ///                    `feeRecipient` and counts against the limits together with the amount.
    /// @param feeRecipient recipient of the fee; it is part of the signature, so even if someone else submits it,
    ///                    the fee doesn't go to them.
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
    // Revocation
    // ─────────────────────────────────────────────────────────────────────

    /// @notice Permanently revokes a grant. Authorized: the owner, the grant's own agent, or the agent of any parent
    ///         grant. Sub-grants are not revoked separately; they become invalid on their own, since a top-up checks
    ///         the whole chain.
    function revoke(uint256 grantId) external {
        _revoke(msg.sender, grantId);
    }

    /// @notice Revocation by an authorized party's signature (e.g. a user with no ETH).
    function revokeWithSig(uint256 grantId, address signer, bytes32 nonce, uint256 deadline, bytes calldata signature)
        external
    {
        _useSignature(signer, keccak256(abi.encode(REVOKE_TYPEHASH, grantId, signer, nonce, deadline)), nonce, deadline, signature);
        _revoke(signer, grantId);
    }

    /// @notice Invalidates a signature that hasn't been submitted yet (e.g. a request given to a relay and then
    ///         abandoned).
    function invalidateNonce(bytes32 nonce) external {
        if (nonceUsed[msg.sender][nonce]) revert NonceAlreadyUsed();
        nonceUsed[msg.sender][nonce] = true;
        emit NonceInvalidated(msg.sender, nonce);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Views
    // ─────────────────────────────────────────────────────────────────────

    function getGrant(uint256 grantId) external view returns (Grant memory) {
        return _existing(grantId);
    }

    /// @notice The maximum amount that can be topped up from this grant right now (taking into account the limits,
    ///         revocation and expiry of every link in the chain). The owner's balance and allowance are NOT included;
    ///         read those from the token.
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

    /// @notice EIP-712 domain separator (for clients to use when signing).
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ─────────────────────────────────────────────────────────────────────
    // Internal logic
    // ─────────────────────────────────────────────────────────────────────

    function _createRoot(address owner, address token, GrantParams calldata p) internal returns (uint256 grantId) {
        if (owner == address(0)) revert InvalidParams("owner"); // _existing() treats a grant whose owner is 0 as missing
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
        // A sub-grant cannot be wider than its parent's limit of the same kind. A sub-grant may omit a limit kind
        // entirely (e.g. the orchestrator has "1 per day", the sub-agent "0.10 in total for this task"): since a
        // top-up checks the counters of the whole chain, the parent's limit applies to the sub-grant too. These
        // checks are not for security; they prevent misleading grants that could never be used.
        if (p.expiry > parent.expiry) revert ExceedsParent("expiry");
        if (parent.totalLimit != 0 && p.totalLimit > parent.totalLimit) revert ExceedsParent("totalLimit");
        if (parent.periodLimit != 0 && p.periodLimit > parent.periodLimit) revert ExceedsParent("periodLimit");
        grantId = _store(parent.owner, parent.token, parentId, parent.depth + 1, p);
    }

    /// @dev Submission fee: directly from the owner to the recipient (the contract holds no tokens). No-op if 0.
    function _payFee(uint256 grantId, address token, address owner, uint256 fee, address recipient) internal {
        if (fee == 0) return;
        if (recipient == address(0) || recipient == address(this)) revert InvalidParams("feeRecipient");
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

    function _createGrantWithPermitHash(
        address owner,
        address token,
        GrantParams calldata p,
        uint256 fee,
        address feeRecipient,
        PermitData calldata permit,
        bytes32 nonce,
        uint256 deadline
    ) internal pure returns (bytes32) {
        // Two abi.encode halves concatenated = one abi.encode of all 16 words (every member is a static 32-byte
        // word), split only to stay within the legacy code generator's stack.
        return keccak256(
            bytes.concat(
                abi.encode(
                    CREATE_GRANT_WITH_PERMIT_TYPEHASH, owner, token, p.agent, p.periodLimit, p.period, p.totalLimit, p.expiry
                ),
                abi.encode(p.canDelegate, fee, feeRecipient, permit.value, permit.deadline, permit.nonce, nonce, deadline)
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
        // before any state change; a fee sent to this contract would be stuck (it holds no tokens and has no admin)
        if (fee != 0 && (feeRecipient == address(0) || feeRecipient == address(this))) revert InvalidParams("feeRecipient");
        uint96 amt = (amount + fee).toUint96(); // amount + fee counts against the limits

        // From leaf to root: every link must be active and the amount must fit within every link's limit.
        // State is updated BEFORE the transfer (CEI); if the transfer fails, everything reverts.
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
        // Even if spent isn't bounded by a total limit, SafeCast catches a uint96 overflow (impossible in practice).
        g.spent = (uint256(spent) + amt).toUint96();
        g.spentInPeriod = (inPeriod + amt).toUint96();
        g.periodStart = start;
    }

    /// @dev Fixed windows: periods are consecutive intervals of `period` length starting when the grant was created.
    ///      If the period has changed, the counter starts again from zero.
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
        if (g.revoked) return; // already revoked: repeating is harmless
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
        // ECDSA (regular account) or ERC-1271 (smart wallet, including accounts upgraded with 7702).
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
