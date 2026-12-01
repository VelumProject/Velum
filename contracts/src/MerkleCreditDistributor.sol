// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @title MerkleCreditDistributor
/// @notice Per-epoch Merkle roots of off-chain PLATFORM CREDIT rewards (not withdrawable tokens).
///         `claim` moves no funds: it emits `Claimed`, which the indexer turns into a ledger credit.
/// @dev Leaves use the OpenZeppelin StandardMerkleTree format:
///      keccak256(bytes.concat(keccak256(abi.encode(account, epoch, amountMicroUsd)))).
///      Anyone may submit a claim for any account (the credit always goes to the leaf's account), which lets a
///      gasless relayer auto-claim small rewards. A posted root can never be changed.
contract MerkleCreditDistributor is Initializable, UUPSUpgradeable, AccessControlUpgradeable, PausableUpgradeable {
    bytes32 public constant POSTER_ROLE = keccak256("POSTER_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    struct Epoch {
        bytes32 root;
        uint128 totalMicroUsd;
        uint64 postedAt;
    }

    mapping(uint256 epoch => Epoch) public epochs;
    mapping(uint256 epoch => mapping(address account => bool)) public claimed;
    uint256 public latestEpoch;

    uint256[47] private __gap;

    event RootPosted(uint256 indexed epoch, bytes32 root, uint256 totalMicroUsd);
    event Claimed(uint256 indexed epoch, address indexed account, uint256 amountMicroUsd);

    error ZeroAddress();
    error ZeroRoot();
    error RootAlreadyPosted();
    error UnknownEpoch();
    error AlreadyClaimed();
    error InvalidProof();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address admin, address poster, address upgrader) external initializer {
        if (admin == address(0) || poster == address(0) || upgrader == address(0)) revert ZeroAddress();
        __AccessControl_init();
        __Pausable_init();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
        _grantRole(POSTER_ROLE, poster);
        _grantRole(UPGRADER_ROLE, upgrader);
    }

    function postRoot(uint256 epoch, bytes32 root, uint128 totalMicroUsd) external onlyRole(POSTER_ROLE) whenNotPaused {
        if (root == bytes32(0)) revert ZeroRoot();
        if (epochs[epoch].root != bytes32(0)) revert RootAlreadyPosted();
        epochs[epoch] = Epoch({root: root, totalMicroUsd: totalMicroUsd, postedAt: uint64(block.timestamp)});
        if (epoch > latestEpoch) latestEpoch = epoch;
        emit RootPosted(epoch, root, totalMicroUsd);
    }

    function leaf(address account, uint256 epoch, uint256 amountMicroUsd) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(account, epoch, amountMicroUsd))));
    }

    function claim(address account, uint256 epoch, uint256 amountMicroUsd, bytes32[] calldata proof)
        public
        whenNotPaused
    {
        bytes32 root = epochs[epoch].root;
        if (root == bytes32(0)) revert UnknownEpoch();
        if (claimed[epoch][account]) revert AlreadyClaimed();
        if (!MerkleProof.verifyCalldata(proof, root, leaf(account, epoch, amountMicroUsd))) revert InvalidProof();
        claimed[epoch][account] = true;
        emit Claimed(epoch, account, amountMicroUsd);
    }

    struct ClaimArgs {
        address account;
        uint256 epoch;
        uint256 amountMicroUsd;
        bytes32[] proof;
    }

    /// @notice Relayer batch; skips entries that are already claimed so one stale entry can't block the batch.
    function claimMany(ClaimArgs[] calldata claims) external whenNotPaused returns (uint256 done) {
        for (uint256 i; i < claims.length; ++i) {
            ClaimArgs calldata c = claims[i];
            if (claimed[c.epoch][c.account]) continue;
            claim(c.account, c.epoch, c.amountMicroUsd, c.proof);
            ++done;
        }
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function _authorizeUpgrade(address) internal override onlyRole(UPGRADER_ROLE) {}
}
