// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./utils/TestBase.sol";
import {MockStable, RejectEther} from "./mocks/Mocks.sol";
import {Treasury} from "../src/Treasury.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract TreasuryTest is TestBase {
    Treasury internal t;
    MockStable internal usd;
    address internal safe;
    address internal ops;
    address internal keeper;
    address internal burner;
    address internal payee;
    uint64 internal constant DELAY = 2 days;

    function setUp() public {
        safe = makeAddr("safe");
        ops = makeAddr("ops");
        keeper = makeAddr("keeper");
        burner = makeAddr("burner");
        payee = makeAddr("payee");
        t = new Treasury(safe, DELAY);
        usd = new MockStable();
        usd.mint(address(t), 1_000_000e6);
        vm.deal(address(t), 10 ether);
        vm.startPrank(safe);
        t.grantRole(t.WITHDRAWER_ROLE(), ops);
        t.grantRole(t.BUYBACK_ROLE(), keeper);
        vm.stopPrank();
    }

    function test_WithdrawalIsTimelocked() public {
        vm.prank(ops);
        uint256 id = t.requestWithdrawal(address(usd), payee, 500e6);
        uint64 eta = uint64(block.timestamp) + DELAY;
        vm.prank(ops);
        vm.expectRevert(abi.encodeWithSelector(Treasury.NotReady.selector, eta));
        t.executeWithdrawal(id);
        vm.warp(eta);
        vm.expectEmit();
        emit Treasury.WithdrawalExecuted(id);
        vm.prank(ops);
        t.executeWithdrawal(id);
        assertEq(usd.balanceOf(payee), 500e6);
        vm.prank(ops);
        vm.expectRevert(Treasury.AlreadyFinalized.selector);
        t.executeWithdrawal(id);
    }

    function test_NativeWithdrawalAndFailure() public {
        vm.prank(ops);
        uint256 id = t.requestWithdrawal(address(0), payee, 1 ether);
        RejectEther bad = new RejectEther();
        vm.prank(ops);
        uint256 id2 = t.requestWithdrawal(address(0), address(bad), 1 ether);
        vm.warp(block.timestamp + DELAY);
        vm.prank(ops);
        t.executeWithdrawal(id);
        assertEq(payee.balance, 1 ether);
        vm.prank(ops);
        vm.expectRevert(Treasury.NativeTransferFailed.selector);
        t.executeWithdrawal(id2);
    }

    function test_CancelBlocksExecution() public {
        vm.prank(ops);
        uint256 id = t.requestWithdrawal(address(usd), payee, 1);
        vm.prank(safe);
        t.cancelWithdrawal(id);
        vm.warp(block.timestamp + DELAY);
        vm.prank(ops);
        vm.expectRevert(Treasury.AlreadyFinalized.selector);
        t.executeWithdrawal(id);
        vm.prank(safe);
        vm.expectRevert(Treasury.AlreadyFinalized.selector);
        t.cancelWithdrawal(id);
        vm.prank(safe);
        vm.expectRevert(Treasury.UnknownWithdrawal.selector);
        t.cancelWithdrawal(99);
        vm.prank(ops);
        vm.expectRevert(Treasury.UnknownWithdrawal.selector);
        t.executeWithdrawal(99);
    }

    function test_RequestValidationAndRoles() public {
        vm.startPrank(ops);
        vm.expectRevert(Treasury.ZeroAddress.selector);
        t.requestWithdrawal(address(usd), address(0), 1);
        vm.expectRevert(Treasury.ZeroAmount.selector);
        t.requestWithdrawal(address(usd), payee, 0);
        vm.stopPrank();
        address eve = makeAddr("eve");
        bytes32 role = t.WITHDRAWER_ROLE();
        vm.prank(eve);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, eve, role));
        t.requestWithdrawal(address(usd), eve, 1);
        bytes32 cancel = t.CANCELLER_ROLE();
        vm.prank(ops);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, ops, cancel));
        t.cancelWithdrawal(0);
    }

    function test_DelayBounds() public {
        vm.expectRevert(Treasury.InvalidDelay.selector);
        new Treasury(safe, 1 hours);
        vm.expectRevert(Treasury.InvalidDelay.selector);
        new Treasury(safe, 31 days);
        vm.expectRevert(Treasury.ZeroAddress.selector);
        new Treasury(address(0), DELAY);
        vm.startPrank(safe);
        vm.expectRevert(Treasury.InvalidDelay.selector);
        t.setDelay(0);
        vm.expectRevert(Treasury.InvalidDelay.selector);
        t.setDelay(60 days);
        vm.expectEmit();
        emit Treasury.DelayChanged(DELAY, 3 days);
        t.setDelay(3 days);
        vm.stopPrank();
        assertEq(uint256(t.delay()), 3 days);
    }

    function test_BuybackFundingIsCappedPerRollingDay() public {
        vm.prank(keeper);
        vm.expectRevert(Treasury.BuybackNotConfigured.selector);
        t.fundBuyback(1);
        vm.startPrank(safe);
        vm.expectRevert(Treasury.ZeroAddress.selector);
        t.configureBuyback(address(0), usd, 1);
        t.configureBuyback(burner, usd, 100e6);
        vm.stopPrank();
        vm.startPrank(keeper);
        vm.expectRevert(Treasury.ZeroAmount.selector);
        t.fundBuyback(0);
        t.fundBuyback(60e6);
        vm.expectRevert(abi.encodeWithSelector(Treasury.BuybackCapExceeded.selector, 40e6));
        t.fundBuyback(41e6);
        t.fundBuyback(40e6);
        vm.warp(block.timestamp + 1 days);
        t.fundBuyback(100e6);
        vm.stopPrank();
        assertEq(usd.balanceOf(burner), 200e6);
        // lowering the cap below what was spent never underflows
        vm.prank(safe);
        t.configureBuyback(burner, usd, 10e6);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Treasury.BuybackCapExceeded.selector, 0));
        t.fundBuyback(1);
    }

    function test_BurnFundingIsCappedAndOnlyPaysTheBurner() public {
        MockStable tkn = new MockStable();
        tkn.mint(address(t), 1000e6);
        vm.prank(keeper);
        vm.expectRevert(Treasury.BurnNotConfigured.selector);
        t.fundBurn(1);
        vm.startPrank(safe);
        vm.expectRevert(Treasury.ZeroAddress.selector);
        t.configureBurn(IERC20(address(0)), 1);
        vm.expectEmit();
        emit Treasury.BurnConfigured(address(tkn), 100e6);
        t.configureBurn(tkn, 100e6);
        vm.stopPrank();
        vm.prank(keeper);
        vm.expectRevert(Treasury.BurnNotConfigured.selector); // no burner configured yet
        t.fundBurn(1);
        vm.prank(safe);
        t.configureBuyback(burner, usd, 1);
        vm.startPrank(keeper);
        vm.expectRevert(Treasury.ZeroAmount.selector);
        t.fundBurn(0);
        vm.expectEmit();
        emit Treasury.BurnFunded(burner, 70e6);
        t.fundBurn(70e6);
        vm.expectRevert(abi.encodeWithSelector(Treasury.BurnCapExceeded.selector, 30e6));
        t.fundBurn(31e6);
        vm.warp(block.timestamp + 1 days);
        t.fundBurn(100e6);
        vm.stopPrank();
        assertEq(tkn.balanceOf(burner), 170e6);
        vm.prank(safe);
        t.configureBurn(tkn, 1e6); // lowered below what was spent: never underflows
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Treasury.BurnCapExceeded.selector, 0));
        t.fundBurn(1);
        address eve = makeAddr("eve");
        bytes32 role = t.BUYBACK_ROLE();
        vm.prank(eve);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, eve, role));
        t.fundBurn(1);
        vm.prank(safe);
        t.pause();
        vm.prank(keeper);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        t.fundBurn(1);
    }

    function test_PauseFreezesOutflows() public {
        vm.prank(ops);
        uint256 id = t.requestWithdrawal(address(usd), payee, 1);
        vm.prank(safe);
        t.pause();
        vm.warp(block.timestamp + DELAY);
        vm.prank(ops);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        t.executeWithdrawal(id);
        vm.prank(ops);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        t.requestWithdrawal(address(usd), payee, 1);
        vm.prank(keeper);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        t.fundBuyback(1);
        vm.prank(safe);
        t.unpause();
        vm.prank(ops);
        t.executeWithdrawal(id);
    }

    function test_ReceivesNative() public {
        vm.deal(address(this), 1 ether);
        vm.expectEmit();
        emit Treasury.NativeReceived(address(this), 1 ether);
        (bool ok,) = address(t).call{value: 1 ether}("");
        assertTrue(ok);
    }

    function testFuzz_NothingExecutesBeforeEta(uint64 delay, uint64 wait) public {
        delay = uint64(bound(delay, 1 days, 30 days));
        vm.prank(safe);
        t.setDelay(delay);
        vm.prank(ops);
        uint256 id = t.requestWithdrawal(address(usd), payee, 1);
        wait = uint64(bound(wait, 0, 60 days));
        vm.warp(block.timestamp + wait);
        vm.prank(ops);
        if (wait < delay) {
            vm.expectRevert();
            t.executeWithdrawal(id);
        } else {
            t.executeWithdrawal(id);
            assertEq(usd.balanceOf(payee), 1);
        }
    }
}
