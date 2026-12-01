// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./utils/TestBase.sol";
import {MockOracle, MockRouter, MockStable} from "./mocks/Mocks.sol";
import {BuybackBurner, IDexRouter, ITwapOracle} from "../src/BuybackBurner.sol";
import {PlatformToken} from "../src/PlatformToken.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

contract BuybackBurnerTest is TestBase {
    PlatformToken internal token;
    MockStable internal usd;
    MockRouter internal router;
    MockOracle internal oracle;
    BuybackBurner internal bb;
    address internal admin;
    address internal keeper;
    // 2 tokens (18 dp) per 1 USD (6 dp): out = in * RATE / 1e18
    uint256 internal constant RATE = 2e30;

    function setUp() public {
        admin = makeAddr("safe");
        keeper = makeAddr("keeper");
        token = new PlatformToken("Gateway Token", "TKN", 1_000_000_000e18, address(this));
        usd = new MockStable();
        router = new MockRouter();
        oracle = new MockOracle();
        router.setRate(RATE);
        oracle.setRate(RATE);
        token.transfer(address(router), 10_000_000e18);
        bb = new BuybackBurner(
            admin,
            keeper,
            IERC20(address(usd)),
            ERC20Burnable(address(token)),
            IDexRouter(address(router)),
            ITwapOracle(address(oracle)),
            300
        );
        usd.mint(address(bb), 10_000e6);
    }

    function test_BuysAndBurnsEverythingReceived() public {
        uint256 supply = token.totalSupply();
        vm.expectEmit();
        emit BuybackBurner.Buyback(1000e6, 2000e18);
        vm.prank(keeper);
        uint256 burned = bb.buyback(1000e6, 1990e18, block.timestamp);
        assertEq(burned, 2000e18);
        assertEq(token.totalSupply(), supply - 2000e18);
        assertEq(token.balanceOf(address(bb)), 0);
        assertEq(usd.allowance(address(bb), address(router)), 0);
        assertEq(bb.totalBurned(), 2000e18);
        assertEq(bb.totalSpent(), 1000e6);
    }

    function test_KeeperMinOutMustRespectTwap() public {
        // floor = 2000e18 * 97% = 1940e18
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(BuybackBurner.MinOutBelowOracle.selector, 1000e18, 1940e18));
        bb.buyback(1000e6, 1000e18, block.timestamp);
    }

    function test_RouterUnderdeliveryReverts() public {
        router.setShortfall(500); // delivers 5% less than the pool rate (sandwiched)
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(BuybackBurner.InsufficientOutput.selector, 1900e18, 1950e18));
        bb.buyback(1000e6, 1950e18, block.timestamp);
    }

    function test_Guards() public {
        vm.startPrank(keeper);
        vm.expectRevert(BuybackBurner.ZeroAmount.selector);
        bb.buyback(0, 0, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(BuybackBurner.InsufficientStable.selector, 10_000e6));
        bb.buyback(10_001e6, 0, block.timestamp);
        vm.expectRevert(BuybackBurner.ZeroAmount.selector);
        bb.burnHeld();
        vm.stopPrank();
        address eve = makeAddr("eve");
        bytes32 role = bb.KEEPER_ROLE();
        vm.prank(eve);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, eve, role));
        bb.buyback(1, 0, block.timestamp);
    }

    function test_BurnHeldTokens() public {
        token.transfer(address(bb), 5e18);
        vm.expectEmit();
        emit BuybackBurner.Burned(5e18);
        vm.prank(keeper);
        bb.burnHeld();
        assertEq(bb.totalBurned(), 5e18);
    }

    function test_AdminSettersAndPause() public {
        vm.startPrank(admin);
        vm.expectRevert(BuybackBurner.ZeroAddress.selector);
        bb.setRouter(IDexRouter(address(0)));
        vm.expectRevert(BuybackBurner.ZeroAddress.selector);
        bb.setOracle(ITwapOracle(address(0)));
        vm.expectRevert(BuybackBurner.InvalidDeviation.selector);
        bb.setMaxDeviation(2001);
        bb.setMaxDeviation(100);
        MockRouter r2 = new MockRouter();
        MockOracle o2 = new MockOracle();
        bb.setRouter(IDexRouter(address(r2)));
        bb.setOracle(ITwapOracle(address(o2)));
        bb.pause();
        vm.stopPrank();
        assertEq(address(bb.router()), address(r2));
        assertEq(address(bb.oracle()), address(o2));
        assertEq(bb.maxDeviationBps(), 100);
        vm.prank(keeper);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        bb.buyback(1, 0, block.timestamp);
        vm.prank(keeper);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        bb.burnHeld();
        vm.prank(admin);
        bb.unpause();
    }

    function test_ConstructorValidation() public {
        vm.expectRevert(BuybackBurner.ZeroAddress.selector);
        new BuybackBurner(
            address(0),
            keeper,
            IERC20(address(usd)),
            ERC20Burnable(address(token)),
            IDexRouter(address(router)),
            ITwapOracle(address(oracle)),
            300
        );
        vm.expectRevert(BuybackBurner.InvalidDeviation.selector);
        new BuybackBurner(
            admin,
            keeper,
            IERC20(address(usd)),
            ERC20Burnable(address(token)),
            IDexRouter(address(router)),
            ITwapOracle(address(oracle)),
            5000
        );
    }

    function testFuzz_SupplyDropsByExactlyWhatWasBought(uint256 amountIn) public {
        amountIn = bound(amountIn, 1, 10_000e6);
        uint256 supply = token.totalSupply();
        uint256 expected = amountIn * RATE / 1e18;
        vm.prank(keeper);
        uint256 burned = bb.buyback(amountIn, expected, block.timestamp);
        assertEq(burned, expected);
        assertEq(token.totalSupply(), supply - expected);
    }
}
