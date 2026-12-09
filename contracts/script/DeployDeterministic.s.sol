// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Script, console} from "forge-std/Script.sol";
import {SpendController} from "../src/SpendController.sol";

/// @dev Same address on every chain: CREATE2 through the standard deterministic deployer
///      (0x4e59b44847b379578588920cA78FbF26c0B4956C, present on Base and Base Sepolia). The address depends only on this salt and
///      the exact bytecode (no constructor arguments; `bytecode_hash = "none"`), not on who deploys it or their nonce. Any change
///      to the contract or the compiler settings gives a new address.
///
///      Predict (no transaction):   npm run contracts:predict
///      Deploy (mainnet): the signer comes from the command line, never from an env variable or this repo, e.g. a hardware wallet:
///        cd contracts && forge script script/DeployDeterministic.s.sol --rpc-url <base rpc> --ledger --sender <address> --broadcast
///      If the contract is already at the address the script does nothing (re-running it is safe).
contract DeployDeterministic is Script {
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 constant SALT = keccak256("allotr.spend-controller.v1");

    function predicted() public pure returns (address) {
        bytes32 h = keccak256(abi.encodePacked(bytes1(0xff), CREATE2_DEPLOYER, SALT, keccak256(type(SpendController).creationCode)));
        return address(uint160(uint256(h)));
    }

    function run() external returns (address addr) {
        addr = predicted();
        console.log("chainId:", block.chainid);
        console.log("SpendController (CREATE2):", addr);
        require(CREATE2_DEPLOYER.code.length > 0, "no CREATE2 deployer on this chain");
        if (addr.code.length > 0) {
            console.log("already deployed; nothing to do");
            return addr;
        }
        vm.startBroadcast();
        SpendController sc = new SpendController{salt: SALT}();
        vm.stopBroadcast();
        require(address(sc) == addr, "deployed address differs from the prediction");
        console.log("deployed");
    }
}
