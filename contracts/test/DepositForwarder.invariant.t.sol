// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./utils/TestBase.sol";
import {MockStable} from "./mocks/Mocks.sol";
import {DepositForwarderFactory} from "../src/DepositForwarder.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract ForwarderHandler is TestBase {
    DepositForwarderFactory internal f;
    MockStable internal usd;
    address internal sweeper;
    bytes32[8] internal salts;
    uint256 public ghostDeposited;

    constructor(DepositForwarderFactory f_, MockStable usd_, address sweeper_) {
        f = f_;
        usd = usd_;
        sweeper = sweeper_;
        for (uint256 i; i < 8; ++i) salts[i] = keccak256(abi.encode("user", i));
    }

    function deposit(uint256 who, uint256 amount) external {
        amount = bound(amount, 1, 1_000_000e6);
        usd.mint(f.computeAddress(salts[who % 8]), amount);
        ghostDeposited += amount;
    }

    function sweep(uint256 who) external {
        IERC20[] memory l = new IERC20[](1);
        l[0] = usd;
        vm.prank(sweeper);
        f.sweep(salts[who % 8], l);
    }

    function sweepAll() external {
        bytes32[] memory s = new bytes32[](8);
        for (uint256 i; i < 8; ++i) s[i] = salts[i];
        vm.prank(sweeper);
        f.sweepMany(s, usd);
    }

    function heldByForwarders() external view returns (uint256 total) {
        for (uint256 i; i < 8; ++i) total += usd.balanceOf(f.computeAddress(salts[i]));
    }
}

contract DepositForwarderInvariantTest is TestBase {
    DepositForwarderFactory internal f;
    MockStable internal usd;
    ForwarderHandler internal h;
    address internal treasury;

    function setUp() public {
        treasury = makeAddr("treasury");
        address sweeper = makeAddr("sweeper");
        f = new DepositForwarderFactory(makeAddr("safe"), payable(treasury), sweeper);
        usd = new MockStable();
        h = new ForwarderHandler(f, usd, sweeper);
        targetContract(address(h));
    }

    /// Money is never created, lost, or sent anywhere but the treasury.
    function invariant_DepositsAreConserved() public view {
        assertEq(usd.balanceOf(treasury) + h.heldByForwarders(), h.ghostDeposited());
    }
}
