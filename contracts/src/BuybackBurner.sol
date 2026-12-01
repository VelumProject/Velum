// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Uniswap-V2-style router (most DEXes on EVM L2s expose this shape or an adapter for it).
interface IDexRouter {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

/// @notice Manipulation-resistant price source (e.g. a Uniswap V3 TWAP adapter or Chainlink-derived quote).
interface ITwapOracle {
    function consult(address tokenIn, uint256 amountIn, address tokenOut) external view returns (uint256 amountOut);
}

/// @title BuybackBurner
/// @notice Receives stablecoin from the Treasury, buys the platform token on a DEX and burns it.
/// @dev Two independent guards against sandwiching/oracle games: the keeper's `minOut` must be within
///      `maxDeviationBps` of the TWAP quote, and the router must deliver at least `minOut` (checked by balance diff).
contract BuybackBurner is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant KEEPER_ROLE = keccak256("KEEPER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    uint256 public constant MAX_DEVIATION_CAP_BPS = 2000; // never accept more than 20% below TWAP

    IERC20 public immutable stable;
    ERC20Burnable public immutable platformToken;
    IDexRouter public router;
    ITwapOracle public oracle;
    uint256 public maxDeviationBps;
    uint256 public totalBurned;
    uint256 public totalSpent;

    event Buyback(uint256 amountIn, uint256 amountBurned);
    event Burned(uint256 amount);
    event RouterChanged(address router);
    event OracleChanged(address oracle);
    event MaxDeviationChanged(uint256 bps);

    error ZeroAddress();
    error ZeroAmount();
    error InvalidDeviation();
    error InsufficientStable(uint256 balance);
    error MinOutBelowOracle(uint256 minOut, uint256 floor);
    error InsufficientOutput(uint256 received, uint256 minOut);

    constructor(
        address admin,
        address keeper,
        IERC20 stable_,
        ERC20Burnable token_,
        IDexRouter router_,
        ITwapOracle oracle_,
        uint256 maxDeviationBps_
    ) {
        if (
            admin == address(0) || keeper == address(0) || address(stable_) == address(0)
                || address(token_) == address(0) || address(router_) == address(0) || address(oracle_) == address(0)
        ) revert ZeroAddress();
        if (maxDeviationBps_ > MAX_DEVIATION_CAP_BPS) revert InvalidDeviation();
        stable = stable_;
        platformToken = token_;
        router = router_;
        oracle = oracle_;
        maxDeviationBps = maxDeviationBps_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
        _grantRole(KEEPER_ROLE, keeper);
    }

    /// @notice Swap `amountIn` stablecoin for platform tokens and burn everything received.
    function buyback(uint256 amountIn, uint256 minOut, uint256 deadline)
        external
        nonReentrant
        onlyRole(KEEPER_ROLE)
        whenNotPaused
        returns (uint256 burned)
    {
        if (amountIn == 0) revert ZeroAmount();
        uint256 bal = stable.balanceOf(address(this));
        if (amountIn > bal) revert InsufficientStable(bal);
        uint256 expected = oracle.consult(address(stable), amountIn, address(platformToken));
        uint256 floor = expected * (10_000 - maxDeviationBps) / 10_000;
        if (minOut < floor) revert MinOutBelowOracle(minOut, floor);

        address[] memory path = new address[](2);
        path[0] = address(stable);
        path[1] = address(platformToken);
        uint256 before = platformToken.balanceOf(address(this));
        stable.forceApprove(address(router), amountIn);
        uint256[] memory amounts = router.swapExactTokensForTokens(amountIn, minOut, path, address(this), deadline);
        stable.forceApprove(address(router), 0);
        // count the smaller of what the router reports and what actually arrived: a fee-on-transfer token or a
        // misreporting router can't make us account (or burn) more than we really hold from this swap
        burned = Math.min(platformToken.balanceOf(address(this)) - before, amounts[amounts.length - 1]);
        if (burned < minOut) revert InsufficientOutput(burned, minOut);

        platformToken.burn(burned);
        totalBurned += burned;
        totalSpent += amountIn;
        emit Buyback(amountIn, burned);
    }

    /// @notice Burn platform tokens received directly (users paying with the token, Phase 7).
    function burnHeld() external nonReentrant onlyRole(KEEPER_ROLE) whenNotPaused returns (uint256 amount) {
        amount = platformToken.balanceOf(address(this));
        if (amount < 1) revert ZeroAmount();
        platformToken.burn(amount);
        totalBurned += amount;
        emit Burned(amount);
    }

    function setRouter(IDexRouter r) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (address(r) == address(0)) revert ZeroAddress();
        router = r;
        emit RouterChanged(address(r));
    }

    function setOracle(ITwapOracle o) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (address(o) == address(0)) revert ZeroAddress();
        oracle = o;
        emit OracleChanged(address(o));
    }

    function setMaxDeviation(uint256 bps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (bps > MAX_DEVIATION_CAP_BPS) revert InvalidDeviation();
        maxDeviationBps = bps;
        emit MaxDeviationChanged(bps);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }
}
