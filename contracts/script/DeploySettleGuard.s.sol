// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Script, console} from "forge-std/Script.sol";
import {SettleGuard} from "../src/SettleGuard.sol";

/// @dev Same way as DeployDeterministic.s.sol; the address also depends on the token.
///      Predict (no transaction):  cd contracts && TOKEN=<usdc> forge script script/DeploySettleGuard.s.sol --rpc-url <base rpc>
///      Deploy:                    the same with --ledger --sender <address> --broadcast
///      Then FACILITATOR_SETTLE_GUARD=<address>.
contract DeploySettleGuard is Script {
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 constant SALT = keccak256("allotr.settle-guard.v1");

    function run() external returns (address addr) {
        address token = vm.envAddress("TOKEN");
        bytes32 code = keccak256(abi.encodePacked(type(SettleGuard).creationCode, abi.encode(token)));
        addr = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), CREATE2_DEPLOYER, SALT, code)))));
        console.log("chainId:", block.chainid);
        console.log("SettleGuard (CREATE2):", addr);
        require(token.code.length > 0, "no token at TOKEN on this chain");
        if (addr.code.length > 0) {
            console.log("already deployed; nothing to do");
            return addr;
        }
        vm.startBroadcast();
        SettleGuard guard = new SettleGuard{salt: SALT}(token);
        vm.stopBroadcast();
        require(address(guard) == addr, "deployed address differs from the prediction");
        console.log("deployed");
    }
}
