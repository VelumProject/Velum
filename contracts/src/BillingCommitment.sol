// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @title BillingCommitment
/// @notice Daily public commitment to all settled call receipts. Anyone holding a receipt can check it was
///         included (and so billed exactly as committed) with `verifyReceipt`.
/// @dev Receipt leaf (OZ StandardMerkleTree format):
///      keccak256(bytes.concat(keccak256(abi.encode(bytes16 callId, bytes32 accountHmac, string model, uint256 costMicroUsd, uint64 ts))))
///      accountHmac is the platform's keyed hash of the account, so commitments reveal no identities.
contract BillingCommitment is AccessControl, Pausable {
    bytes32 public constant COMMITTER_ROLE = keccak256("COMMITTER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    struct Commitment {
        bytes32 root;
        uint64 totalCalls;
        uint128 totalUsdMicro;
        uint64 committedAt;
    }

    mapping(uint256 epoch => Commitment) public commitments;
    uint256 public latestEpoch;

    event Committed(uint256 indexed epoch, bytes32 root, uint64 totalCalls, uint128 totalUsdMicro);

    error ZeroAddress();
    error ZeroRoot();
    error AlreadyCommitted();

    constructor(address admin, address committer) {
        if (admin == address(0) || committer == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
        _grantRole(COMMITTER_ROLE, committer);
    }

    function commit(uint256 epoch, bytes32 root, uint64 totalCalls, uint128 totalUsdMicro)
        external
        onlyRole(COMMITTER_ROLE)
        whenNotPaused
    {
        if (root == bytes32(0)) revert ZeroRoot();
        if (commitments[epoch].root != bytes32(0)) revert AlreadyCommitted();
        commitments[epoch] = Commitment({
            root: root, totalCalls: totalCalls, totalUsdMicro: totalUsdMicro, committedAt: uint64(block.timestamp)
        });
        if (epoch > latestEpoch) latestEpoch = epoch;
        emit Committed(epoch, root, totalCalls, totalUsdMicro);
    }

    function receiptLeaf(bytes16 callId, bytes32 accountHmac, string calldata model, uint256 costMicroUsd, uint64 ts)
        public
        pure
        returns (bytes32)
    {
        return keccak256(bytes.concat(keccak256(abi.encode(callId, accountHmac, model, costMicroUsd, ts))));
    }

    function verify(uint256 epoch, bytes32 leaf, bytes32[] calldata proof) public view returns (bool) {
        bytes32 root = commitments[epoch].root;
        return root != bytes32(0) && MerkleProof.verifyCalldata(proof, root, leaf);
    }

    function verifyReceipt(
        uint256 epoch,
        bytes16 callId,
        bytes32 accountHmac,
        string calldata model,
        uint256 costMicroUsd,
        uint64 ts,
        bytes32[] calldata proof
    ) external view returns (bool) {
        return verify(epoch, receiptLeaf(callId, accountHmac, model, costMicroUsd, ts), proof);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }
}
