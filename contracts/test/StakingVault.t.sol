// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./utils/TestBase.sol";
import {PlatformToken} from "../src/PlatformToken.sol";
import {StakingVault} from "../src/StakingVault.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

contract StakingVaultV2 is StakingVault {
    function version() external pure returns (uint256) {
        return 2;
    }
}

abstract contract StakingSetup is TestBase {
    PlatformToken internal token;
    StakingVault internal vault;
    address internal admin;
    address internal timelock;
    address internal alice;
    address internal bob;
    uint64 internal constant COOLDOWN = 7 days;

    function _deploy() internal {
        admin = makeAddr("safe");
        timelock = makeAddr("timelock");
        alice = makeAddr("alice");
        bob = makeAddr("bob");
        token = new PlatformToken("Gateway Token", "TKN", 1_000_000_000e18, address(this));
        StakingVault impl = new StakingVault();
        vault = StakingVault(
            address(
                new ERC1967Proxy(
                    address(impl),
                    abi.encodeCall(StakingVault.initialize, (IERC20(address(token)), admin, timelock, COOLDOWN))
                )
            )
        );
        token.transfer(alice, 1_000_000e18);
        token.transfer(bob, 1_000_000e18);
        vm.prank(alice);
        token.approve(address(vault), type(uint256).max);
        vm.prank(bob);
        token.approve(address(vault), type(uint256).max);
    }
}

contract StakingVaultTest is StakingSetup {
    function setUp() public {
        vm.warp(1_700_000_000);
        _deploy();
    }

    function test_TiersLocksAndMultipliers() public {
        uint256[4] memory mult = [uint256(10_000), 12_500, 15_000, 20_000];
        uint64[4] memory lock = [uint64(0), 30 days, 90 days, 180 days];
        for (uint8 i; i < 4; ++i) {
            assertEq(vault.multiplierBps(i), mult[i]);
            assertEq(uint256(vault.lockDuration(i)), uint256(lock[i]));
            assertEq(vault.weightOf(100e18, i), 100e18 * mult[i] / 10_000);
        }
        vm.expectRevert(StakingVault.InvalidTier.selector);
        vault.multiplierBps(4);
        vm.expectRevert(StakingVault.InvalidTier.selector);
        vault.lockDuration(4);
    }

    function test_StakeLockCooldownWithdraw() public {
        vm.prank(alice);
        uint256 id = vault.stake(100e18, 2);
        assertEq(vault.weightNow(alice), 150e18);
        assertEq(vault.totalWeightNow(), 150e18);
        assertEq(vault.totalStaked(), 100e18);
        (,,,, uint64 unlockAt,,) = vault.positions(id);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StakingVault.StillLocked.selector, unlockAt));
        vault.requestUnstake(id);
        vm.prank(alice);
        vm.expectRevert(StakingVault.NotActive.selector);
        vault.withdraw(id);

        vm.warp(unlockAt);
        vm.prank(bob);
        vm.expectRevert(StakingVault.NotOwner.selector);
        vault.requestUnstake(id);
        vm.prank(alice);
        vault.requestUnstake(id);
        assertEq(vault.weightNow(alice), 0);
        vm.prank(alice);
        vm.expectRevert(StakingVault.NotActive.selector);
        vault.requestUnstake(id);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StakingVault.CooldownNotOver.selector, unlockAt + COOLDOWN));
        vault.withdraw(id);
        vm.warp(unlockAt + COOLDOWN);
        vm.prank(bob);
        vm.expectRevert(StakingVault.NotOwner.selector);
        vault.withdraw(id);
        uint256 before = token.balanceOf(alice);
        vm.prank(alice);
        vault.withdraw(id);
        assertEq(token.balanceOf(alice) - before, 100e18);
        assertEq(vault.totalStaked(), 0);
        vm.prank(alice);
        vm.expectRevert(StakingVault.AlreadyWithdrawn.selector);
        vault.withdraw(id);
    }

    function test_StakeValidation() public {
        vm.startPrank(alice);
        vm.expectRevert(StakingVault.ZeroAmount.selector);
        vault.stake(0, 0);
        vm.expectRevert(StakingVault.InvalidTier.selector);
        vault.stake(1, 9);
        vm.expectRevert(StakingVault.AmountTooLarge.selector);
        vault.stake(uint256(type(uint128).max) + 1, 0);
        vm.stopPrank();
    }

    function test_TwabIsTimeWeighted() public {
        uint64 t0 = uint64(block.timestamp);
        vm.prank(alice);
        vault.stake(100e18, 0);
        vm.warp(t0 + 1800);
        vm.prank(bob);
        vault.stake(100e18, 3); // weight 200 for the second half hour
        vm.warp(t0 + 3600);
        assertEq(vault.twab(alice, t0, t0 + 3600), 100e18);
        assertEq(vault.twab(bob, t0, t0 + 3600), 100e18); // 200 x half the hour
        assertEq(vault.totalTwab(t0, t0 + 3600), 200e18);
        assertEq(vault.cumulativeAt(alice, t0 - 1), 0);
        assertEq(vault.checkpointCount(alice), 1);
    }

    function test_FlashStakeEarnsAlmostNothing() public {
        uint64 t0 = uint64(block.timestamp);
        vm.prank(alice);
        vault.stake(1000e18, 0);
        vm.warp(t0 + 3599);
        vm.prank(bob);
        uint256 id = vault.stake(1_000_000e18, 0); // whale arrives one second before the epoch ends
        vm.prank(bob);
        vault.requestUnstake(id);
        vm.warp(t0 + 3600);
        assertEq(vault.twab(bob, t0, t0 + 3600), 0);
        assertEq(vault.twab(alice, t0, t0 + 3600), 1000e18); // staked the whole hour
        assertEq(vault.totalTwab(t0, t0 + 3600), 1000e18); // the whale added nothing to the pool weight
    }

    function test_SameSecondUpdatesOverwrite() public {
        vm.startPrank(alice);
        vault.stake(1e18, 0);
        vault.stake(2e18, 0);
        vm.stopPrank();
        assertEq(vault.checkpointCount(alice), 1);
        assertEq(vault.weightNow(alice), 3e18);
    }

    function test_ViewGuards() public {
        assertEq(vault.totalWeightNow(), 0); // empty vault
        assertEq(vault.totalCumulativeAt(uint64(block.timestamp)), 0);
        vm.expectRevert(StakingVault.FutureTimestamp.selector);
        vault.cumulativeAt(alice, uint64(block.timestamp + 1));
        vm.expectRevert(StakingVault.EmptyRange.selector);
        vault.twab(alice, 10, 10);
        vm.expectRevert(StakingVault.EmptyRange.selector);
        vault.totalTwab(10, 5);
        assertEq(vault.weightNow(makeAddr("nobody")), 0);
    }

    function testFuzz_TwabMatchesManualIntegral(uint32[5] memory gaps, uint96[5] memory amounts) public {
        uint64 start = uint64(block.timestamp);
        uint256 manual;
        uint256 bal;
        uint64 last = start;
        for (uint256 i; i < 5; ++i) {
            uint64 gap = uint64(bound(gaps[i], 1, 30 days));
            uint256 amt = bound(amounts[i], 1, 10_000e18);
            vm.warp(last + gap);
            manual += bal * gap;
            last += gap;
            vm.prank(alice);
            vault.stake(amt, 0);
            bal += amt;
        }
        vm.warp(last + 1000);
        manual += bal * 1000;
        assertEq(vault.cumulativeAt(alice, last + 1000), manual);
        assertEq(vault.totalCumulativeAt(last + 1000), manual);
        // a point strictly inside the history
        assertEq(vault.twab(alice, start, last + 1000), manual / (last + 1000 - start));
    }

    function test_PauseBlocksStakingButNeverTrapsFunds() public {
        vm.prank(alice);
        uint256 id = vault.stake(10e18, 0);
        vm.prank(admin);
        vault.pause();
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vault.stake(1e18, 0);
        vm.prank(alice);
        vault.requestUnstake(id);
        vm.warp(block.timestamp + COOLDOWN);
        vm.prank(alice);
        vault.withdraw(id);
        vm.prank(admin);
        vault.unpause();
    }

    function test_CooldownAdmin() public {
        vm.startPrank(admin);
        vm.expectRevert(StakingVault.InvalidCooldown.selector);
        vault.setCooldown(31 days);
        vm.expectEmit();
        emit StakingVault.CooldownChanged(COOLDOWN, 1 days);
        vault.setCooldown(1 days);
        vm.stopPrank();
        assertEq(uint256(vault.cooldown()), 1 days);
    }

    function test_InitializationIsLocked() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        vault.initialize(IERC20(address(token)), admin, timelock, 0);
        StakingVault impl = new StakingVault();
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        impl.initialize(IERC20(address(token)), admin, timelock, 0);
        StakingVault impl2 = new StakingVault();
        vm.expectRevert(StakingVault.ZeroAddress.selector);
        new ERC1967Proxy(
            address(impl2), abi.encodeCall(StakingVault.initialize, (IERC20(address(0)), admin, timelock, 0))
        );
        vm.expectRevert(StakingVault.InvalidCooldown.selector);
        new ERC1967Proxy(
            address(impl2), abi.encodeCall(StakingVault.initialize, (IERC20(address(token)), admin, timelock, 60 days))
        );
    }

    function test_OnlyTimelockCanUpgrade() public {
        vm.prank(alice);
        vault.stake(5e18, 1);
        StakingVaultV2 v2 = new StakingVaultV2();
        bytes32 role = vault.UPGRADER_ROLE();
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, admin, role));
        vault.upgradeToAndCall(address(v2), "");
        vm.prank(timelock);
        vault.upgradeToAndCall(address(v2), "");
        assertEq(StakingVaultV2(address(vault)).version(), 2);
        assertEq(vault.weightNow(alice), 6.25e18); // state preserved across the upgrade
    }
}

/// @dev Random actors stake / unstake / withdraw / wait. Ghost variables track what must hold.
contract StakingHandler is TestBase {
    StakingVault internal vault;
    PlatformToken internal token;
    address[3] internal actors;
    uint256[] internal ids;
    uint256 public ghostActiveWeight;

    constructor(StakingVault v, PlatformToken t, address[3] memory a) {
        vault = v;
        token = t;
        actors = a;
    }

    function stake(uint256 actor, uint256 amount, uint8 tier) external {
        address a = actors[actor % 3];
        amount = bound(amount, 1, 1000e18);
        tier = uint8(bound(tier, 0, 3));
        vm.prank(a);
        ids.push(vault.stake(amount, tier));
        ghostActiveWeight += vault.weightOf(amount, tier);
    }

    function requestUnstake(uint256 idx) external {
        if (ids.length == 0) return;
        uint256 id = ids[idx % ids.length];
        (address owner, uint128 amount, uint8 tier,, uint64 unlockAt, uint64 cooldownEnd, bool withdrawn) =
            vault.positions(id);
        if (cooldownEnd != 0 || withdrawn || block.timestamp < unlockAt) return;
        vm.prank(owner);
        vault.requestUnstake(id);
        ghostActiveWeight -= vault.weightOf(amount, tier);
    }

    function withdraw(uint256 idx) external {
        if (ids.length == 0) return;
        uint256 id = ids[idx % ids.length];
        (address owner,,,,, uint64 cooldownEnd, bool withdrawn) = vault.positions(id);
        if (cooldownEnd == 0 || withdrawn || block.timestamp < cooldownEnd) return;
        vm.prank(owner);
        vault.withdraw(id);
    }

    function wait(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 60 days));
    }
}

contract StakingVaultInvariantTest is StakingSetup {
    StakingHandler internal handler;
    address internal carol;

    function setUp() public {
        vm.warp(1_700_000_000);
        _deploy();
        carol = makeAddr("carol");
        token.transfer(carol, 1_000_000e18);
        vm.prank(carol);
        token.approve(address(vault), type(uint256).max);
        handler = new StakingHandler(vault, token, [alice, bob, carol]);
        targetContract(address(handler));
    }

    /// Tokens held by the vault always equal what positions still owe.
    function invariant_VaultIsSolvent() public view {
        assertEq(token.balanceOf(address(vault)), vault.totalStaked());
    }

    /// Current total weight equals the sum of active positions' weights.
    function invariant_TotalWeightMatchesActivePositions() public view {
        assertEq(vault.totalWeightNow(), handler.ghostActiveWeight());
    }

    /// Per-user weights add up to the total.
    function invariant_UserWeightsSumToTotal() public view {
        uint256 s = vault.weightNow(alice) + vault.weightNow(bob) + vault.weightNow(carol);
        assertEq(s, vault.totalWeightNow());
    }
}
