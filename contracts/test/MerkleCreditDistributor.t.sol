// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./utils/TestBase.sol";
import {Merkle} from "./utils/Merkle.sol";
import {MerkleCreditDistributor} from "../src/MerkleCreditDistributor.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

contract DistributorV2 is MerkleCreditDistributor {
    function version() external pure returns (uint256) {
        return 2;
    }
}

contract MerkleCreditDistributorTest is TestBase {
    MerkleCreditDistributor internal d;
    address internal admin;
    address internal poster;
    address internal upgrader;
    address[] internal accounts;
    uint256[] internal amounts;
    bytes32[] internal leaves;
    bytes32 internal root;
    uint256 internal constant EPOCH = 494_000;

    function setUp() public {
        admin = makeAddr("safe");
        poster = makeAddr("poster");
        upgrader = makeAddr("timelock");
        MerkleCreditDistributor impl = new MerkleCreditDistributor();
        d = MerkleCreditDistributor(
            address(
                new ERC1967Proxy(
                    address(impl), abi.encodeCall(MerkleCreditDistributor.initialize, (admin, poster, upgrader))
                )
            )
        );
        for (uint256 i; i < 5; ++i) {
            accounts.push(makeAddr(string.concat("staker", vm.toString(i))));
            amounts.push((i + 1) * 1_250_000);
            leaves.push(d.leaf(accounts[i], EPOCH, amounts[i]));
        }
        root = Merkle.root(leaves);
        vm.prank(poster);
        d.postRoot(EPOCH, root, 18_750_000);
    }

    function test_LeafFormatIsStandardMerkleTree() public view {
        assertEq(
            d.leaf(accounts[0], EPOCH, 1),
            keccak256(bytes.concat(keccak256(abi.encode(accounts[0], EPOCH, uint256(1)))))
        );
    }

    function test_EveryoneClaimsExactlyOnce_AnyoneMaySubmit() public {
        address relayer = makeAddr("relayer");
        for (uint256 i; i < accounts.length; ++i) {
            vm.expectEmit();
            emit MerkleCreditDistributor.Claimed(EPOCH, accounts[i], amounts[i]);
            vm.prank(relayer);
            d.claim(accounts[i], EPOCH, amounts[i], Merkle.proof(leaves, i));
            assertTrue(d.claimed(EPOCH, accounts[i]));
        }
        bytes32[] memory p = Merkle.proof(leaves, 0);
        vm.expectRevert(MerkleCreditDistributor.AlreadyClaimed.selector);
        d.claim(accounts[0], EPOCH, amounts[0], p);
    }

    function test_RejectsWrongAmountAccountOrEpoch() public {
        bytes32[] memory p = Merkle.proof(leaves, 1);
        vm.expectRevert(MerkleCreditDistributor.InvalidProof.selector);
        d.claim(accounts[1], EPOCH, amounts[1] + 1, p);
        vm.expectRevert(MerkleCreditDistributor.InvalidProof.selector);
        d.claim(accounts[2], EPOCH, amounts[1], p);
        vm.expectRevert(MerkleCreditDistributor.UnknownEpoch.selector);
        d.claim(accounts[1], EPOCH + 1, amounts[1], p);
    }

    function test_RootsAreImmutableAndPosterOnly() public {
        vm.startPrank(poster);
        vm.expectRevert(MerkleCreditDistributor.RootAlreadyPosted.selector);
        d.postRoot(EPOCH, bytes32(uint256(1)), 0);
        vm.expectRevert(MerkleCreditDistributor.ZeroRoot.selector);
        d.postRoot(EPOCH + 1, bytes32(0), 0);
        d.postRoot(EPOCH - 5, bytes32(uint256(7)), 0); // backfill does not move latestEpoch backwards
        vm.stopPrank();
        assertEq(d.latestEpoch(), EPOCH);
        bytes32 role = d.POSTER_ROLE();
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, admin, role));
        d.postRoot(EPOCH + 2, bytes32(uint256(1)), 0);
        (bytes32 r, uint128 total,) = d.epochs(EPOCH);
        assertEq(r, root);
        assertEq(uint256(total), 18_750_000);
    }

    function test_ClaimManySkipsAlreadyClaimed() public {
        d.claim(accounts[0], EPOCH, amounts[0], Merkle.proof(leaves, 0));
        MerkleCreditDistributor.ClaimArgs[] memory batch = new MerkleCreditDistributor.ClaimArgs[](3);
        for (uint256 i; i < 3; ++i) {
            batch[i] = MerkleCreditDistributor.ClaimArgs(accounts[i], EPOCH, amounts[i], Merkle.proof(leaves, i));
        }
        assertEq(d.claimMany(batch), 2);
    }

    function test_PauseAndUpgradeAuth() public {
        vm.prank(admin);
        d.pause();
        bytes32[] memory p = Merkle.proof(leaves, 0);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        d.claim(accounts[0], EPOCH, amounts[0], p);
        vm.prank(poster);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        d.postRoot(1, bytes32(uint256(1)), 0);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        d.claimMany(new MerkleCreditDistributor.ClaimArgs[](0));
        vm.prank(admin);
        d.unpause();

        DistributorV2 v2 = new DistributorV2();
        vm.prank(admin);
        vm.expectRevert();
        d.upgradeToAndCall(address(v2), "");
        vm.prank(upgrader);
        d.upgradeToAndCall(address(v2), "");
        assertEq(DistributorV2(address(d)).version(), 2);
        (bytes32 r,,) = d.epochs(EPOCH);
        assertEq(r, root);
    }

    function test_InitializationGuards() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        d.initialize(admin, poster, upgrader);
        MerkleCreditDistributor impl = new MerkleCreditDistributor();
        vm.expectRevert(MerkleCreditDistributor.ZeroAddress.selector);
        new ERC1967Proxy(
            address(impl), abi.encodeCall(MerkleCreditDistributor.initialize, (admin, address(0), upgrader))
        );
    }

    function testFuzz_ArbitraryTreesVerify(uint256 seed, uint8 size) public {
        uint256 n = bound(size, 1, 40);
        bytes32[] memory ls = new bytes32[](n);
        address[] memory as_ = new address[](n);
        for (uint256 i; i < n; ++i) {
            as_[i] = address(uint160(uint256(keccak256(abi.encode(seed, i)))));
            ls[i] = d.leaf(as_[i], 7, i + 1);
        }
        vm.prank(poster);
        d.postRoot(7, Merkle.root(ls), 0);
        uint256 pick = seed % n;
        d.claim(as_[pick], 7, pick + 1, Merkle.proof(ls, pick));
        assertTrue(d.claimed(7, as_[pick]));
    }
}
