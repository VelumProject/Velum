// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./utils/TestBase.sol";
import {MockStable, RejectEther} from "./mocks/Mocks.sol";
import {DepositForwarder, DepositForwarderFactory} from "../src/DepositForwarder.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @dev Sends native coin with the 2300-gas stipend, like many exchange withdrawals.
contract StipendSender {
    function send(address payable to) external payable {
        to.transfer(msg.value);
    }
}

contract DepositForwarderTest is TestBase {
    DepositForwarderFactory internal factory;
    MockStable internal usd;
    MockStable internal usd2;
    address internal admin;
    address internal sweeper;
    address payable internal treasury;

    function setUp() public {
        admin = makeAddr("safe");
        sweeper = makeAddr("sweeper");
        treasury = payable(makeAddr("treasury"));
        factory = new DepositForwarderFactory(admin, treasury, sweeper);
        usd = new MockStable();
        usd2 = new MockStable();
    }

    function _tokens(IERC20 a) internal pure returns (IERC20[] memory l) {
        l = new IERC20[](1);
        l[0] = a;
    }

    function test_AddressIsKnownBeforeDeploymentAndMatches() public {
        bytes32 salt = keccak256("account-1");
        address predicted = factory.computeAddress(salt);
        assertEq(predicted.code.length, 0);
        assertFalse(factory.isDeployed(salt));
        vm.expectEmit();
        emit DepositForwarderFactory.ForwarderDeployed(salt, predicted);
        vm.prank(sweeper);
        address deployed = factory.deploy(salt);
        assertEq(deployed, predicted);
        assertTrue(factory.isDeployed(salt));
        assertEq(DepositForwarder(payable(deployed)).treasury(), treasury);
        assertEq(DepositForwarder(payable(deployed)).factory(), address(factory));
        // deploying again is a no-op
        vm.prank(sweeper);
        assertEq(factory.deploy(salt), predicted);
    }

    function test_CounterfactualDepositsAreSweptToTreasury() public {
        bytes32 salt = keccak256("account-2");
        address f = factory.computeAddress(salt);
        usd.mint(f, 250e6);
        vm.deal(f, 1 ether);
        vm.expectEmit();
        emit DepositForwarderFactory.Swept(salt, f, address(usd), 250e6);
        vm.prank(sweeper);
        uint256[] memory amounts = factory.sweep(salt, _tokens(usd));
        assertEq(amounts[0], 250e6);
        assertEq(usd.balanceOf(treasury), 250e6);
        assertEq(usd.balanceOf(f), 0);
        vm.prank(sweeper);
        assertEq(factory.sweepNative(salt), 1 ether);
        assertEq(treasury.balance, 1 ether);
        // nothing left: zero sweeps emit nothing and return 0
        vm.prank(sweeper);
        assertEq(factory.sweepNative(salt), 0);
        vm.prank(sweeper);
        assertEq(factory.sweep(salt, _tokens(usd))[0], 0);
    }

    function test_SweepManyBatches() public {
        bytes32[] memory salts = new bytes32[](3);
        for (uint256 i; i < 3; ++i) {
            salts[i] = keccak256(abi.encode(i));
            usd.mint(factory.computeAddress(salts[i]), (i + 1) * 1e6);
        }
        vm.prank(sweeper);
        assertEq(factory.sweepMany(salts, usd), 6e6);
        assertEq(usd.balanceOf(treasury), 6e6);
        vm.prank(sweeper);
        assertEq(factory.sweepMany(salts, usd), 0);
    }

    function test_SweepMultipleTokens() public {
        bytes32 salt = keccak256("multi");
        address f = factory.computeAddress(salt);
        usd.mint(f, 1e6);
        usd2.mint(f, 2e6);
        IERC20[] memory l = new IERC20[](2);
        l[0] = usd;
        l[1] = usd2;
        vm.prank(sweeper);
        uint256[] memory a = factory.sweep(salt, l);
        assertEq(a[0], 1e6);
        assertEq(a[1], 2e6);
    }

    function test_OnlySweeperCanDeployOrSweep() public {
        address eve = makeAddr("eve");
        bytes32 role = factory.SWEEPER_ROLE();
        vm.startPrank(eve);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, eve, role));
        factory.deploy(bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, eve, role));
        factory.sweep(bytes32(0), _tokens(usd));
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, eve, role));
        factory.sweepNative(bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, eve, role));
        factory.sweepMany(new bytes32[](0), usd);
        vm.stopPrank();
    }

    function test_ForwarderOnlyObeysItsFactory() public {
        bytes32 salt = keccak256("x");
        vm.prank(sweeper);
        DepositForwarder f = DepositForwarder(payable(factory.deploy(salt)));
        vm.expectRevert(DepositForwarder.OnlyFactory.selector);
        f.sweep(usd);
        vm.expectRevert(DepositForwarder.OnlyFactory.selector);
        f.sweepNative();
    }

    function test_PauseStopsSweepsAndOnlyAdminUnpauses() public {
        vm.prank(admin);
        factory.pause();
        vm.prank(sweeper);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        factory.sweep(bytes32(0), _tokens(usd));
        vm.prank(sweeper);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        factory.deploy(bytes32(0));
        vm.prank(sweeper);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        factory.sweepNative(bytes32(0));
        vm.prank(sweeper);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        factory.sweepMany(new bytes32[](0), usd);
        vm.prank(sweeper);
        vm.expectRevert();
        factory.unpause();
        vm.prank(admin);
        factory.unpause();
        vm.prank(sweeper);
        factory.deploy(bytes32(0));
    }

    function test_NativeSweepToRejectingTreasuryReverts() public {
        RejectEther bad = new RejectEther();
        DepositForwarderFactory f2 = new DepositForwarderFactory(admin, payable(address(bad)), sweeper);
        bytes32 salt = keccak256("n");
        vm.deal(f2.computeAddress(salt), 1);
        vm.prank(sweeper);
        vm.expectRevert(DepositForwarder.NativeTransferFailed.selector);
        f2.sweepNative(salt);
    }

    function test_ConstructorRejectsZeroAddresses() public {
        vm.expectRevert(DepositForwarderFactory.ZeroAddress.selector);
        new DepositForwarderFactory(address(0), treasury, sweeper);
        vm.expectRevert(DepositForwarderFactory.ZeroAddress.selector);
        new DepositForwarderFactory(admin, payable(address(0)), sweeper);
        vm.expectRevert(DepositForwarderFactory.ZeroAddress.selector);
        new DepositForwarderFactory(admin, treasury, address(0));
        vm.expectRevert(DepositForwarder.ZeroTreasury.selector);
        new DepositForwarder(payable(address(0)));
    }

    function test_StipendTransfersStillWorkAfterDeployment() public {
        bytes32 salt = keccak256("stipend");
        vm.prank(sweeper);
        address f = factory.deploy(salt);
        StipendSender s = new StipendSender();
        s.send{value: 1 ether}(payable(f));
        assertEq(f.balance, 1 ether);
    }

    function testFuzz_SweepMovesExactBalance(bytes32 salt, uint96 amount, uint96 extra) public {
        address f = factory.computeAddress(salt);
        usd.mint(f, amount);
        vm.prank(sweeper);
        factory.sweep(salt, _tokens(usd));
        usd.mint(f, extra);
        vm.prank(sweeper);
        factory.sweep(salt, _tokens(usd));
        assertEq(usd.balanceOf(treasury), uint256(amount) + extra);
        assertEq(usd.balanceOf(f), 0);
    }
}
