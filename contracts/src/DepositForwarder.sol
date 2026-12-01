// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @title DepositForwarder
/// @notice Per-user deposit address. Holds funds until the factory sweeps them to the immutable treasury.
/// @dev A full contract (not an EIP-1167 clone) on purpose: its empty receive() stays below the 2300-gas
///      stipend, so plain `transfer()`s of native coin from exchanges keep working after deployment.
contract DepositForwarder {
    using SafeERC20 for IERC20;

    address public immutable factory;
    address payable public immutable treasury;

    error OnlyFactory();
    error NativeTransferFailed();
    error ZeroTreasury();

    constructor(address payable treasury_) {
        if (treasury_ == address(0)) revert ZeroTreasury();
        factory = msg.sender;
        treasury = treasury_;
    }

    receive() external payable {}

    function sweep(IERC20 token) external returns (uint256 amount) {
        if (msg.sender != factory) revert OnlyFactory();
        amount = token.balanceOf(address(this));
        if (amount != 0) token.safeTransfer(treasury, amount);
    }

    function sweepNative() external returns (uint256 amount) {
        if (msg.sender != factory) revert OnlyFactory();
        amount = address(this).balance;
        if (amount != 0) {
            (bool ok,) = treasury.call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
        }
    }
}

/// @title DepositForwarderFactory
/// @notice CREATE2 factory of per-user deposit addresses (replaces mnemonic-derived hot wallets).
/// @dev The address of salt S is `computeAddress(S)` and is known before deployment; users can deposit to it
///      immediately. Deployment is lazy: the sweeper deploys and sweeps in one call once funds arrive.
///      Funds can only ever move to the immutable treasury, so a compromised sweeper key can at worst trigger
///      early sweeps, never redirect money.
contract DepositForwarderFactory is AccessControl, Pausable {
    bytes32 public constant SWEEPER_ROLE = keccak256("SWEEPER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    address payable public immutable treasury;
    bytes32 public immutable initCodeHash;

    event ForwarderDeployed(bytes32 indexed salt, address indexed forwarder);
    /// @dev token == address(0) for the native coin.
    event Swept(bytes32 indexed salt, address indexed forwarder, address indexed token, uint256 amount);

    error ZeroAddress();

    constructor(address admin, address payable treasury_, address sweeper) {
        if (admin == address(0) || treasury_ == address(0) || sweeper == address(0)) revert ZeroAddress();
        treasury = treasury_;
        initCodeHash = keccak256(abi.encodePacked(type(DepositForwarder).creationCode, abi.encode(treasury_)));
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
        _grantRole(SWEEPER_ROLE, sweeper);
    }

    function computeAddress(bytes32 salt) public view returns (address) {
        return Create2.computeAddress(salt, initCodeHash);
    }

    function isDeployed(bytes32 salt) external view returns (bool) {
        return computeAddress(salt).code.length != 0;
    }

    function deploy(bytes32 salt) external onlyRole(SWEEPER_ROLE) whenNotPaused returns (address) {
        return _deploy(salt);
    }

    /// @notice Deploy (if needed) and sweep the given ERC-20s of one forwarder.
    function sweep(bytes32 salt, IERC20[] calldata tokens)
        external
        onlyRole(SWEEPER_ROLE)
        whenNotPaused
        returns (uint256[] memory amounts)
    {
        address f = _deploy(salt);
        amounts = new uint256[](tokens.length);
        for (uint256 i; i < tokens.length; ++i) {
            amounts[i] = DepositForwarder(payable(f)).sweep(tokens[i]);
            if (amounts[i] != 0) emit Swept(salt, f, address(tokens[i]), amounts[i]);
        }
    }

    /// @notice Batch: sweep one ERC-20 from many forwarders.
    function sweepMany(bytes32[] calldata salts, IERC20 token)
        external
        onlyRole(SWEEPER_ROLE)
        whenNotPaused
        returns (uint256 total)
    {
        for (uint256 i; i < salts.length; ++i) {
            address f = _deploy(salts[i]);
            uint256 a = DepositForwarder(payable(f)).sweep(token);
            if (a != 0) {
                total += a;
                emit Swept(salts[i], f, address(token), a);
            }
        }
    }

    function sweepNative(bytes32 salt) external onlyRole(SWEEPER_ROLE) whenNotPaused returns (uint256 amount) {
        address f = _deploy(salt);
        amount = DepositForwarder(payable(f)).sweepNative();
        if (amount != 0) emit Swept(salt, f, address(0), amount);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function _deploy(bytes32 salt) internal returns (address f) {
        f = computeAddress(salt);
        if (f.code.length == 0) {
            new DepositForwarder{salt: salt}(treasury);
            emit ForwarderDeployed(salt, f);
        }
    }
}
