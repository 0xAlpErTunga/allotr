// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {console} from "forge-std/console.sol";
import {SpendController} from "../src/SpendController.sol";
import {BaseTest} from "./Base.t.sol";

/// @dev Realistic gas measurements. Run with `forge test --isolate --match-contract Gas -vv`:
///      --isolate makes each call a separate transaction (cold storage and the 21k per-transaction base included).
contract GasTest is BaseTest {
    function _log(string memory what) internal {
        console.log("%s: %d gas", what, vm.lastCallGas().gasTotalUsed);
    }

    function test_gas_topUpScenarios() public {
        SpendController.GrantParams memory p = daily(orch, ONE);
        p.canDelegate = true;
        uint256 root = rootGrant(p);
        _log("createGrant (root)");

        uint256 dl = block.timestamp + 600;
        bytes memory s1 = signTopUp(ORCH_PK, root, 100_000, bytes32("1"), dl);
        sc.topUpWithSig(root, 100_000, 0, address(0), bytes32("1"), dl, s1);
        _log("topUpWithSig root, recipient's first USDC");

        bytes memory s2 = signTopUp(ORCH_PK, root, 100_000, bytes32("2"), dl);
        sc.topUpWithSig(root, 100_000, 0, address(0), bytes32("2"), dl, s2);
        _log("topUpWithSig root, subsequent");

        vm.prank(orch);
        sc.topUp(root, 100_000);
        _log("topUp root (agent itself), subsequent");

        // bottom of a 4-level chain
        uint256 id = root;
        uint256[3] memory pks = [uint256(0xD1), 0xD2, 0xD3];
        address parentAgent = orch;
        for (uint256 i = 0; i < 3; i++) {
            SpendController.GrantParams memory c = daily(vm.addr(pks[i]), ONE);
            c.canDelegate = true;
            vm.prank(parentAgent);
            id = sc.createSubGrant(id, c);
            parentAgent = vm.addr(pks[i]);
        }
        bytes memory s3 = signTopUp(pks[2], id, 10_000, bytes32("3"), dl);
        sc.topUpWithSig(id, 10_000, 0, address(0), bytes32("3"), dl, s3);
        _log("topUpWithSig depth 3, first");
        bytes memory s4 = signTopUp(pks[2], id, 10_000, bytes32("4"), dl);
        sc.topUpWithSig(id, 10_000, 0, address(0), bytes32("4"), dl, s4);
        _log("topUpWithSig depth 3, subsequent");
    }

    function test_gas_topUpWithFee() public {
        uint256 root = rootGrant(daily(orch, ONE));
        uint256 dl = block.timestamp + 600;
        bytes memory s0 = signTopUp(ORCH_PK, root, 100_000, bytes32("0"), dl);
        sc.topUpWithSig(root, 100_000, 0, address(0), bytes32("0"), dl, s0); // keep the agent's first USDC out of the measurement

        bytes memory s1 = signTopUpFee(ORCH_PK, root, 100_000, 3_250, relay, bytes32("1"), dl);
        sc.topUpWithSig(root, 100_000, 3_250, relay, bytes32("1"), dl, s1);
        _log("topUpWithSig root + fee, relay's first USDC");

        bytes memory s2 = signTopUpFee(ORCH_PK, root, 100_000, 3_250, relay, bytes32("2"), dl);
        sc.topUpWithSig(root, 100_000, 3_250, relay, bytes32("2"), dl, s2);
        _log("topUpWithSig root + fee, subsequent");
    }

    function test_gas_createGrantWithPermit() public {
        uint256 pk = 0xBEEF;
        address alice = vm.addr(pk);
        usdc.mint(alice, 10 * uint256(ONE));
        usdc.mint(relay, 1); // keep the relay's first USDC out of the measurement (it already has a balance in production)
        uint256 dl = block.timestamp + 600;
        SpendController.PermitData memory permit = signPermit(pk, 5 * uint256(ONE), dl);
        SpendController.GrantParams memory p = daily(orch, ONE);
        bytes memory sig = signCreatePermit(pk, alice, address(usdc), p, 20_000, relay, permit, bytes32("g"), dl);
        sc.createGrantWithPermit(alice, address(usdc), p, 20_000, relay, bytes32("g"), dl, sig, permit);
        _log("createGrantWithPermit (permit + grant + fee, one transaction)");
    }
}
