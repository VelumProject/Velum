// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./utils/TestBase.sol";
import {Merkle} from "./utils/Merkle.sol";
import {BillingCommitment} from "../src/BillingCommitment.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

contract BillingCommitmentTest is TestBase {
    BillingCommitment internal b;
    address internal admin;
    address internal committer;
    bytes32[] internal leaves;
    bytes16[] internal callIds;

    function setUp() public {
        admin = makeAddr("safe");
        committer = makeAddr("scheduler");
        b = new BillingCommitment(admin, committer);
        for (uint256 i; i < 7; ++i) {
            callIds.push(bytes16(keccak256(abi.encode("call", i))));
            leaves.push(
                b.receiptLeaf(
                    callIds[i],
                    keccak256(abi.encode("acct", i % 3)),
                    "anthropic/claude-opus-5-5",
                    1000 + i,
                    uint64(1_790_000_000 + i)
                )
            );
        }
        vm.prank(committer);
        b.commit(20_421, Merkle.root(leaves), 7, 7021);
    }

    function test_LeafIsStandardMerkleTreeFormat() public view {
        bytes32 manual = keccak256(
            bytes.concat(
                keccak256(
                    abi.encode(
                        callIds[0],
                        keccak256(abi.encode("acct", uint256(0))),
                        "anthropic/claude-opus-5-5",
                        uint256(1000),
                        uint64(1_790_000_000)
                    )
                )
            )
        );
        assertEq(leaves[0], manual);
    }

    function test_AnyoneCanVerifyTheirReceipt() public view {
        for (uint256 i; i < leaves.length; ++i) {
            assertTrue(b.verify(20_421, leaves[i], Merkle.proof(leaves, i)));
        }
        assertTrue(
            b.verifyReceipt(
                20_421,
                callIds[3],
                keccak256(abi.encode("acct", uint256(0))),
                "anthropic/claude-opus-5-5",
                1003,
                uint64(1_790_000_003),
                Merkle.proof(leaves, 3)
            )
        );
        // tampered cost, wrong epoch
        assertFalse(
            b.verifyReceipt(
                20_421,
                callIds[3],
                keccak256(abi.encode("acct", uint256(0))),
                "anthropic/claude-opus-5-5",
                1,
                uint64(1_790_000_003),
                Merkle.proof(leaves, 3)
            )
        );
        assertFalse(b.verify(1, leaves[0], Merkle.proof(leaves, 0)));
        (, uint64 calls, uint128 total,) = b.commitments(20_421);
        assertEq(uint256(calls), 7);
        assertEq(uint256(total), 7021);
    }

    function test_CommitOnceCommitterOnly() public {
        vm.startPrank(committer);
        vm.expectRevert(BillingCommitment.AlreadyCommitted.selector);
        b.commit(20_421, bytes32(uint256(1)), 0, 0);
        vm.expectRevert(BillingCommitment.ZeroRoot.selector);
        b.commit(20_422, bytes32(0), 0, 0);
        b.commit(20_400, bytes32(uint256(1)), 0, 0);
        vm.stopPrank();
        assertEq(b.latestEpoch(), 20_421);
        bytes32 role = b.COMMITTER_ROLE();
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, admin, role));
        b.commit(1, bytes32(uint256(1)), 0, 0);
    }

    function test_PauseAndConstructor() public {
        vm.prank(admin);
        b.pause();
        vm.prank(committer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        b.commit(9, bytes32(uint256(1)), 0, 0);
        vm.prank(admin);
        b.unpause();
        vm.expectRevert(BillingCommitment.ZeroAddress.selector);
        new BillingCommitment(address(0), committer);
    }
}
