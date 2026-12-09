// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {SpendController} from "../src/SpendController.sol";
import {MockUSDC} from "./mocks/Mocks.sol";

/// @dev Shared setup and EIP-712 signing helpers.
abstract contract BaseTest is Test {
    SpendController internal sc;
    MockUSDC internal usdc;

    uint256 internal constant USER_PK = 0xA11CE;
    uint256 internal constant ORCH_PK = 0x0BC;
    uint256 internal constant SUB_PK = 0x5AB;
    address internal user;
    address internal orch;
    address internal sub;
    address internal relay = makeAddr("relay");

    uint256 internal constant T0 = 1_800_000_000;
    uint96 internal constant ONE = 1e6; // 1 USDC

    function setUp() public virtual {
        vm.warp(T0);
        sc = new SpendController();
        usdc = new MockUSDC();
        user = vm.addr(USER_PK);
        orch = vm.addr(ORCH_PK);
        sub = vm.addr(SUB_PK);
        usdc.mint(user, 100 * uint256(ONE));
        vm.prank(user);
        usdc.approve(address(sc), type(uint256).max);
    }

    // ── parameter shortcuts ──────────────────────────────────────────────

    function daily(address agent, uint96 perDay) internal view returns (SpendController.GrantParams memory) {
        return SpendController.GrantParams({
            agent: agent,
            periodLimit: perDay,
            period: 1 days,
            totalLimit: 0,
            expiry: uint40(block.timestamp + 30 days),
            canDelegate: false
        });
    }

    function total(address agent, uint96 cap) internal view returns (SpendController.GrantParams memory) {
        return SpendController.GrantParams({
            agent: agent,
            periodLimit: 0,
            period: 0,
            totalLimit: cap,
            expiry: uint40(block.timestamp + 30 days),
            canDelegate: false
        });
    }

    function rootGrant(SpendController.GrantParams memory p) internal returns (uint256 id) {
        vm.prank(user);
        id = sc.createGrant(address(usdc), p);
    }

    // ── EIP-712 signatures ───────────────────────────────────────────────

    function digest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", sc.domainSeparator(), structHash));
    }

    function sign(uint256 pk, bytes32 structHash) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, structHash);
        return abi.encodePacked(r, s, v);
    }

    function signTopUp(uint256 pk, uint256 grantId, uint256 amount, bytes32 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return signTopUpFee(pk, grantId, amount, 0, address(0), nonce, deadline);
    }

    function signTopUpFee(
        uint256 pk,
        uint256 grantId,
        uint256 amount,
        uint256 fee,
        address feeRecipient,
        bytes32 nonce,
        uint256 deadline
    ) internal view returns (bytes memory) {
        return sign(
            pk, digest(keccak256(abi.encode(sc.TOP_UP_TYPEHASH(), grantId, amount, fee, feeRecipient, nonce, deadline)))
        );
    }

    function signCreate(
        uint256 pk,
        address owner,
        address token,
        SpendController.GrantParams memory p,
        bytes32 nonce,
        uint256 deadline
    ) internal view returns (bytes memory) {
        return signCreateFee(pk, owner, token, p, 0, address(0), nonce, deadline);
    }

    function signCreateFee(
        uint256 pk,
        address owner,
        address token,
        SpendController.GrantParams memory p,
        uint256 fee,
        address feeRecipient,
        bytes32 nonce,
        uint256 deadline
    ) internal view returns (bytes memory) {
        bytes32 h = keccak256(
            abi.encode(
                sc.CREATE_GRANT_TYPEHASH(),
                owner,
                token,
                p.agent,
                p.periodLimit,
                p.period,
                p.totalLimit,
                p.expiry,
                p.canDelegate,
                fee,
                feeRecipient,
                nonce,
                deadline
            )
        );
        return sign(pk, digest(h));
    }

    /// @dev Same split encoding as the contract (two abi.encode halves = one abi.encode of all static words).
    function signCreatePermit(
        uint256 pk,
        address owner,
        address token,
        SpendController.GrantParams memory p,
        uint256 fee,
        address feeRecipient,
        SpendController.PermitData memory permit,
        bytes32 nonce,
        uint256 deadline
    ) internal view returns (bytes memory) {
        bytes32 h = keccak256(
            bytes.concat(
                abi.encode(
                    sc.CREATE_GRANT_WITH_PERMIT_TYPEHASH(), owner, token, p.agent, p.periodLimit, p.period, p.totalLimit, p.expiry
                ),
                abi.encode(p.canDelegate, fee, feeRecipient, permit.value, permit.deadline, permit.nonce, nonce, deadline)
            )
        );
        return sign(pk, digest(h));
    }

    function signSub(uint256 pk, uint256 parentId, SpendController.GrantParams memory p, bytes32 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return signSubFee(pk, parentId, p, 0, address(0), nonce, deadline);
    }

    function signSubFee(
        uint256 pk,
        uint256 parentId,
        SpendController.GrantParams memory p,
        uint256 fee,
        address feeRecipient,
        bytes32 nonce,
        uint256 deadline
    ) internal view returns (bytes memory) {
        bytes32 h = keccak256(
            abi.encode(
                sc.CREATE_SUBGRANT_TYPEHASH(),
                parentId,
                p.agent,
                p.periodLimit,
                p.period,
                p.totalLimit,
                p.expiry,
                p.canDelegate,
                fee,
                feeRecipient,
                nonce,
                deadline
            )
        );
        return sign(pk, digest(h));
    }

    function signRevoke(uint256 pk, uint256 grantId, address signer, bytes32 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return sign(pk, digest(keccak256(abi.encode(sc.REVOKE_TYPEHASH(), grantId, signer, nonce, deadline))));
    }
    function signPermit(uint256 pk, uint256 value, uint256 dl) internal view returns (SpendController.PermitData memory) {
        address owner = vm.addr(pk);
        bytes32 h = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                owner,
                address(sc),
                value,
                usdc.nonces(owner),
                dl
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), h)));
        return SpendController.PermitData(value, dl, usdc.nonces(owner), v, r, s);
    }

}
