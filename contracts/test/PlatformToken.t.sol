// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./utils/TestBase.sol";
import {PlatformToken} from "../src/PlatformToken.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

contract PlatformTokenTest is TestBase {
    PlatformToken internal t;
    uint256 internal constant SUPPLY = 1_000_000_000e18;
    uint256 internal aliceKey = 0xA11CE;
    address internal alice;
    address internal bob;

    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    function setUp() public {
        alice = vm.addr(aliceKey);
        bob = makeAddr("bob");
        t = new PlatformToken("Gateway Token", "TKN", SUPPLY, alice);
    }

    function test_FixedSupplyMintedOnceToRecipient() public view {
        assertEq(t.totalSupply(), SUPPLY);
        assertEq(t.balanceOf(alice), SUPPLY);
        assertEq(t.name(), "Gateway Token");
        assertEq(t.symbol(), "TKN");
    }

    function test_HasNoMintOrOwner() public {
        (bool okMint,) = address(t).call(abi.encodeWithSignature("mint(address,uint256)", bob, 1));
        (bool okOwner,) = address(t).call(abi.encodeWithSignature("owner()"));
        assertFalse(okMint);
        assertFalse(okOwner);
    }

    function test_ConstructorRejectsZeroRecipientAndSupply() public {
        vm.expectRevert(PlatformToken.ZeroRecipient.selector);
        new PlatformToken("a", "b", 1, address(0));
        vm.expectRevert(PlatformToken.ZeroSupply.selector);
        new PlatformToken("a", "b", 0, alice);
    }

    function test_BurnOnlyReducesSupply() public {
        vm.prank(alice);
        t.burn(10e18);
        assertEq(t.totalSupply(), SUPPLY - 10e18);
        vm.prank(alice);
        t.approve(bob, 5e18);
        vm.prank(bob);
        t.burnFrom(alice, 5e18);
        assertEq(t.totalSupply(), SUPPLY - 15e18);
    }

    function test_PermitAndReplayProtection() public {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                t.DOMAIN_SEPARATOR(),
                keccak256(abi.encode(PERMIT_TYPEHASH, alice, bob, 42e18, t.nonces(alice), deadline))
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(aliceKey, digest);
        t.permit(alice, bob, 42e18, deadline, v, r, s);
        assertEq(t.allowance(alice, bob), 42e18);
        assertEq(t.nonces(alice), 1);
        vm.expectRevert();
        t.permit(alice, bob, 42e18, deadline, v, r, s);
    }

    function test_PermitExpired() public {
        uint256 deadline = block.timestamp + 1;
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01", t.DOMAIN_SEPARATOR(), keccak256(abi.encode(PERMIT_TYPEHASH, alice, bob, 1, 0, deadline))
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(aliceKey, digest);
        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(ERC20Permit.ERC2612ExpiredSignature.selector, deadline));
        t.permit(alice, bob, 1, deadline, v, r, s);
    }

    function test_VotesUseTimestampClock() public {
        assertEq(t.CLOCK_MODE(), "mode=timestamp");
        assertEq(uint256(t.clock()), block.timestamp);
        vm.prank(alice);
        t.delegate(alice);
        uint256 t0 = block.timestamp;
        vm.warp(t0 + 100);
        assertEq(t.getPastVotes(alice, t0), SUPPLY);
        vm.prank(alice);
        t.transfer(bob, 1e18);
        vm.warp(t0 + 200);
        assertEq(t.getVotes(alice), SUPPLY - 1e18);
        assertEq(t.getPastVotes(alice, t0 + 50), SUPPLY);
    }

    function testFuzz_TransfersConserveSupply(uint256 a, uint256 b) public {
        a = bound(a, 0, SUPPLY);
        vm.prank(alice);
        t.transfer(bob, a);
        b = bound(b, 0, a);
        vm.prank(bob);
        t.transfer(alice, b);
        assertEq(t.balanceOf(alice) + t.balanceOf(bob), SUPPLY);
        assertEq(t.totalSupply(), SUPPLY);
    }
}
