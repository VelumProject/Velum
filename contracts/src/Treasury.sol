// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title Treasury
/// @notice Holds swept deposits. Owned by a Safe (DEFAULT_ADMIN_ROLE). Every withdrawal is timelocked
///         (request -> wait `delay` -> execute) and cancellable; the only fast path is funding the buyback
///         burner, which is limited by a rolling 24h cap and can only pay the configured burner.
contract Treasury is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant WITHDRAWER_ROLE = keccak256("WITHDRAWER_ROLE");
    bytes32 public constant CANCELLER_ROLE = keccak256("CANCELLER_ROLE");
    bytes32 public constant BUYBACK_ROLE = keccak256("BUYBACK_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    uint64 public constant MIN_DELAY = 1 days;
    uint64 public constant MAX_DELAY = 30 days;
    uint64 public constant BUYBACK_WINDOW = 1 days;

    struct Withdrawal {
        address token; // address(0) = native
        address to;
        uint256 amount;
        uint64 eta;
        bool executed;
        bool canceled;
    }

    uint64 public delay;
    uint256 public nextWithdrawalId;
    mapping(uint256 id => Withdrawal) public withdrawals;

    address public buybackBurner;
    IERC20 public buybackToken;
    uint256 public buybackDailyCap;
    uint256 public buybackSpentInWindow;
    uint64 public buybackWindowStart;

    /// @dev Platform tokens received as payment ("pay with token") may be sent to the burner, which can only burn
    ///      them. Same rolling-24h cap shape as buyback funding.
    IERC20 public burnToken;
    uint256 public burnDailyCap;
    uint256 public burnSpentInWindow;
    uint64 public burnWindowStart;

    event WithdrawalRequested(
        uint256 indexed id, address indexed token, address indexed to, uint256 amount, uint64 eta
    );
    event WithdrawalExecuted(uint256 indexed id);
    event WithdrawalCanceled(uint256 indexed id);
    event DelayChanged(uint64 oldDelay, uint64 newDelay);
    event BuybackConfigured(address burner, address token, uint256 dailyCap);
    event BuybackFunded(address indexed burner, uint256 amount);
    event NativeReceived(address indexed from, uint256 amount);
    event BurnConfigured(address token, uint256 dailyCap);
    event BurnFunded(address indexed burner, uint256 amount);

    error InvalidDelay();
    error ZeroAddress();
    error ZeroAmount();
    error UnknownWithdrawal();
    error NotReady(uint64 eta);
    error AlreadyFinalized();
    error NativeTransferFailed();
    error BuybackNotConfigured();
    error BuybackCapExceeded(uint256 remaining);
    error BurnNotConfigured();
    error BurnCapExceeded(uint256 remaining);

    constructor(address safe, uint64 delay_) {
        if (safe == address(0)) revert ZeroAddress();
        if (delay_ < MIN_DELAY || delay_ > MAX_DELAY) revert InvalidDelay();
        delay = delay_;
        _grantRole(DEFAULT_ADMIN_ROLE, safe);
        _grantRole(CANCELLER_ROLE, safe);
        _grantRole(PAUSER_ROLE, safe);
    }

    receive() external payable {
        emit NativeReceived(msg.sender, msg.value);
    }

    // ------------------------------------------------------------------ timelocked withdrawals

    function requestWithdrawal(address token, address to, uint256 amount)
        external
        onlyRole(WITHDRAWER_ROLE)
        whenNotPaused
        returns (uint256 id)
    {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        id = nextWithdrawalId++;
        uint64 eta = uint64(block.timestamp) + delay;
        withdrawals[id] = Withdrawal({token: token, to: to, amount: amount, eta: eta, executed: false, canceled: false});
        emit WithdrawalRequested(id, token, to, amount, eta);
    }

    function executeWithdrawal(uint256 id) external nonReentrant onlyRole(WITHDRAWER_ROLE) whenNotPaused {
        Withdrawal storage w = withdrawals[id];
        if (w.to == address(0)) revert UnknownWithdrawal();
        if (w.executed || w.canceled) revert AlreadyFinalized();
        if (block.timestamp < w.eta) revert NotReady(w.eta);
        w.executed = true;
        if (w.token == address(0)) {
            (bool ok,) = w.to.call{value: w.amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20(w.token).safeTransfer(w.to, w.amount);
        }
        emit WithdrawalExecuted(id);
    }

    function cancelWithdrawal(uint256 id) external onlyRole(CANCELLER_ROLE) {
        Withdrawal storage w = withdrawals[id];
        if (w.to == address(0)) revert UnknownWithdrawal();
        if (w.executed || w.canceled) revert AlreadyFinalized();
        w.canceled = true;
        emit WithdrawalCanceled(id);
    }

    function setDelay(uint64 newDelay) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newDelay < MIN_DELAY || newDelay > MAX_DELAY) revert InvalidDelay();
        uint64 old = delay;
        delay = newDelay;
        emit DelayChanged(old, newDelay);
    }

    // ------------------------------------------------------------------ buyback funding (capped fast path)

    function configureBuyback(address burner, IERC20 token, uint256 dailyCap) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (burner == address(0) || address(token) == address(0)) revert ZeroAddress();
        buybackBurner = burner;
        buybackToken = token;
        buybackDailyCap = dailyCap;
        emit BuybackConfigured(burner, address(token), dailyCap);
    }

    function fundBuyback(uint256 amount) external nonReentrant onlyRole(BUYBACK_ROLE) whenNotPaused {
        if (buybackBurner == address(0)) revert BuybackNotConfigured();
        if (amount == 0) revert ZeroAmount();
        if (block.timestamp >= buybackWindowStart + BUYBACK_WINDOW) {
            buybackWindowStart = uint64(block.timestamp);
            buybackSpentInWindow = 0;
        }
        // The cap may have been lowered below what was already spent in this window.
        uint256 remaining = buybackDailyCap > buybackSpentInWindow ? buybackDailyCap - buybackSpentInWindow : 0;
        if (amount > remaining) revert BuybackCapExceeded(remaining);
        buybackSpentInWindow += amount;
        buybackToken.safeTransfer(buybackBurner, amount);
        emit BuybackFunded(buybackBurner, amount);
    }

    // ------------------------------------------------------------------ token-payment burn (capped fast path)

    function configureBurn(IERC20 token, uint256 dailyCap) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (address(token) == address(0)) revert ZeroAddress();
        burnToken = token;
        burnDailyCap = dailyCap;
        emit BurnConfigured(address(token), dailyCap);
    }

    /// @notice Send `amount` of the configured platform token to the buyback burner (which can only burn it).
    function fundBurn(uint256 amount) external nonReentrant onlyRole(BUYBACK_ROLE) whenNotPaused {
        if (buybackBurner == address(0) || address(burnToken) == address(0)) revert BurnNotConfigured();
        if (amount == 0) revert ZeroAmount();
        if (block.timestamp >= burnWindowStart + BUYBACK_WINDOW) {
            burnWindowStart = uint64(block.timestamp);
            burnSpentInWindow = 0;
        }
        uint256 remaining = burnDailyCap > burnSpentInWindow ? burnDailyCap - burnSpentInWindow : 0;
        if (amount > remaining) revert BurnCapExceeded(remaining);
        burnSpentInWindow += amount;
        burnToken.safeTransfer(buybackBurner, amount);
        emit BurnFunded(buybackBurner, amount);
    }

    // ------------------------------------------------------------------ admin

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }
}
