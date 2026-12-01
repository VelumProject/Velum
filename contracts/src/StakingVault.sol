// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
// OZ 5.7 ReentrancyGuard is @custom:stateless (ERC-7201 slot, unset == not entered): proxy-safe without init.
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title StakingVault
/// @notice Stake the platform token with an optional lock tier; weight = amount x tier multiplier.
///         Rewards are computed from time-weighted average weight (TWAB) over an epoch, so staking for a moment
///         right before a snapshot earns ~nothing.
/// @dev UUPS proxy. UPGRADER_ROLE is held by a TimelockController so upgrades are publicly announced in advance.
///      Unstaking: requestUnstake (after the lock) removes the weight immediately and starts the cooldown;
///      withdraw is possible once the cooldown ends. Withdrawals work even while paused (funds are never trapped).
contract StakingVault is
    Initializable,
    UUPSUpgradeable,
    AccessControlUpgradeable,
    PausableUpgradeable,
    ReentrancyGuard
{
    using SafeERC20 for IERC20;

    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    uint8 public constant TIERS = 4;
    uint64 public constant MAX_COOLDOWN = 30 days;

    struct Position {
        address owner;
        uint128 amount;
        uint8 tier;
        uint64 start;
        uint64 unlockAt;
        uint64 cooldownEnd; // 0 = active
        bool withdrawn;
    }

    /// @dev cumulative = integral of `balance` over time up to `ts` (weight-seconds).
    struct Checkpoint {
        uint64 ts;
        uint192 balance;
        uint256 cumulative;
    }

    IERC20 public token;
    uint64 public cooldown;
    uint256 public nextPositionId;
    mapping(uint256 id => Position) public positions;
    mapping(address user => Checkpoint[]) internal _userCheckpoints;
    Checkpoint[] internal _totalCheckpoints;
    uint256 public totalStaked;

    uint256[43] private __gap;

    event Staked(
        uint256 indexed positionId, address indexed owner, uint256 amount, uint8 tier, uint64 unlockAt, uint256 weight
    );
    event UnstakeRequested(uint256 indexed positionId, address indexed owner, uint64 cooldownEnd, uint256 weight);
    event Withdrawn(uint256 indexed positionId, address indexed owner, uint256 amount);
    event CooldownChanged(uint64 oldCooldown, uint64 newCooldown);

    error ZeroAmount();
    error AmountTooLarge();
    error ZeroAddress();
    error InvalidTier();
    error InvalidCooldown();
    error NotOwner();
    error StillLocked(uint64 unlockAt);
    error NotActive();
    error CooldownNotOver(uint64 cooldownEnd);
    error AlreadyWithdrawn();
    error FutureTimestamp();
    error EmptyRange();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(IERC20 token_, address admin, address upgrader, uint64 cooldown_) external initializer {
        if (address(token_) == address(0) || admin == address(0) || upgrader == address(0)) revert ZeroAddress();
        if (cooldown_ > MAX_COOLDOWN) revert InvalidCooldown();
        __AccessControl_init();
        __Pausable_init();
        token = token_;
        cooldown = cooldown_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
        _grantRole(UPGRADER_ROLE, upgrader);
    }

    // ------------------------------------------------------------------ tiers

    // Tier tables packed into one constant each (tier i in slot i): 4 tiers, no per-tier branches.
    // lock durations in seconds, 32 bits per slot: 0, 30 days, 90 days, 180 days
    uint256 private constant LOCK_TABLE =
        (uint256(180 days) << 96) | (uint256(90 days) << 64) | (uint256(30 days) << 32);
    // multipliers in bps, 16 bits per slot: 10_000, 12_500, 15_000, 20_000
    uint256 private constant MULT_TABLE = (20_000 << 48) | (15_000 << 32) | (12_500 << 16) | 10_000;
    uint8 private constant MAX_TIER = 3;

    function lockDuration(uint8 tier) public pure returns (uint64) {
        if (tier > MAX_TIER) revert InvalidTier();
        return uint64((LOCK_TABLE >> (uint256(tier) * 32)) & 0xFFFFFFFF);
    }

    function multiplierBps(uint8 tier) public pure returns (uint256) {
        if (tier > MAX_TIER) revert InvalidTier();
        return (MULT_TABLE >> (uint256(tier) * 16)) & 0xFFFF;
    }

    function weightOf(uint256 amount, uint8 tier) public pure returns (uint256) {
        return amount * multiplierBps(tier) / 10_000;
    }

    // ------------------------------------------------------------------ staking

    function stake(uint256 amount, uint8 tier) external nonReentrant whenNotPaused returns (uint256 id) {
        if (amount == 0) revert ZeroAmount();
        if (amount > type(uint128).max) revert AmountTooLarge();
        uint64 lock = lockDuration(tier); // reverts on invalid tier
        token.safeTransferFrom(msg.sender, address(this), amount);
        id = nextPositionId++;
        uint64 nowTs = uint64(block.timestamp);
        positions[id] = Position({
            owner: msg.sender,
            amount: uint128(amount),
            tier: tier,
            start: nowTs,
            unlockAt: nowTs + lock,
            cooldownEnd: 0,
            withdrawn: false
        });
        totalStaked += amount;
        uint256 w = weightOf(amount, tier);
        _push(_userCheckpoints[msg.sender], int256(w));
        _push(_totalCheckpoints, int256(w));
        emit Staked(id, msg.sender, amount, tier, nowTs + lock, w);
    }

    function requestUnstake(uint256 id) external nonReentrant {
        Position storage p = positions[id];
        if (p.owner != msg.sender) revert NotOwner();
        if (p.cooldownEnd != 0 || p.withdrawn) revert NotActive();
        if (block.timestamp < p.unlockAt) revert StillLocked(p.unlockAt);
        uint64 end = uint64(block.timestamp) + cooldown;
        p.cooldownEnd = end;
        uint256 w = weightOf(p.amount, p.tier);
        _push(_userCheckpoints[msg.sender], -int256(w));
        _push(_totalCheckpoints, -int256(w));
        emit UnstakeRequested(id, msg.sender, end, w);
    }

    function withdraw(uint256 id) external nonReentrant {
        Position storage p = positions[id];
        if (p.owner != msg.sender) revert NotOwner();
        if (p.withdrawn) revert AlreadyWithdrawn();
        if (p.cooldownEnd == 0) revert NotActive();
        if (block.timestamp < p.cooldownEnd) revert CooldownNotOver(p.cooldownEnd);
        p.withdrawn = true;
        totalStaked -= p.amount;
        token.safeTransfer(msg.sender, p.amount);
        emit Withdrawn(id, msg.sender, p.amount);
    }

    // ------------------------------------------------------------------ TWAB views

    function weightNow(address user) external view returns (uint256) {
        Checkpoint[] storage c = _userCheckpoints[user];
        return c.length == 0 ? 0 : c[c.length - 1].balance;
    }

    function totalWeightNow() external view returns (uint256) {
        return _totalCheckpoints.length == 0 ? 0 : _totalCheckpoints[_totalCheckpoints.length - 1].balance;
    }

    function cumulativeAt(address user, uint64 ts) public view returns (uint256) {
        return _cumulativeAt(_userCheckpoints[user], ts);
    }

    function totalCumulativeAt(uint64 ts) public view returns (uint256) {
        return _cumulativeAt(_totalCheckpoints, ts);
    }

    /// @notice Time-weighted average weight of `user` over [from, to).
    function twab(address user, uint64 from, uint64 to) external view returns (uint256) {
        if (to <= from) revert EmptyRange();
        return (cumulativeAt(user, to) - cumulativeAt(user, from)) / (to - from);
    }

    function totalTwab(uint64 from, uint64 to) external view returns (uint256) {
        if (to <= from) revert EmptyRange();
        return (totalCumulativeAt(to) - totalCumulativeAt(from)) / (to - from);
    }

    function checkpointCount(address user) external view returns (uint256) {
        return _userCheckpoints[user].length;
    }

    // ------------------------------------------------------------------ admin

    function setCooldown(uint64 newCooldown) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newCooldown > MAX_COOLDOWN) revert InvalidCooldown();
        uint64 old = cooldown;
        cooldown = newCooldown;
        emit CooldownChanged(old, newCooldown);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function _authorizeUpgrade(address) internal override onlyRole(UPGRADER_ROLE) {}

    // ------------------------------------------------------------------ internals

    function _push(Checkpoint[] storage c, int256 delta) internal {
        uint64 nowTs = uint64(block.timestamp);
        uint256 len = c.length;
        if (len == 0) {
            c.push(Checkpoint({ts: nowTs, balance: uint192(uint256(delta)), cumulative: 0}));
            return;
        }
        Checkpoint storage last = c[len - 1];
        uint256 newBalance = uint256(int256(uint256(last.balance)) + delta);
        // checkpoints are only ever written at block.timestamp, so last.ts can't be in the future: >= means "same second"
        if (last.ts >= nowTs) {
            last.balance = uint192(newBalance); // same second: cumulative unchanged
        } else {
            uint256 cum = last.cumulative + uint256(last.balance) * (nowTs - last.ts);
            c.push(Checkpoint({ts: nowTs, balance: uint192(newBalance), cumulative: cum}));
        }
    }

    function _cumulativeAt(Checkpoint[] storage c, uint64 ts) internal view returns (uint256) {
        if (ts > block.timestamp) revert FutureTimestamp();
        uint256 len = c.length;
        if (len == 0 || c[0].ts > ts) return 0;
        // binary search: last checkpoint with c.ts <= ts
        uint256 lo = 0;
        uint256 hi = len - 1;
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) / 2;
            if (c[mid].ts <= ts) lo = mid;
            else hi = mid - 1;
        }
        Checkpoint storage cp = c[lo];
        return cp.cumulative + uint256(cp.balance) * (ts - cp.ts);
    }
}
