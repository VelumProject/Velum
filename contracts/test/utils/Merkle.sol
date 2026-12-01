// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @dev Test-only Merkle builder using OZ's commutative (sorted-pair) hashing; odd nodes are promoted.
library Merkle {
    function hashPair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }

    function root(bytes32[] memory leaves) internal pure returns (bytes32) {
        bytes32[] memory layer = leaves;
        while (layer.length > 1) layer = _next(layer);
        return layer[0];
    }

    function proof(bytes32[] memory leaves, uint256 index) internal pure returns (bytes32[] memory p) {
        bytes32[] memory tmp = new bytes32[](32);
        uint256 n;
        bytes32[] memory layer = leaves;
        while (layer.length > 1) {
            uint256 sib = index ^ 1;
            if (sib < layer.length) tmp[n++] = layer[sib];
            index /= 2;
            layer = _next(layer);
        }
        p = new bytes32[](n);
        for (uint256 i; i < n; ++i) p[i] = tmp[i];
    }

    function _next(bytes32[] memory layer) private pure returns (bytes32[] memory out) {
        out = new bytes32[]((layer.length + 1) / 2);
        for (uint256 i; i < out.length; ++i) {
            uint256 l = 2 * i;
            out[i] = l + 1 < layer.length ? hashPair(layer[l], layer[l + 1]) : layer[l];
        }
    }
}
