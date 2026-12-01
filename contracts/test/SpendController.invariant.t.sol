// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {SpendController} from "../src/SpendController.sol";
import {MockUSDC} from "./mocks/Mocks.sol";

/// @dev Actor generating random actions over a root (orchestrator) + two sub-agents + one grandchild grant:
///      top-ups, time warps, revocations. Failed calls are swallowed; invariants are checked after every step.
contract Handler is Test {
    SpendController public sc;
    MockUSDC public usdc;
    address public user;
    uint256[4] public ids; // [root, sub A, sub B, A's child]
    address[4] public agents;
    uint256[4] public agentPks;
    address public feeRecipient = makeAddr("relay");
    uint256 public fees; // sum of successful fees
    uint256 nonceSeq;
    uint256 public toppedUp; // sum of successful top-ups (ghost counter)
    uint256 public okCalls; // number of successful top-ups (coverage measure)
    uint256 public limitRejects; // rejected because of a limit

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

    /// Signed top-up with a fee (the relay path): amount to the agent, fee to the relay; both count against the limits.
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
        // Keep revocations rare (~2%): frequent revocation makes later top-ups meaningless. The root is never revoked.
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
            SpendController.GrantParams(agents[0], 5e6, 1 days, 60e6, exp, true) // 5 per day, 60 in total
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

    /// Coverage check: a meaningful number of top-ups must actually succeed (otherwise the invariants pass vacuously).
    function afterInvariant() public view {
        assertGt(handler.okCalls(), 0, "no successful top-up");
    }

    /// The contract never holds tokens.
    function invariant_controllerHoldsNothing() public view {
        assertEq(usdc.balanceOf(address(sc)), 0);
    }

    /// For every grant: spent in period ≤ periodic limit, total spent ≤ total limit.
    function invariant_limitsRespected() public view {
        for (uint256 i = 0; i < 4; i++) {
            SpendController.Grant memory g = sc.getGrant(handler.ids(i));
            if (g.periodLimit != 0) assertLe(g.spentInPeriod, g.periodLimit);
            if (g.totalLimit != 0) assertLe(g.spent, g.totalLimit);
        }
    }

    /// Sub-grant spending is also recorded on the parent: parent ≥ sum of its children.
    function invariant_parentCoversChildren() public view {
        SpendController.Grant memory root = sc.getGrant(handler.ids(0));
        SpendController.Grant memory a = sc.getGrant(handler.ids(1));
        SpendController.Grant memory b = sc.getGrant(handler.ids(2));
        SpendController.Grant memory a1 = sc.getGrant(handler.ids(3));
        assertGe(root.spent, uint256(a.spent) + b.spent);
        assertGe(a.spent, a1.spent);
    }

    /// Money is conserved: out of the user = to the agents + fees = the root grant's counter.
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
