// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {CheatCodes} from "../test/utils/TestBase.sol";
import {MockOracle, MockRouter, MockStable} from "../test/mocks/Mocks.sol";
import {BillingCommitment} from "../src/BillingCommitment.sol";
import {BuybackBurner, IDexRouter, ITwapOracle} from "../src/BuybackBurner.sol";
import {DepositForwarderFactory} from "../src/DepositForwarder.sol";
import {MerkleCreditDistributor} from "../src/MerkleCreditDistributor.sol";
import {PaymentRouter402} from "../src/PaymentRouter402.sol";
import {PlatformToken} from "../src/PlatformToken.sol";
import {StakingVault} from "../src/StakingVault.sol";
import {Treasury} from "../src/Treasury.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @notice Deploys the full contract set and writes deployments/<chainId>.json (consumed by packages/chain).
/// Env (all optional on local chains 31337/31338, where Anvil accounts and mocks are used):
///   DEPLOYER_KEY, SAFE, SWEEPER, POSTER, COMMITTER, KEEPER, SETTLER, STABLE, DEX_ROUTER, TWAP_ORACLE,
///   TOKEN_NAME, TOKEN_SYMBOL, TOKEN_SUPPLY, TREASURY_DELAY, UPGRADE_DELAY, STAKING_COOLDOWN
/// On non-local chains SAFE, STABLE, DEX_ROUTER and TWAP_ORACLE are required.
contract Deploy is CheatCodes {
    // Anvil default account #0 (public dev key; local chains only).
    uint256 internal constant ANVIL_KEY0 = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;

    struct Cfg {
        address deployer;
        address safe;
        address sweeper;
        address poster;
        address committer;
        address keeper;
        address settler;
        address stable;
        address router;
        address oracle;
        bool local;
    }

    error MissingConfig(string name);

    function run() external {
        bool local = block.chainid == 31_337 || block.chainid == 31_338;
        uint256 key = vm.envOr("DEPLOYER_KEY", local ? ANVIL_KEY0 : 0);
        if (key == 0) revert MissingConfig("DEPLOYER_KEY");
        Cfg memory c;
        c.local = local;
        c.deployer = vm.addr(key);
        c.safe = _addr("SAFE", local ? c.deployer : address(0));
        c.sweeper = _addr("SWEEPER", c.deployer);
        c.poster = _addr("POSTER", c.deployer);
        c.committer = _addr("COMMITTER", c.deployer);
        c.keeper = _addr("KEEPER", c.deployer);
        c.settler = _addr("SETTLER", c.deployer);

        vm.startBroadcast(key);
        if (local) {
            MockStable usd = new MockStable();
            usd.mint(c.deployer, 1_000_000e6);
            c.stable = address(usd);
            MockRouter r = new MockRouter();
            MockOracle o = new MockOracle();
            r.setRate(2e30);
            o.setRate(2e30);
            c.router = address(r);
            c.oracle = address(o);
        } else {
            c.stable = _addr("STABLE", address(0));
            c.router = _addr("DEX_ROUTER", address(0));
            c.oracle = _addr("TWAP_ORACLE", address(0));
        }
        string memory json = _deploy(c);
        vm.stopBroadcast();
        vm.writeJson(json, string.concat("./deployments/", vm.toString(block.chainid), ".json"));
    }

    function _deploy(Cfg memory c) internal returns (string memory json) {
        string memory k = "deployment";
        address[] memory admins = new address[](1);
        admins[0] = c.safe;
        // Upgrades of the UUPS contracts go through a public timelock proposed/executed by the Safe.
        TimelockController timelock =
            new TimelockController(vm.envOr("UPGRADE_DELAY", uint256(2 days)), admins, admins, address(0));

        PlatformToken token = new PlatformToken(
            vm.envOr("TOKEN_NAME", string("Velum")),
            vm.envOr("TOKEN_SYMBOL", string("VELUM")),
            vm.envOr("TOKEN_SUPPLY", uint256(1_000_000_000e18)),
            c.safe
        );
        Treasury treasury = new Treasury(c.safe, uint64(vm.envOr("TREASURY_DELAY", uint256(2 days))));
        DepositForwarderFactory factory = new DepositForwarderFactory(c.safe, payable(address(treasury)), c.sweeper);

        StakingVault vault = StakingVault(
            address(
                new ERC1967Proxy(
                    address(new StakingVault()),
                    abi.encodeCall(
                        StakingVault.initialize,
                        (
                            IERC20(address(token)),
                            c.safe,
                            address(timelock),
                            uint64(vm.envOr("STAKING_COOLDOWN", uint256(7 days)))
                        )
                    )
                )
            )
        );
        MerkleCreditDistributor distributor = MerkleCreditDistributor(
            address(
                new ERC1967Proxy(
                    address(new MerkleCreditDistributor()),
                    abi.encodeCall(MerkleCreditDistributor.initialize, (c.safe, c.poster, address(timelock)))
                )
            )
        );
        BuybackBurner burner = new BuybackBurner(
            c.safe,
            c.keeper,
            IERC20(c.stable),
            ERC20Burnable(address(token)),
            IDexRouter(c.router),
            ITwapOracle(c.oracle),
            300
        );
        BillingCommitment billing = new BillingCommitment(c.safe, c.committer);
        PaymentRouter402 router402 = new PaymentRouter402(c.safe, c.settler, address(treasury));

        if (c.local) {
            // On real chains the Safe performs these as reviewed multisig transactions.
            treasury.grantRole(treasury.BUYBACK_ROLE(), c.keeper);
            treasury.configureBuyback(address(burner), IERC20(c.stable), 10_000e6);
            treasury.configureBurn(IERC20(address(token)), 10_000_000e18);
            router402.setAcceptedToken(c.stable, true);
        }

        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeAddress(k, "safe", c.safe);
        vm.serializeAddress(k, "timelock", address(timelock));
        vm.serializeAddress(k, "token", address(token));
        vm.serializeAddress(k, "treasury", address(treasury));
        vm.serializeAddress(k, "forwarderFactory", address(factory));
        vm.serializeAddress(k, "stakingVault", address(vault));
        vm.serializeAddress(k, "creditDistributor", address(distributor));
        vm.serializeAddress(k, "buybackBurner", address(burner));
        vm.serializeAddress(k, "billingCommitment", address(billing));
        vm.serializeAddress(k, "paymentRouter402", address(router402));
        vm.serializeAddress(k, "stable", c.stable);
        vm.serializeUint(k, "deployedAt", block.timestamp);
        json = vm.serializeUint(k, "startBlock", block.number);
    }

    function _addr(string memory name, address dflt) internal view returns (address a) {
        a = vm.envOr(name, dflt);
        if (a == address(0)) revert MissingConfig(name);
    }
}
