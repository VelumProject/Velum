// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./utils/TestBase.sol";
import {MockStable} from "./mocks/Mocks.sol";
import {PaymentRouter402} from "../src/PaymentRouter402.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

contract PaymentRouter402Test is TestBase {
    PaymentRouter402 internal pr;
    MockStable internal usd;
    address internal admin;
    address internal settler;
    address internal treasury;
    uint256 internal payerKey = 0xB0B;
    address internal payer;

    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    function setUp() public {
        vm.warp(1_790_000_000);
        admin = makeAddr("safe");
        settler = makeAddr("gateway");
        treasury = makeAddr("treasury");
        payer = vm.addr(payerKey);
        pr = new PaymentRouter402(admin, settler, treasury);
        usd = new MockStable();
        usd.mint(payer, 100e6);
        vm.prank(admin);
        pr.setAcceptedToken(address(usd), true);
    }

    function _auth(uint256 value, bytes32 requestId, uint256 validBefore)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 digest = usd.hashAuthorization(
            usd.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), payer, address(pr), value, 0, validBefore, requestId
        );
        return vm.sign(payerKey, digest);
    }

    function test_Eip3009PaymentIsBoundToRequestId() public {
        bytes32 req = keccak256("request-1");
        (uint8 v, bytes32 r, bytes32 s) = _auth(2e6, req, block.timestamp + 300);
        vm.expectEmit();
        emit PaymentRouter402.Paid(req, payer, address(usd), 2e6, 1);
        vm.prank(settler);
        pr.settleWithAuthorization(address(usd), payer, 2e6, 0, block.timestamp + 300, req, v, r, s);
        assertEq(usd.balanceOf(treasury), 2e6);
        assertTrue(pr.settled(req));

        // replaying the request id is refused
        vm.prank(settler);
        vm.expectRevert(abi.encodeWithSelector(PaymentRouter402.AlreadySettled.selector, req));
        pr.settleWithAuthorization(address(usd), payer, 2e6, 0, block.timestamp + 300, req, v, r, s);
        // reusing the signature for another request id fails at the token (nonce mismatch)
        vm.prank(settler);
        vm.expectRevert(MockStable.InvalidSignature.selector);
        pr.settleWithAuthorization(address(usd), payer, 2e6, 0, block.timestamp + 300, keccak256("request-2"), v, r, s);
    }

    function test_ExpiredAuthorizationFails() public {
        bytes32 req = keccak256("late");
        (uint8 v, bytes32 r, bytes32 s) = _auth(1e6, req, block.timestamp + 10);
        vm.warp(block.timestamp + 11);
        vm.prank(settler);
        vm.expectRevert(MockStable.AuthorizationExpired.selector);
        pr.settleWithAuthorization(address(usd), payer, 1e6, 0, block.timestamp - 1, req, v, r, s);
    }

    function _permit(uint256 value, uint256 deadline) internal view returns (uint8, bytes32, bytes32) {
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                usd.DOMAIN_SEPARATOR(),
                keccak256(abi.encode(PERMIT_TYPEHASH, payer, address(pr), value, usd.nonces(payer), deadline))
            )
        );
        return vm.sign(payerKey, digest);
    }

    function test_PermitPathAndFrontRunTolerance() public {
        uint256 deadline = block.timestamp + 300;
        (uint8 v, bytes32 r, bytes32 s) = _permit(3e6, deadline);
        // a third party front-runs the permit: settlement must still succeed
        usd.permit(payer, address(pr), 3e6, deadline, v, r, s);
        vm.prank(settler);
        pr.settleWithPermit(address(usd), payer, 3e6, deadline, keccak256("p1"), v, r, s);
        assertEq(usd.balanceOf(treasury), 3e6);
        // no allowance left and a bogus signature: refused
        vm.prank(settler);
        vm.expectRevert(PaymentRouter402.InsufficientAllowance.selector);
        pr.settleWithPermit(address(usd), payer, 3e6, deadline, keccak256("p2"), v, r, s);
    }

    function test_Guards() public {
        bytes32 req = keccak256("g");
        vm.startPrank(settler);
        vm.expectRevert(abi.encodeWithSelector(PaymentRouter402.TokenNotAccepted.selector, address(0xdead)));
        pr.settleWithAuthorization(address(0xdead), payer, 1, 0, 0, req, 0, 0, 0);
        vm.expectRevert(PaymentRouter402.ZeroAmount.selector);
        pr.settleWithPermit(address(usd), payer, 0, 0, req, 0, 0, 0);
        vm.stopPrank();
        bytes32 role = pr.SETTLER_ROLE();
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, payer, role));
        pr.settleWithAuthorization(address(usd), payer, 1, 0, 0, req, 0, 0, 0);
        vm.prank(admin);
        vm.expectRevert(PaymentRouter402.ZeroAddress.selector);
        pr.setAcceptedToken(address(0), true);
        vm.expectRevert(PaymentRouter402.ZeroAddress.selector);
        new PaymentRouter402(admin, settler, address(0));
    }

    function test_PauseAndTokenToggle() public {
        vm.prank(admin);
        pr.pause();
        vm.prank(settler);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pr.settleWithAuthorization(address(usd), payer, 1, 0, 0, bytes32(0), 0, 0, 0);
        vm.prank(settler);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pr.settleWithPermit(address(usd), payer, 1, 0, bytes32(0), 0, 0, 0);
        vm.startPrank(admin);
        pr.unpause();
        vm.expectEmit();
        emit PaymentRouter402.TokenAccepted(address(usd), false);
        pr.setAcceptedToken(address(usd), false);
        vm.stopPrank();
        assertFalse(pr.acceptedToken(address(usd)));
    }

    function testFuzz_PaymentsLandInTreasury(uint256 value, bytes32 req) public {
        value = bound(value, 1, 100e6);
        (uint8 v, bytes32 r, bytes32 s) = _auth(value, req, block.timestamp + 60);
        vm.prank(settler);
        pr.settleWithAuthorization(address(usd), payer, value, 0, block.timestamp + 60, req, v, r, s);
        assertEq(usd.balanceOf(treasury), value);
        assertEq(usd.balanceOf(address(pr)), 0);
    }
}
