// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {console} from "forge-std/console.sol";
import {SpendController} from "../src/SpendController.sol";
import {BaseTest} from "./Base.t.sol";

/// @dev Gerçekçi gas ölçümleri. `forge test --isolate --match-contract Gas -vv` ile çalıştırın:
///      --isolate her çağrıyı ayrı işlem yapar (soğuk depolama, işlem başı 21k dahil).
contract GasTest is BaseTest {
    function _log(string memory what) internal {
        console.log("%s: %d gas", what, vm.lastCallGas().gasTotalUsed);
    }

    function test_gas_topUpScenarios() public {
        SpendController.GrantParams memory p = daily(orch, ONE);
        p.canDelegate = true;
        uint256 root = rootGrant(p);
        _log("createGrant (kok)");

        uint256 dl = block.timestamp + 600;
        bytes memory s1 = signTopUp(ORCH_PK, root, 100_000, bytes32("1"), dl);
        sc.topUpWithSig(root, 100_000, 0, address(0), bytes32("1"), dl, s1);
        _log("topUpWithSig kok, alicinin ilk USDC'si");

        bytes memory s2 = signTopUp(ORCH_PK, root, 100_000, bytes32("2"), dl);
        sc.topUpWithSig(root, 100_000, 0, address(0), bytes32("2"), dl, s2);
        _log("topUpWithSig kok, sonraki");

        vm.prank(orch);
        sc.topUp(root, 100_000);
        _log("topUp kok (agent kendisi), sonraki");

        // 4 seviyeli zincirin en altı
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
        _log("topUpWithSig derinlik 3, ilk");
        bytes memory s4 = signTopUp(pks[2], id, 10_000, bytes32("4"), dl);
        sc.topUpWithSig(id, 10_000, 0, address(0), bytes32("4"), dl, s4);
        _log("topUpWithSig derinlik 3, sonraki");
    }

    function test_gas_topUpWithFee() public {
        uint256 root = rootGrant(daily(orch, ONE));
        uint256 dl = block.timestamp + 600;
        bytes memory s0 = signTopUp(ORCH_PK, root, 100_000, bytes32("0"), dl);
        sc.topUpWithSig(root, 100_000, 0, address(0), bytes32("0"), dl, s0); // agent'ın ilk USDC'si ölçüme girmesin

        bytes memory s1 = signTopUpFee(ORCH_PK, root, 100_000, 3_250, relay, bytes32("1"), dl);
        sc.topUpWithSig(root, 100_000, 3_250, relay, bytes32("1"), dl, s1);
        _log("topUpWithSig kok + ucret, relay'in ilk USDC'si");

        bytes memory s2 = signTopUpFee(ORCH_PK, root, 100_000, 3_250, relay, bytes32("2"), dl);
        sc.topUpWithSig(root, 100_000, 3_250, relay, bytes32("2"), dl, s2);
        _log("topUpWithSig kok + ucret, sonraki");
    }
}
