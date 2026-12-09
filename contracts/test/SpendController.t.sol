// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {SpendController} from "../src/SpendController.sol";
import {MockSmartWallet} from "./mocks/Mocks.sol";
import {BaseTest} from "./Base.t.sol";

contract SpendControllerTest is BaseTest {
    // ─────────────────────────────────────────────────────────────────────
    // Creation and validation
    // ─────────────────────────────────────────────────────────────────────

    function test_createGrant_storesFieldsAndEmits() public {
        SpendController.GrantParams memory p = daily(orch, ONE);
        vm.expectEmit(address(sc));
        emit SpendController.GrantCreated(1, 0, user, orch, address(usdc), ONE, 1 days, 0, p.expiry, false);
        uint256 id = rootGrant(p);

        SpendController.Grant memory g = sc.getGrant(id);
        assertEq(id, 1);
        assertEq(g.owner, user);
        assertEq(g.agent, orch);
        assertEq(g.token, address(usdc));
        assertEq(g.periodLimit, ONE);
        assertEq(g.period, 1 days);
        assertEq(g.parent, 0);
        assertEq(g.depth, 0);
        assertEq(g.periodStart, T0);
    }

    function test_create_rejectsInvalidParams() public {
        SpendController.GrantParams memory p = daily(orch, ONE);

        p.expiry = uint40(block.timestamp); // past/now
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "expiry"));
        rootGrant(p);

        p = daily(orch, ONE);
        p.period = 0; // limit but no period
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "period"));
        rootGrant(p);

        p = daily(orch, 0); // period but no limit
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "period"));
        rootGrant(p);

        p = total(orch, 0); // no limit at all
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "no limit"));
        rootGrant(p);

        p = daily(address(0), ONE);
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "agent"));
        rootGrant(p);

        p = daily(address(sc), ONE);
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "agent"));
        rootGrant(p);

        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "token"));
        sc.createGrant(makeAddr("not-a-contract"), daily(orch, ONE));
    }

    function test_unknownGrant_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(SpendController.UnknownGrant.selector, 7));
        sc.getGrant(7);
        vm.expectRevert(abi.encodeWithSelector(SpendController.UnknownGrant.selector, 0));
        sc.topUp(0, 1);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Doldurma
    // ─────────────────────────────────────────────────────────────────────

    function test_topUp_movesMoneyDirectlyToAgent() public {
        uint256 id = rootGrant(daily(orch, ONE));
        vm.expectEmit(address(sc));
        emit SpendController.ToppedUp(id, orch, 300_000);
        vm.prank(orch);
        sc.topUp(id, 300_000);

        assertEq(usdc.balanceOf(orch), 300_000);
        assertEq(usdc.balanceOf(user), 100 * uint256(ONE) - 300_000);
        assertEq(usdc.balanceOf(address(sc)), 0); // the contract holds no money
        assertEq(sc.getGrant(id).spent, 300_000);
    }

    function test_topUp_onlyAgent() public {
        uint256 id = rootGrant(daily(orch, ONE));
        vm.prank(relay);
        vm.expectRevert(SpendController.NotAuthorized.selector);
        sc.topUp(id, 1);
        vm.prank(user); // not even the owner can call a top-up on someone else's behalf
        vm.expectRevert(SpendController.NotAuthorized.selector);
        sc.topUp(id, 1);
    }

    function test_topUp_zeroAmountReverts() public {
        uint256 id = rootGrant(daily(orch, ONE));
        vm.prank(orch);
        vm.expectRevert(SpendController.ZeroAmount.selector);
        sc.topUp(id, 0);
    }

    function test_periodLimit_exactEqualityAllowed_thenRejects() public {
        uint256 id = rootGrant(daily(orch, ONE));
        vm.startPrank(orch);
        sc.topUp(id, 600_000);
        sc.topUp(id, 400_000); // tam limit
        vm.expectRevert(abi.encodeWithSelector(SpendController.PeriodLimitExceeded.selector, id, 0));
        sc.topUp(id, 1);
        vm.stopPrank();
    }

    function test_periodLimit_resetsOnFixedWindows() public {
        uint256 id = rootGrant(daily(orch, ONE));
        vm.prank(orch);
        sc.topUp(id, ONE);

        vm.warp(T0 + 1 days - 1); // same period
        vm.prank(orch);
        vm.expectRevert(abi.encodeWithSelector(SpendController.PeriodLimitExceeded.selector, id, 0));
        sc.topUp(id, 1);

        vm.warp(T0 + 2.5 days); // two periods later: counter is zero, period start aligned to the window
        vm.prank(orch);
        sc.topUp(id, ONE);
        assertEq(sc.getGrant(id).periodStart, T0 + 2 days);
        assertEq(sc.getGrant(id).spent, 2 * uint256(ONE));

        vm.warp(T0 + 3 days - 1); // still the same period (the day-2 window)
        vm.prank(orch);
        vm.expectRevert(abi.encodeWithSelector(SpendController.PeriodLimitExceeded.selector, id, 0));
        sc.topUp(id, 1);
    }

    function test_totalLimit_exactEqualityAllowed_thenRejects() public {
        uint256 id = rootGrant(total(orch, 500_000));
        vm.startPrank(orch);
        sc.topUp(id, 500_000);
        vm.expectRevert(abi.encodeWithSelector(SpendController.TotalLimitExceeded.selector, id, 0));
        sc.topUp(id, 1);
        vm.stopPrank();
    }

    function test_bothLimits_strictestWins() public {
        SpendController.GrantParams memory p = daily(orch, ONE);
        p.totalLimit = 1_500_000; // 1 per day, 1.5 in total
        uint256 id = rootGrant(p);
        vm.prank(orch);
        sc.topUp(id, ONE);
        vm.warp(T0 + 1 days);
        vm.prank(orch);
        vm.expectRevert(abi.encodeWithSelector(SpendController.TotalLimitExceeded.selector, id, 500_000));
        sc.topUp(id, ONE); // new period, but the total isn't enough
        assertEq(sc.available(id), 500_000);
    }

    function test_expiry_inclusiveThenInactive() public {
        uint256 id = rootGrant(daily(orch, ONE));
        uint40 exp = sc.getGrant(id).expiry;
        vm.warp(exp); // the expiry moment itself is included
        vm.prank(orch);
        sc.topUp(id, 1);
        vm.warp(uint256(exp) + 1);
        vm.prank(orch);
        vm.expectRevert(abi.encodeWithSelector(SpendController.GrantInactive.selector, id));
        sc.topUp(id, 1);
        assertEq(sc.available(id), 0);
    }

    function test_insufficientAllowance_revertsAndLeavesCountersUntouched() public {
        uint256 id = rootGrant(daily(orch, ONE));
        vm.prank(user);
        usdc.approve(address(sc), 100);
        vm.prank(orch);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(sc), 100, 200)
        );
        sc.topUp(id, 200);
        assertEq(sc.getGrant(id).spent, 0);
        assertEq(sc.getGrant(id).spentInPeriod, 0);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Signed top-up (gasless agent)
    // ─────────────────────────────────────────────────────────────────────

    function test_topUpWithSig_relaySubmits_moneyStillGoesToAgent() public {
        uint256 id = rootGrant(daily(orch, ONE));
        bytes memory sig = signTopUp(ORCH_PK, id, 250_000, bytes32("n1"), block.timestamp + 120);
        vm.prank(relay);
        sc.topUpWithSig(id, 250_000, 0, address(0), bytes32("n1"), block.timestamp + 120, sig);
        assertEq(usdc.balanceOf(orch), 250_000);
        assertEq(usdc.balanceOf(relay), 0);
        assertTrue(sc.nonceUsed(orch, bytes32("n1")));
    }

    // ── Submission fee ───────────────────────────────────────────────────

    function test_topUpWithSig_fee_paidToSignedRecipient_andCountsAgainstLimit() public {
        uint256 id = rootGrant(daily(orch, ONE));
        uint256 dl = block.timestamp + 120;
        uint256 ownerBefore = usdc.balanceOf(user);
        bytes memory sig = signTopUpFee(ORCH_PK, id, 200_000, 3_500, relay, bytes32("f1"), dl);
        vm.expectEmit(address(sc));
        emit SpendController.ToppedUp(id, orch, 200_000);
        vm.expectEmit(address(sc));
        emit SpendController.FeePaid(id, relay, 3_500);
        vm.prank(relay);
        sc.topUpWithSig(id, 200_000, 3_500, relay, bytes32("f1"), dl, sig);
        assertEq(usdc.balanceOf(orch), 200_000);
        assertEq(usdc.balanceOf(relay), 3_500);
        assertEq(ownerBefore - usdc.balanceOf(user), 203_500); // out of the owner = amount + fee
        assertEq(sc.getGrant(id).spent, 203_500); // both count against the limit as well
        assertEq(sc.available(id), ONE - 203_500);
    }

    function test_topUpWithSig_fee_cannotExceedLimitTogetherWithAmount() public {
        uint256 id = rootGrant(daily(orch, ONE));
        uint256 dl = block.timestamp + 120;
        bytes memory sig = signTopUpFee(ORCH_PK, id, ONE, 1, relay, bytes32("f1"), dl); // the amount alone fits
        vm.expectRevert(abi.encodeWithSelector(SpendController.PeriodLimitExceeded.selector, id, ONE));
        sc.topUpWithSig(id, ONE, 1, relay, bytes32("f1"), dl, sig);
    }

    function test_topUpWithSig_fee_recipientAndAmountBoundBySignature() public {
        uint256 id = rootGrant(daily(orch, ONE));
        uint256 dl = block.timestamp + 120;
        address thief = makeAddr("thief");
        bytes memory sig = signTopUpFee(ORCH_PK, id, 1000, 100, relay, bytes32("f1"), dl);
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.topUpWithSig(id, 1000, 100, thief, bytes32("f1"), dl, sig); // redirecting the fee to another address
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.topUpWithSig(id, 1000, 5000, relay, bytes32("f1"), dl, sig); // inflating the fee
        sc.topUpWithSig(id, 1000, 100, relay, bytes32("f1"), dl, sig); // passes as signed (anyone can submit it)
        assertEq(usdc.balanceOf(relay), 100);
        assertEq(usdc.balanceOf(thief), 0);
    }

    function test_topUpWithSig_fee_requiresRecipient() public {
        uint256 id = rootGrant(daily(orch, ONE));
        uint256 dl = block.timestamp + 120;
        bytes memory sig = signTopUpFee(ORCH_PK, id, 1000, 100, address(0), bytes32("f1"), dl);
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "feeRecipient"));
        sc.topUpWithSig(id, 1000, 100, address(0), bytes32("f1"), dl, sig);
    }

    function test_topUpWithSig_fee_subGrant_countsOnEveryLevel() public {
        SpendController.GrantParams memory rp = daily(orch, ONE);
        rp.canDelegate = true;
        uint256 root = rootGrant(rp);
        vm.prank(orch);
        uint256 child = sc.createSubGrant(root, daily(sub, ONE / 2));
        uint256 dl = block.timestamp + 120;
        bytes memory sig = signTopUpFee(SUB_PK, child, 100_000, 2_000, relay, bytes32("f1"), dl);
        sc.topUpWithSig(child, 100_000, 2_000, relay, bytes32("f1"), dl, sig);
        assertEq(sc.getGrant(child).spent, 102_000);
        assertEq(sc.getGrant(root).spent, 102_000);
        assertEq(usdc.balanceOf(sub), 100_000);
    }

    function test_topUp_byAgentItself_hasNoFee() public {
        uint256 id = rootGrant(daily(orch, ONE));
        vm.prank(orch);
        sc.topUp(id, 1000);
        assertEq(sc.getGrant(id).spent, 1000);
    }

    function test_topUpWithSig_replayRejected() public {
        uint256 id = rootGrant(daily(orch, ONE));
        uint256 dl = block.timestamp + 120;
        bytes memory sig = signTopUp(ORCH_PK, id, 1000, bytes32("n1"), dl);
        sc.topUpWithSig(id, 1000, 0, address(0), bytes32("n1"), dl, sig);
        vm.expectRevert(SpendController.NonceAlreadyUsed.selector);
        sc.topUpWithSig(id, 1000, 0, address(0), bytes32("n1"), dl, sig);
    }

    function test_topUpWithSig_rejectsWrongSignerTamperedAmountExpired() public {
        uint256 id = rootGrant(daily(orch, ONE));
        uint256 dl = block.timestamp + 120;

        bytes memory bySub = signTopUp(SUB_PK, id, 1000, bytes32("a"), dl); // not the agent
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.topUpWithSig(id, 1000, 0, address(0), bytes32("a"), dl, bySub);

        bytes memory sig = signTopUp(ORCH_PK, id, 1000, bytes32("b"), dl);
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.topUpWithSig(id, 9999, 0, address(0), bytes32("b"), dl, sig); // amount altered

        vm.warp(dl + 1);
        vm.expectRevert(SpendController.SignatureExpired.selector);
        sc.topUpWithSig(id, 1000, 0, address(0), bytes32("b"), dl, sig);
    }

    function test_topUpWithSig_signatureBoundToThisContract() public {
        uint256 id = rootGrant(daily(orch, ONE));
        uint256 dl = block.timestamp + 120;
        bytes memory sig = signTopUp(ORCH_PK, id, 1000, bytes32("n"), dl);

        // Another copy of the contract with the same grant ID must not accept this signature (EIP-712 domain).
        SpendController other = new SpendController();
        vm.prank(user);
        usdc.approve(address(other), type(uint256).max);
        vm.prank(user);
        other.createGrant(address(usdc), daily(orch, ONE));
        vm.expectRevert(SpendController.InvalidSignature.selector);
        other.topUpWithSig(id, 1000, 0, address(0), bytes32("n"), dl, sig);

        // Another chain: the domain separator changes.
        vm.chainId(1);
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.topUpWithSig(id, 1000, 0, address(0), bytes32("n"), dl, sig);
    }

    function test_invalidateNonce_cancelsSignedRequest() public {
        uint256 id = rootGrant(daily(orch, ONE));
        uint256 dl = block.timestamp + 120;
        bytes memory sig = signTopUp(ORCH_PK, id, 1000, bytes32("n"), dl);
        vm.prank(orch);
        sc.invalidateNonce(bytes32("n"));
        vm.expectRevert(SpendController.NonceAlreadyUsed.selector);
        sc.topUpWithSig(id, 1000, 0, address(0), bytes32("n"), dl, sig);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Fully gasless setup: permit + signed grant + signed top-up
    // ─────────────────────────────────────────────────────────────────────

    function test_fullyGasless_permitCreateTopUp() public {
        // New user: no approve transaction, no ETH.
        uint256 pk = 0xBEEF;
        address alice = vm.addr(pk);
        usdc.mint(alice, 10 * uint256(ONE));
        uint256 dl = block.timestamp + 600;

        // 1. permit (EIP-2612) — only for the total budget
        bytes32 permitHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                alice,
                address(sc),
                5 * uint256(ONE),
                usdc.nonces(alice),
                dl
            )
        );
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), permitHash)));
        vm.prank(relay);
        usdc.permit(alice, address(sc), 5 * uint256(ONE), dl, v, r, s);

        // 2. signed grant
        SpendController.GrantParams memory p = daily(orch, ONE);
        bytes memory cSig = signCreate(pk, alice, address(usdc), p, bytes32("c1"), dl);
        vm.prank(relay);
        uint256 id = sc.createGrantWithSig(alice, address(usdc), p, 0, address(0), bytes32("c1"), dl, cSig);
        assertEq(sc.getGrant(id).owner, alice);

        // 3. signed top-up
        bytes memory tSig = signTopUp(ORCH_PK, id, 400_000, bytes32("t1"), dl);
        vm.prank(relay);
        sc.topUpWithSig(id, 400_000, 0, address(0), bytes32("t1"), dl, tSig);
        assertEq(usdc.balanceOf(orch), 400_000);
        assertEq(usdc.allowance(alice, address(sc)), 5 * uint256(ONE) - 400_000);
    }

    // ── Grant creation fee ──────────────────────────────────────────────

    uint256 internal constant GRANT_FEE = 20_000; // 0.02 USDC

    function test_createGrantWithSig_fee_paidToSignedRecipient_notCountedInLimits() public {
        SpendController.GrantParams memory p = daily(orch, ONE);
        uint256 dl = block.timestamp + 600;
        uint256 before = usdc.balanceOf(user);
        bytes memory sig = signCreateFee(USER_PK, user, address(usdc), p, GRANT_FEE, relay, bytes32("g"), dl);
        vm.prank(relay);
        uint256 id = sc.createGrantWithSig(user, address(usdc), p, GRANT_FEE, relay, bytes32("g"), dl, sig);
        assertEq(usdc.balanceOf(relay), GRANT_FEE);
        assertEq(before - usdc.balanceOf(user), GRANT_FEE);
        assertEq(sc.getGrant(id).spent, 0); // the grant's limits stay untouched
        assertEq(sc.available(id), ONE);
    }

    function test_createGrantWithSig_fee_boundBySignature() public {
        SpendController.GrantParams memory p = daily(orch, ONE);
        uint256 dl = block.timestamp + 600;
        bytes memory sig = signCreateFee(USER_PK, user, address(usdc), p, GRANT_FEE, relay, bytes32("g"), dl);
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.createGrantWithSig(user, address(usdc), p, GRANT_FEE, makeAddr("thief"), bytes32("g"), dl, sig);
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.createGrantWithSig(user, address(usdc), p, 1e6, relay, bytes32("g"), dl, sig);
    }

    function test_createGrantWithPermit_oneTx_newUserWithoutApprove() public {
        uint256 pk = 0xBEEF;
        address alice = vm.addr(pk);
        usdc.mint(alice, 10 * uint256(ONE));
        uint256 dl = block.timestamp + 600;
        SpendController.GrantParams memory p = daily(orch, ONE);
        SpendController.PermitData memory permit = signPermit(pk, 5 * uint256(ONE) + GRANT_FEE, dl);
        bytes memory sig = signCreatePermit(pk, alice, address(usdc), p, GRANT_FEE, relay, permit, bytes32("g"), dl);
        vm.prank(relay);
        uint256 id = sc.createGrantWithPermit(alice, address(usdc), p, GRANT_FEE, relay, bytes32("g"), dl, sig, permit);
        assertEq(sc.getGrant(id).owner, alice);
        assertEq(usdc.balanceOf(relay), GRANT_FEE);
        assertEq(usdc.allowance(alice, address(sc)), 5 * uint256(ONE)); // the fee came out of the allowance
    }

    function test_createGrantWithPermit_frontRunPermit_stillWorks() public {
        uint256 pk = 0xBEEF;
        address alice = vm.addr(pk);
        usdc.mint(alice, 10 * uint256(ONE));
        uint256 dl = block.timestamp + 600;
        SpendController.GrantParams memory p = daily(orch, ONE);
        SpendController.PermitData memory permit = signPermit(pk, ONE, dl);
        usdc.permit(alice, address(sc), permit.value, permit.deadline, permit.v, permit.r, permit.s); // someone submitted it first
        bytes memory sig = signCreatePermit(pk, alice, address(usdc), p, GRANT_FEE, relay, permit, bytes32("g"), dl);
        sc.createGrantWithPermit(alice, address(usdc), p, GRANT_FEE, relay, bytes32("g"), dl, sig, permit);
        assertEq(usdc.balanceOf(relay), GRANT_FEE);
    }

    function test_createGrantWithPermit_ownerWithoutFunds_revertsWholeTx() public {
        // Spam: valid signatures from a fresh key but no USDC in the wallet → the whole call (permit included) reverts.
        uint256 pk = 0xD00D;
        address mallory = vm.addr(pk);
        uint256 dl = block.timestamp + 600;
        SpendController.GrantParams memory p = daily(orch, ONE);
        SpendController.PermitData memory permit = signPermit(pk, ONE, dl);
        bytes memory sig = signCreatePermit(pk, mallory, address(usdc), p, GRANT_FEE, relay, permit, bytes32("g"), dl);
        uint256 countBefore = sc.grantCount();
        vm.expectRevert();
        sc.createGrantWithPermit(mallory, address(usdc), p, GRANT_FEE, relay, bytes32("g"), dl, sig, permit);
        assertEq(sc.grantCount(), countBefore);
        assertEq(usdc.allowance(mallory, address(sc)), 0);
        assertFalse(sc.nonceUsed(mallory, bytes32("g")));
    }

    function test_createGrantWithPermit_signatureBindsThePermit() public {
        uint256 pk = 0xBEEF;
        address alice = vm.addr(pk);
        usdc.mint(alice, 10 * uint256(ONE));
        uint256 dl = block.timestamp + 600;
        SpendController.GrantParams memory p = daily(orch, ONE);
        SpendController.PermitData memory permit = signPermit(pk, 5 * uint256(ONE), dl);
        bytes memory sig = signCreatePermit(pk, alice, address(usdc), p, GRANT_FEE, relay, permit, bytes32("g"), dl);
        // The same signature can't create the grant WITHOUT the permit (another EIP-712 type)
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.createGrantWithSig(alice, address(usdc), p, GRANT_FEE, relay, bytes32("g"), dl, sig);
        // ... nor with another permit value
        SpendController.PermitData memory smaller = signPermit(pk, ONE, dl);
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.createGrantWithPermit(alice, address(usdc), p, GRANT_FEE, relay, bytes32("g"), dl, sig, smaller);
        assertFalse(sc.nonceUsed(alice, bytes32("g")));
    }

    function test_createGrantWithPermit_strippedPermit_revertsWhileOldAllowanceCovers() public {
        // The owner had a large allowance from an earlier grant and now signs a smaller permit + grant. A submitter strips
        // the permit (bad v/r/s): the permit call fails, the old allowance still covers permitValue, but the signed permit
        // nonce was never used → revert, so the owner's allowance isn't left larger than they signed for.
        uint256 pk = 0xBEEF;
        address alice = vm.addr(pk);
        usdc.mint(alice, 10 * uint256(ONE));
        vm.prank(alice);
        usdc.approve(address(sc), 8 * uint256(ONE));
        uint256 dl = block.timestamp + 600;
        SpendController.GrantParams memory p = daily(orch, ONE);
        SpendController.PermitData memory permit = signPermit(pk, 2 * uint256(ONE), dl);
        bytes memory sig = signCreatePermit(pk, alice, address(usdc), p, 0, address(0), permit, bytes32("g"), dl);
        SpendController.PermitData memory stripped =
            SpendController.PermitData(permit.value, permit.deadline, permit.nonce, 0, bytes32(0), bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "permit"));
        sc.createGrantWithPermit(alice, address(usdc), p, 0, address(0), bytes32("g"), dl, sig, stripped);
        // With the real permit the allowance becomes exactly what was signed
        sc.createGrantWithPermit(alice, address(usdc), p, 0, address(0), bytes32("g"), dl, sig, permit);
        assertEq(usdc.allowance(alice, address(sc)), 2 * uint256(ONE));
    }

    function test_createGrantWithPermit_signatureBindsThePermitNonce() public {
        uint256 pk = 0xBEEF;
        address alice = vm.addr(pk);
        usdc.mint(alice, 10 * uint256(ONE));
        uint256 dl = block.timestamp + 600;
        SpendController.GrantParams memory p = daily(orch, ONE);
        SpendController.PermitData memory permit = signPermit(pk, ONE, dl);
        bytes memory sig = signCreatePermit(pk, alice, address(usdc), p, 0, address(0), permit, bytes32("g"), dl);
        SpendController.PermitData memory other =
            SpendController.PermitData(permit.value, permit.deadline, permit.nonce + 1, permit.v, permit.r, permit.s);
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.createGrantWithPermit(alice, address(usdc), p, 0, address(0), bytes32("g"), dl, sig, other);
    }

    function test_createGrantWithPermit_failedPermit_revertsEvenWithoutFee() public {
        // A broken permit (wrong signature) with fee 0 and no allowance used to create a grant that could never top up.
        uint256 pk = 0xBEEF;
        address alice = vm.addr(pk);
        usdc.mint(alice, 10 * uint256(ONE));
        uint256 dl = block.timestamp + 600;
        SpendController.GrantParams memory p = daily(orch, ONE);
        SpendController.PermitData memory permit = signPermit(pk, 5 * uint256(ONE), dl);
        permit.s = bytes32(uint256(permit.s) ^ 1);
        bytes memory sig = signCreatePermit(pk, alice, address(usdc), p, 0, address(0), permit, bytes32("g"), dl);
        uint256 countBefore = sc.grantCount();
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "permit"));
        sc.createGrantWithPermit(alice, address(usdc), p, 0, address(0), bytes32("g"), dl, sig, permit);
        assertEq(sc.grantCount(), countBefore);
    }

    function test_feeRecipient_cannotBeTheContract() public {
        SpendController.GrantParams memory p = daily(orch, ONE);
        uint256 dl = block.timestamp + 600;
        bytes memory sig = signCreateFee(USER_PK, user, address(usdc), p, GRANT_FEE, address(sc), bytes32("g"), dl);
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "feeRecipient"));
        sc.createGrantWithSig(user, address(usdc), p, GRANT_FEE, address(sc), bytes32("g"), dl, sig);

        uint256 id = rootGrant(p);
        bytes memory t = signTopUpFee(ORCH_PK, id, 100_000, 1_000, address(sc), bytes32("t"), dl);
        vm.expectRevert(abi.encodeWithSelector(SpendController.InvalidParams.selector, "feeRecipient"));
        sc.topUpWithSig(id, 100_000, 1_000, address(sc), bytes32("t"), dl, t);
    }

    function test_createSubGrantWithSig_fee_countsAgainstParentChain() public {
        SpendController.GrantParams memory rp = daily(orch, ONE);
        rp.canDelegate = true;
        uint256 root = rootGrant(rp);
        uint256 dl = block.timestamp + 600;
        SpendController.GrantParams memory cp = daily(sub, ONE / 2);
        bytes memory sig = signSubFee(ORCH_PK, root, cp, GRANT_FEE, relay, bytes32("s"), dl);
        uint256 child = sc.createSubGrantWithSig(root, cp, GRANT_FEE, relay, bytes32("s"), dl, sig);
        assertEq(usdc.balanceOf(relay), GRANT_FEE);
        assertEq(sc.getGrant(root).spent, GRANT_FEE); // counted against the parent grant's limit
        assertEq(sc.getGrant(child).spent, 0);
    }

    function test_createSubGrantWithSig_fee_cannotExceedParentLimit() public {
        SpendController.GrantParams memory rp = daily(orch, 10_000); // 0.01 per day < fee 0.02
        rp.canDelegate = true;
        uint256 root = rootGrant(rp);
        uint256 dl = block.timestamp + 600;
        SpendController.GrantParams memory cp = daily(sub, 5_000);
        bytes memory sig = signSubFee(ORCH_PK, root, cp, GRANT_FEE, relay, bytes32("s"), dl);
        vm.expectRevert(abi.encodeWithSelector(SpendController.PeriodLimitExceeded.selector, root, 10_000));
        sc.createSubGrantWithSig(root, cp, GRANT_FEE, relay, bytes32("s"), dl, sig);
    }

    function test_createGrantWithSig_rejectsForgedOwner() public {
        SpendController.GrantParams memory p = daily(orch, ONE);
        uint256 dl = block.timestamp + 600;
        bytes memory sig = signCreate(ORCH_PK, user, address(usdc), p, bytes32("x"), dl); // the orchestrator signs on the user's behalf
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.createGrantWithSig(user, address(usdc), p, 0, address(0), bytes32("x"), dl, sig);

        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.createGrantWithSig(address(0), address(usdc), p, 0, address(0), bytes32("x"), dl, sig);
    }

    function test_smartWalletOwner_erc1271() public {
        MockSmartWallet wallet = new MockSmartWallet(user);
        usdc.mint(address(wallet), 5 * uint256(ONE));
        vm.prank(user);
        wallet.call(address(usdc), abi.encodeCall(usdc.approve, (address(sc), type(uint256).max)));

        SpendController.GrantParams memory p = daily(orch, ONE);
        uint256 dl = block.timestamp + 600;
        bytes memory sig = signCreate(USER_PK, address(wallet), address(usdc), p, bytes32("w"), dl);
        uint256 id = sc.createGrantWithSig(address(wallet), address(usdc), p, 0, address(0), bytes32("w"), dl, sig);

        vm.prank(orch);
        sc.topUp(id, 100_000);
        assertEq(usdc.balanceOf(orch), 100_000);
        assertEq(usdc.balanceOf(address(wallet)), 5 * uint256(ONE) - 100_000);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Revocation
    // ─────────────────────────────────────────────────────────────────────

    function test_revoke_byOwner_blocksTopUps() public {
        uint256 id = rootGrant(daily(orch, ONE));
        vm.expectEmit(address(sc));
        emit SpendController.Revoked(id, user);
        vm.prank(user);
        sc.revoke(id);
        vm.prank(orch);
        vm.expectRevert(abi.encodeWithSelector(SpendController.GrantInactive.selector, id));
        sc.topUp(id, 1);
        assertEq(sc.available(id), 0);
    }

    function test_revoke_unauthorizedRejected_agentCanRenounce() public {
        uint256 id = rootGrant(daily(orch, ONE));
        vm.prank(relay);
        vm.expectRevert(SpendController.NotAuthorized.selector);
        sc.revoke(id);
        vm.prank(orch); // an agent may give up its own grant
        sc.revoke(id);
        assertTrue(sc.getGrant(id).revoked);
        vm.prank(orch); // repeating is harmless
        sc.revoke(id);
    }

    function test_revokeWithSig_ownerWithoutEth() public {
        uint256 id = rootGrant(daily(orch, ONE));
        uint256 dl = block.timestamp + 600;
        bytes memory sig = signRevoke(USER_PK, id, user, bytes32("r"), dl);
        vm.prank(relay);
        sc.revokeWithSig(id, user, bytes32("r"), dl, sig);
        assertTrue(sc.getGrant(id).revoked);

        // An unauthorized party cannot revoke with its own signature.
        uint256 id2 = rootGrant(daily(orch, ONE));
        bytes memory bad = signRevoke(SUB_PK, id2, sub, bytes32("r2"), dl);
        vm.expectRevert(SpendController.NotAuthorized.selector);
        sc.revokeWithSig(id2, sub, bytes32("r2"), dl, bad);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Hierarchy
    // ─────────────────────────────────────────────────────────────────────

    function _orchRoot() internal returns (uint256 id) {
        SpendController.GrantParams memory p = daily(orch, ONE);
        p.canDelegate = true;
        id = rootGrant(p);
    }

    function test_subGrant_requiresDelegableParentAndParentAgent() public {
        uint256 plain = rootGrant(daily(orch, ONE)); // canDelegate = false
        vm.prank(orch);
        vm.expectRevert(abi.encodeWithSelector(SpendController.NotDelegable.selector, plain));
        sc.createSubGrant(plain, daily(sub, 100_000));

        uint256 root = _orchRoot();
        vm.prank(user); // not even the owner can open a sub-grant for the orchestrator (sub-grants are the orchestrator's decision)
        vm.expectRevert(SpendController.NotAuthorized.selector);
        sc.createSubGrant(root, daily(sub, 100_000));
    }

    function test_subGrant_cannotExceedParent() public {
        uint256 root = _orchRoot();
        vm.startPrank(orch);

        vm.expectRevert(abi.encodeWithSelector(SpendController.ExceedsParent.selector, "periodLimit"));
        sc.createSubGrant(root, daily(sub, ONE + 1));

        SpendController.GrantParams memory p = total(sub, 100_000);
        p.totalLimit = 0;
        p.periodLimit = 100_000;
        p.period = 1 hours; // a shorter period is allowed: the parent's daily counter still applies
        sc.createSubGrant(root, p);

        p = daily(sub, 100_000);
        p.totalLimit = 1; // no total limit above: allowed below
        sc.createSubGrant(root, p);
        vm.stopPrank();

        SpendController.GrantParams memory capped = daily(orch, ONE);
        capped.canDelegate = true;
        capped.totalLimit = 2 * ONE;
        uint256 cappedRoot = rootGrant(capped);
        vm.startPrank(orch);
        vm.expectRevert(abi.encodeWithSelector(SpendController.ExceedsParent.selector, "totalLimit"));
        sc.createSubGrant(cappedRoot, total(sub, 2 * ONE + 1));

        p = daily(sub, 100_000);
        p.expiry = uint40(block.timestamp + 31 days);
        vm.expectRevert(abi.encodeWithSelector(SpendController.ExceedsParent.selector, "expiry"));
        sc.createSubGrant(root, p);
        vm.stopPrank();
    }

    function test_subGrant_taskTotalUnderDailyParent_parentDailyStillApplies() public {
        uint256 root = _orchRoot(); // orchestrator: 1 per day
        vm.prank(orch);
        uint256 child = sc.createSubGrant(root, total(sub, 3 * ONE)); // sub-agent: 3 in total for the task, no daily limit
        vm.prank(sub);
        sc.topUp(child, ONE);
        vm.prank(sub);
        vm.expectRevert(abi.encodeWithSelector(SpendController.PeriodLimitExceeded.selector, root, 0));
        sc.topUp(child, 1); // its own limit suffices but the parent's daily limit is used up
        vm.warp(T0 + 1 days);
        vm.prank(sub);
        sc.topUp(child, ONE);
        assertEq(sc.available(child), ONE * 0); // today's parent limit is used up
    }

    function test_subGrant_inheritsOwnerAndToken_topUpCountsAgainstParent() public {
        uint256 root = _orchRoot(); // orchestrator: 1 per day
        vm.prank(orch);
        uint256 child = sc.createSubGrant(root, daily(sub, 700_000)); // sub-agent: 0.7 per day

        SpendController.Grant memory c = sc.getGrant(child);
        assertEq(c.owner, user);
        assertEq(c.token, address(usdc));
        assertEq(c.depth, 1);

        vm.prank(sub);
        sc.topUp(child, 700_000);
        assertEq(usdc.balanceOf(sub), 700_000); // funds go directly from the user to the sub-agent
        assertEq(sc.getGrant(root).spent, 700_000); // also recorded on the parent grant

        // The orchestrator itself can take 0.3 more but not 0.31 (the sub-agent's spending came out of its limit).
        vm.prank(orch);
        vm.expectRevert(abi.encodeWithSelector(SpendController.PeriodLimitExceeded.selector, root, 300_000));
        sc.topUp(root, 310_000);
        vm.prank(orch);
        sc.topUp(root, 300_000);

        // Now the parent limit is used up even though the sub-agent's own limit isn't.
        assertEq(sc.available(child), 0);
    }

    function test_subGrant_siblingsShareParentLimit() public {
        uint256 root = _orchRoot();
        vm.startPrank(orch);
        uint256 a = sc.createSubGrant(root, daily(sub, 700_000));
        uint256 b = sc.createSubGrant(root, daily(relay, 700_000)); // together they may exceed the parent limit…
        vm.stopPrank();
        vm.prank(sub);
        sc.topUp(a, 700_000);
        vm.prank(relay);
        vm.expectRevert(abi.encodeWithSelector(SpendController.PeriodLimitExceeded.selector, root, 300_000));
        sc.topUp(b, 400_000); // …but the parent limit is enforced along the chain
    }

    function test_parentRevoked_childInactive_andAncestorCanRevokeChild() public {
        uint256 root = _orchRoot();
        vm.prank(orch);
        uint256 child = sc.createSubGrant(root, daily(sub, 100_000));

        vm.prank(orch); // the parent grant's agent can revoke a sub-grant
        sc.revoke(child);
        assertTrue(sc.getGrant(child).revoked);

        vm.prank(orch);
        uint256 child2 = sc.createSubGrant(root, daily(sub, 100_000));
        vm.prank(user);
        sc.revoke(root); // root revoked → the sub-grant is invalid on its own
        vm.prank(sub);
        vm.expectRevert(abi.encodeWithSelector(SpendController.GrantInactive.selector, root));
        sc.topUp(child2, 1);

        vm.prank(orch); // no new sub-grant from a revoked parent
        vm.expectRevert(abi.encodeWithSelector(SpendController.GrantInactive.selector, root));
        sc.createSubGrant(root, daily(sub, 100_000));
    }

    function test_subGrant_childCannotRevokeParent() public {
        uint256 root = _orchRoot();
        vm.prank(orch);
        sc.createSubGrant(root, daily(sub, 100_000));
        vm.prank(sub);
        vm.expectRevert(SpendController.NotAuthorized.selector);
        sc.revoke(root);
    }

    function test_subGrantWithSig_gaslessOrchestrator() public {
        uint256 root = _orchRoot();
        SpendController.GrantParams memory p = daily(sub, 100_000);
        uint256 dl = block.timestamp + 600;
        bytes memory sig = signSub(ORCH_PK, root, p, bytes32("s"), dl);
        vm.prank(relay);
        uint256 child = sc.createSubGrantWithSig(root, p, 0, address(0), bytes32("s"), dl, sig);
        assertEq(sc.getGrant(child).parent, root);

        bytes memory bad = signSub(SUB_PK, root, p, bytes32("s2"), dl);
        vm.expectRevert(SpendController.InvalidSignature.selector);
        sc.createSubGrantWithSig(root, p, 0, address(0), bytes32("s2"), dl, bad);
    }

    function test_maxDepth() public {
        uint256 id = _orchRoot();
        address[3] memory agents = [makeAddr("d1"), makeAddr("d2"), makeAddr("d3")];
        address parentAgent = orch;
        for (uint256 i = 0; i < 3; i++) {
            SpendController.GrantParams memory p = daily(agents[i], ONE);
            p.canDelegate = true;
            vm.prank(parentAgent);
            id = sc.createSubGrant(id, p);
            parentAgent = agents[i];
        }
        assertEq(sc.getGrant(id).depth, 3); // 4 levels: root + 3
        vm.prank(parentAgent);
        vm.expectRevert(SpendController.MaxDepthExceeded.selector);
        sc.createSubGrant(id, daily(makeAddr("d4"), ONE));

        vm.prank(agents[2]); // a top-up from the deepest grant walks the whole chain
        sc.topUp(id, 1000);
        assertEq(sc.getGrant(1).spent, 1000);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Fuzz
    // ─────────────────────────────────────────────────────────────────────

    /// Across random sequences of amounts and times, no period can exceed its limit.
    function testFuzz_periodLimitNeverExceeded(uint96[8] memory amounts, uint32[8] memory gaps) public {
        uint256 id = rootGrant(daily(orch, ONE));
        uint256 windowStart = T0;
        uint256 inWindow;
        for (uint256 i = 0; i < 8; i++) {
            vm.warp(block.timestamp + (gaps[i] % 2 days));
            uint256 amt = bound(amounts[i], 1, 2 * uint256(ONE));
            if (block.timestamp >= windowStart + 1 days) {
                windowStart += ((block.timestamp - windowStart) / 1 days) * 1 days;
                inWindow = 0;
            }
            bool fits = inWindow + amt <= ONE && block.timestamp <= sc.getGrant(id).expiry;
            vm.prank(orch);
            if (fits) {
                sc.topUp(id, amt);
                inWindow += amt;
            } else {
                vm.expectRevert();
                sc.topUp(id, amt);
            }
            assertLe(sc.getGrant(id).spentInPeriod, ONE);
        }
    }

    function testFuzz_totalLimitNeverExceeded(uint96 cap, uint96[6] memory amounts) public {
        cap = uint96(bound(cap, 1, 50 * uint256(ONE)));
        uint256 id = rootGrant(total(orch, cap));
        uint256 sum;
        for (uint256 i = 0; i < 6; i++) {
            uint256 amt = bound(amounts[i], 1, cap);
            vm.prank(orch);
            if (sum + amt <= cap) {
                sc.topUp(id, amt);
                sum += amt;
            } else {
                vm.expectRevert(abi.encodeWithSelector(SpendController.TotalLimitExceeded.selector, id, cap - sum));
                sc.topUp(id, amt);
            }
        }
        assertEq(sc.getGrant(id).spent, sum);
        assertEq(usdc.balanceOf(orch), sum);
    }
}
