#!/usr/bin/env bash
# Deploy the Velum contract set to Elysium (Kinetiq, chain 99901). RUN THIS YOURSELF, from your own machine, with your own wallet.
# The deployer private key is typed into forge's own prompt (--interactives 1): it is never stored or passed on.
#
# Required env (see README.md in this folder):
#   RPC_URL      Elysium RPC, e.g. https://rpc.elysium.kinetiq.xyz
#   SAFE         your multisig (Safe) address: owns the token supply, treasury and every admin role
#   STABLE       the stablecoin users pay with (e.g. USDC on Elysium)
#   DEX_ROUTER   UniswapV2-style router used by the BuybackBurner
#   TWAP_ORACLE  TWAP oracle implementing ITwapOracle
# Optional: SWEEPER POSTER COMMITTER KEEPER SETTLER (hot-wallet addresses; default = deployer),
#           TOKEN_NAME TOKEN_SYMBOL TOKEN_SUPPLY TREASURY_DELAY UPGRADE_DELAY STAKING_COOLDOWN
set -euo pipefail
cd "$(dirname "$0")/../../contracts"
: "${RPC_URL:?set RPC_URL}" "${SAFE:?set SAFE}" "${STABLE:?set STABLE}" "${DEX_ROUTER:?set DEX_ROUTER}" "${TWAP_ORACLE:?set TWAP_ORACLE}"

echo "chain id: $(cast chain-id --rpc-url "$RPC_URL")"
echo "dry run (simulation only, nothing is sent):"
forge script script/Deploy.s.sol --rpc-url "$RPC_URL" --interactives 1

read -r -p "Simulation OK. Broadcast for real (costs gas)? type YES: " ok
[ "$ok" = "YES" ] || { echo "aborted"; exit 1; }
forge script script/Deploy.s.sol --rpc-url "$RPC_URL" --interactives 1 --broadcast --slow
echo "written: contracts/deployments/$(cast chain-id --rpc-url "$RPC_URL").json"
