// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

/// Passes one signed EIP-3009 transfer on to the token, after a look at what its payer may have changed since it was checked. The token
/// checks the signature and writes the nonce before it finds that the money is gone, and asks a payer whose account has become a contract
/// (EIP-7702) for its opinion, which may cost all the gas there is. Here such a transfer ends before any of that. A nonce that is used or
/// cancelled would end at the token too, but later: asked for here, it's what costs least to find out.
///
/// Takes the very calldata of `transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)`; anything
/// behind it is passed on too. No owner, no storage, no allowance, holds nothing: the transfer goes where its payer signed it to go, or the
/// transaction reverts.
contract SettleGuard {
    address public immutable token;

    error NotATransfer();
    error PayerHasCode();
    error AuthorizationUsed();
    error BalanceTooLow();

    constructor(address token_) {
        require(token_.code.length != 0);
        token = token_;
    }

    fallback() external {
        if (msg.data.length < 292 || msg.sig != 0xe3ee160e) revert NotATransfer();
        address from = address(uint160(uint256(bytes32(msg.data[4:36]))));
        if (from.code.length != 0) revert PayerHasCode();
        address t = token;
        if (IToken(t).authorizationState(from, bytes32(msg.data[164:196]))) revert AuthorizationUsed();
        if (IToken(t).balanceOf(from) < uint256(bytes32(msg.data[68:100]))) revert BalanceTooLow();
        assembly ("memory-safe") {
            let p := mload(0x40)
            calldatacopy(p, 0, calldatasize())
            if iszero(call(gas(), t, 0, p, calldatasize(), 0, 0)) {
                returndatacopy(p, 0, returndatasize())
                revert(p, returndatasize())
            }
        }
    }
}

interface IToken {
    function balanceOf(address) external view returns (uint256);
    function authorizationState(address, bytes32) external view returns (bool);
}
