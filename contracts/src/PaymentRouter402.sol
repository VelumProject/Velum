// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice EIP-3009 (USDC-style) authorization.
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title PaymentRouter402
/// @notice Account-less pay-per-request (HTTP 402 / x402 style). The client signs a payment; the gateway
///         (SETTLER_ROLE) submits it and serves the request once `Paid` is observed.
/// @dev EIP-3009 `receiveWithAuthorization` only: the signed nonce IS the request id, so a payment is
///      cryptographically bound to exactly one request and can't be front-run (EIP-3009 requires msg.sender == to).
///      Funds go straight to the treasury. There is deliberately no EIP-2612 permit path: a permit binds only
///      amount and deadline, so a settler could later pull any leftover allowance with an arbitrary `from`
///      (Slither: arbitrary-send-erc20-permit). Tokens without EIP-3009 pay through deposit forwarders instead.
contract PaymentRouter402 is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant SETTLER_ROLE = keccak256("SETTLER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    uint8 public constant METHOD_EIP3009 = 1;

    address public immutable treasury;
    mapping(address token => bool) public acceptedToken;
    mapping(bytes32 requestId => bool) public settled;

    event Paid(bytes32 indexed requestId, address indexed payer, address indexed token, uint256 amount, uint8 method);
    event TokenAccepted(address indexed token, bool accepted);

    error ZeroAddress();
    error ZeroAmount();
    error TokenNotAccepted(address token);
    error AlreadySettled(bytes32 requestId);

    constructor(address admin, address settler, address treasury_) {
        if (admin == address(0) || settler == address(0) || treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
        _grantRole(SETTLER_ROLE, settler);
    }

    function setAcceptedToken(address token, bool accepted) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (token == address(0)) revert ZeroAddress();
        acceptedToken[token] = accepted;
        emit TokenAccepted(token, accepted);
    }

    function settleWithAuthorization(
        address token,
        address from,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 requestId,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant onlyRole(SETTLER_ROLE) whenNotPaused {
        _precheck(token, value, requestId);
        settled[requestId] = true;
        IERC3009(token)
            .receiveWithAuthorization(from, address(this), value, validAfter, validBefore, requestId, v, r, s);
        IERC20(token).safeTransfer(treasury, value);
        emit Paid(requestId, from, token, value, METHOD_EIP3009);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function _precheck(address token, uint256 value, bytes32 requestId) internal view {
        if (!acceptedToken[token]) revert TokenNotAccepted(token);
        if (value == 0) revert ZeroAmount();
        if (settled[requestId]) revert AlreadySettled(requestId);
    }
}
