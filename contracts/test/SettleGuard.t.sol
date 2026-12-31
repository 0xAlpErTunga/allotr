// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {SettleGuard} from "../src/SettleGuard.sol";

/// @dev The parts of USDC (FiatTokenV2_2) that matter here, in its order: time, nonce, signature, and the balance last.
contract TransferToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(bytes32 => bool)) public authorizationState;
    bytes32 public constant TYPEHASH =
        keccak256("TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)");

    function mint(address to, uint256 value) external {
        balanceOf[to] += value;
    }

    function burn(address from, uint256 value) external {
        balanceOf[from] -= value;
    }

    function cancel(address from, bytes32 nonce) external {
        authorizationState[from][nonce] = true;
    }

    function digest(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", bytes32(uint256(uint160(address(this)))), keccak256(abi.encode(TYPEHASH, from, to, value, validAfter, validBefore, nonce))));
    }

    function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external {
        require(block.timestamp > validAfter, "FiatTokenV2: authorization is not yet valid");
        require(block.timestamp < validBefore, "FiatTokenV2: authorization is expired");
        require(!authorizationState[from][nonce], "FiatTokenV2: authorization is used or canceled");
        bytes32 h = digest(from, to, value, validAfter, validBefore, nonce);
        if (from.code.length == 0) require(ecrecover(h, v, r, s) == from, "FiatTokenV2: invalid signature");
        else require(IERC1271(from).isValidSignature(h, abi.encodePacked(r, s, v)) == 0x1626ba7e, "FiatTokenV2: invalid signature");
        authorizationState[from][nonce] = true;
        require(balanceOf[from] >= value, "ERC20: transfer amount exceeds balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
    }
}

interface IERC1271 {
    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4);
}

/// @dev What a payer can turn its account into: burns whatever gas it gets.
contract GasBurner {
    fallback() external {
        for (uint256 i;; ++i) keccak256(abi.encode(i));
    }
}

contract SettleGuardTest is Test {
    TransferToken internal token;
    SettleGuard internal guard;
    uint256 internal constant PK = 0xA11CE;
    address internal payer;
    address internal shop = makeAddr("shop");

    function setUp() public {
        vm.warp(1_800_000_000);
        token = new TransferToken();
        guard = new SettleGuard(address(token));
        payer = vm.addr(PK);
        token.mint(payer, 100);
    }

    function call_(address to, uint256 value, bytes32 nonce) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PK, token.digest(payer, to, value, 0, type(uint256).max, nonce));
        return abi.encodeCall(TransferToken.transferWithAuthorization, (payer, to, value, 0, type(uint256).max, nonce, v, r, s));
    }

    function send(bytes memory data) internal returns (bool ok, bytes memory why) {
        (ok, why) = address(guard).call{gas: 150_000}(data);
    }

    function test_passesTheTransferOn(uint256 value, bytes32 nonce, bytes calldata behind) public {
        value = bound(value, 0, 100);
        (bool ok,) = send(abi.encodePacked(call_(shop, value, nonce), behind));
        assertTrue(ok);
        assertEq(token.balanceOf(shop), value);
        assertEq(token.balanceOf(payer), 100 - value);
        assertTrue(token.authorizationState(payer, nonce));
    }

    function test_theMoneyIsGone(uint256 left, uint256 value) public {
        value = bound(value, 1, 100);
        left = bound(left, 0, value - 1);
        bytes memory data = call_(shop, value, bytes32(uint256(1)));
        token.burn(payer, 100 - left);
        (bool ok, bytes memory why) = send(data);
        assertFalse(ok);
        assertEq(bytes4(why), SettleGuard.BalanceTooLow.selector);
        assertEq(token.balanceOf(shop), 0);
    }

    function test_cancelled() public {
        bytes memory data = call_(shop, 1, bytes32(uint256(1)));
        token.cancel(payer, bytes32(uint256(1)));
        (bool ok, bytes memory why) = send(data);
        assertFalse(ok);
        assertEq(bytes4(why), SettleGuard.AuthorizationUsed.selector);
    }

    function test_paysOnce() public {
        bytes memory data = call_(shop, 1, bytes32(uint256(1)));
        (bool ok,) = send(data);
        assertTrue(ok);
        (ok,) = send(data);
        assertFalse(ok);
        assertEq(token.balanceOf(shop), 1);
    }

    function test_aPayerThatBecameAContractBurnsNothing() public {
        bytes memory data = call_(shop, 1, bytes32(uint256(1)));
        vm.etch(payer, abi.encodePacked(hex"ef0100", address(new GasBurner())));
        uint256 before = gasleft();
        (bool ok, bytes memory why) = send(data);
        assertFalse(ok);
        assertEq(bytes4(why), SettleGuard.PayerHasCode.selector);
        assertLt(before - gasleft(), 15_000);
    }

    function test_nobodyElseCanChangeWhereItGoes(address thief) public {
        vm.assume(thief != shop);
        bytes memory data = call_(shop, 5, bytes32(uint256(1)));
        assembly {
            mstore(add(data, 68), thief) // the `to` word: 32 (length) + 4 (selector) + 32 (from)
        }
        (bool ok,) = send(data);
        assertFalse(ok);
        assertEq(token.balanceOf(payer), 100);
    }

    function test_nothingButTransfers(bytes calldata data) public {
        vm.assume(data.length < 4 || bytes4(data[:4]) != TransferToken.transferWithAuthorization.selector);
        (bool ok, bytes memory why) = send(data);
        assertFalse(ok);
        assertEq(bytes4(why), SettleGuard.NotATransfer.selector);
    }

    function test_tooShort(uint256 cut) public {
        bytes memory data = call_(shop, 1, bytes32(uint256(1)));
        cut = bound(cut, 4, data.length - 1);
        assembly {
            mstore(data, cut)
        }
        (bool ok, bytes memory why) = send(data);
        assertFalse(ok);
        assertEq(bytes4(why), SettleGuard.NotATransfer.selector);
    }

    function test_takesNoEther() public {
        vm.deal(address(this), 1);
        (bool ok,) = address(guard).call{value: 1}(call_(shop, 1, bytes32(uint256(1))));
        assertFalse(ok);
    }

    function test_needsAToken() public {
        vm.expectRevert();
        new SettleGuard(makeAddr("nobody"));
    }
}
