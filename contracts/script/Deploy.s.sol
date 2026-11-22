// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {Script, console} from "forge-std/Script.sol";
import {SpendController} from "../src/SpendController.sol";

/// @dev Dağıtım: anahtar ortam değişkeninden okunur (komut satırında görünmez, loglanmaz).
///      npm run contracts:deploy   (kök .env'deki BUDGET_RELAYER_PRIVATE_KEY ve BASE_SEPOLIA_RPC_URL)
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
