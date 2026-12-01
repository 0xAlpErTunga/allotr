// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Script, console} from "forge-std/Script.sol";
import {SpendController} from "../src/SpendController.sol";

/// @dev Deployment: the key is read from an environment variable (not visible on the command line, never logged).
///      npm run contracts:deploy   (BUDGET_RELAYER_PRIVATE_KEY and BASE_SEPOLIA_RPC_URL from the root .env)
contract Deploy is Script {
    function run() external returns (SpendController sc) {
        uint256 pk = vm.envUint("BUDGET_RELAYER_PRIVATE_KEY");
        vm.startBroadcast(pk);
        sc = new SpendController();
        vm.stopBroadcast();
        console.log("SpendController:", address(sc));
        console.log("chainId:", block.chainid);
    }
}
