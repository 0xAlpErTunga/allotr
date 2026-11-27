// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {SpendController} from "../src/SpendController.sol";
import {MockUSDC} from "./mocks/Mocks.sol";

/// @dev Rastgele işlemler üreten aktör: kök (orkestratör) + iki alt agent + bir torun izni üzerinden
///      doldurma, zaman ilerletme, iptal. Başarısız çağrılar yutulur; değişmezler her adımdan sonra kontrol edilir.
contract Handler is Test {
    SpendController public sc;
    MockUSDC public usdc;
    address public user;
    uint256[4] public ids; // [kök, alt A, alt B, A'nın altı]
    address[4] public agents;
    uint256[4] public agentPks;
    address public feeRecipient = makeAddr("relay");
    uint256 public fees; // başarılı ücretlerin toplamı
    uint256 nonceSeq;
    uint256 public toppedUp; // başarılı doldurmaların toplamı (hayalet sayaç)
    uint256 public okCalls; // başarılı doldurma sayısı (kapsam ölçüsü)
    uint256 public limitRejects; // limit yüzünden reddedilenler

    constructor(SpendController sc_, MockUSDC usdc_, address user_, uint256[4] memory ids_, uint256[4] memory pks_) {
        sc = sc_;
        usdc = usdc_;
        user = user_;
        ids = ids_;
        agentPks = pks_;
        for (uint256 i = 0; i < 4; i++) {
            agents[i] = vm.addr(pks_[i]);
        }
    }

    /// İmzalı, ücretli doldurma (relay yolu): tutar agent'a, ücret relay'e; ikisi de limitten düşer.
    function topUpWithFee(uint256 which, uint256 amount, uint256 fee) external {
        which = bound(which, 0, 3);
        amount = bound(amount, 1, 3e6);
        fee = bound(fee, 0, 50_000);
        bytes32 nonce = bytes32(++nonceSeq);
        uint256 dl = block.timestamp + 60;
        bytes32 h = keccak256(abi.encode(sc.TOP_UP_TYPEHASH(), ids[which], amount, fee, feeRecipient, nonce, dl));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(agentPks[which], keccak256(abi.encodePacked("\x19\x01", sc.domainSeparator(), h)));
        try sc.topUpWithSig(ids[which], amount, fee, feeRecipient, nonce, dl, abi.encodePacked(r, s, v)) {
            toppedUp += amount;
            fees += fee;
            okCalls++;
        } catch {
            limitRejects++;
        }
    }

    function topUp(uint256 which, uint256 amount) external {
        which = bound(which, 0, 3);
        amount = bound(amount, 1, 3e6);
        vm.prank(agents[which]);
        try sc.topUp(ids[which], amount) {
            toppedUp += amount;
            okCalls++;
        } catch {
            limitRejects++;
        }
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 2 days));
    }

    function revoke(uint256 which, uint256 dice) external {
        // İptal seyrek olsun (~%2): sık iptal sonraki doldurmaları anlamsızlaştırır. Kök hiç iptal edilmez.
        if (dice % 50 != 0) return;
        which = bound(which, 1, 3);
        vm.prank(user);
        try sc.revoke(ids[which]) {} catch {}
    }
}

contract SpendControllerInvariantTest is Test {
    SpendController internal sc;
    MockUSDC internal usdc;
    Handler internal handler;
    address internal user = makeAddr("user");
    uint256 internal startBalance = 1_000e6;

    function setUp() public {
        vm.warp(1_800_000_000);
        sc = new SpendController();
        usdc = new MockUSDC();
        usdc.mint(user, startBalance);
        vm.prank(user);
        usdc.approve(address(sc), type(uint256).max);

        uint256[4] memory pks = [uint256(0xA11), 0xA12, 0xA13, 0xA14];
        address[4] memory agents = [vm.addr(pks[0]), vm.addr(pks[1]), vm.addr(pks[2]), vm.addr(pks[3])];
        uint40 exp = uint40(block.timestamp + 20 days);
        uint256[4] memory ids;

        vm.prank(user);
        ids[0] = sc.createGrant(
            address(usdc),
            SpendController.GrantParams(agents[0], 5e6, 1 days, 60e6, exp, true) // günde 5, toplam 60
        );
        vm.startPrank(agents[0]);
        ids[1] = sc.createSubGrant(ids[0], SpendController.GrantParams(agents[1], 3e6, 1 days, 0, exp, true));
        ids[2] = sc.createSubGrant(ids[0], SpendController.GrantParams(agents[2], 4e6, 12 hours, 20e6, exp, false));
        vm.stopPrank();
        vm.prank(agents[1]);
        ids[3] = sc.createSubGrant(ids[1], SpendController.GrantParams(agents[3], 2e6, 6 hours, 0, exp, false));

        handler = new Handler(sc, usdc, user, ids, pks);
        targetContract(address(handler));
    }

    /// Kapsam kontrolü: anlamlı sayıda doldurma gerçekten başarılı olmalı (yoksa değişmezler boşuna geçer).
    function afterInvariant() public view {
        assertGt(handler.okCalls(), 0, "hic basarili doldurma yok");
    }

    /// Kontrat hiçbir zaman token tutmaz.
    function invariant_controllerHoldsNothing() public view {
        assertEq(usdc.balanceOf(address(sc)), 0);
    }

    /// Her izinde: dönemde harcanan ≤ dönemsel limit, toplam harcanan ≤ toplam limit.
    function invariant_limitsRespected() public view {
        for (uint256 i = 0; i < 4; i++) {
            SpendController.Grant memory g = sc.getGrant(handler.ids(i));
            if (g.periodLimit != 0) assertLe(g.spentInPeriod, g.periodLimit);
            if (g.totalLimit != 0) assertLe(g.spent, g.totalLimit);
        }
    }

    /// Alt izinlerin harcaması üst izne de işlenir: üst izin ≥ çocuklarının toplamı.
    function invariant_parentCoversChildren() public view {
        SpendController.Grant memory root = sc.getGrant(handler.ids(0));
        SpendController.Grant memory a = sc.getGrant(handler.ids(1));
        SpendController.Grant memory b = sc.getGrant(handler.ids(2));
        SpendController.Grant memory a1 = sc.getGrant(handler.ids(3));
        assertGe(root.spent, uint256(a.spent) + b.spent);
        assertGe(a.spent, a1.spent);
    }

    /// Para korunur: kullanıcıdan çıkan = agent'lara giden + ücretler = kök iznin sayacı.
    function invariant_moneyConserved() public view {
        uint256 toAgents;
        for (uint256 i = 0; i < 4; i++) {
            toAgents += usdc.balanceOf(handler.agents(i));
        }
        uint256 fees = usdc.balanceOf(handler.feeRecipient());
        assertEq(startBalance - usdc.balanceOf(user), toAgents + fees);
        assertEq(sc.getGrant(handler.ids(0)).spent, toAgents + fees);
        assertEq(handler.toppedUp(), toAgents);
        assertEq(handler.fees(), fees);
    }
}
