#!/usr/bin/env bash
set -euo pipefail

# Register TaxRail on ERC-8004 IdentityRegistry on Base Mainnet.
# Usage:
#   PRIVATE_KEY=0x... ./scripts/register-erc8004-base.sh --dry-run
#   PRIVATE_KEY=0x... ./scripts/register-erc8004-base.sh

REGISTRY="0x8004A169FB4a3325136EB29fA0ceB6D2e539a432"
RPC_URL="${BASE_RPC_URL:-https://mainnet.base.org}"
AGENT_URI="${ERC8004_URI:-https://api.taxrail.online/.well-known/erc8004.json}"
CAST_BIN="${CAST_BIN:-$(command -v cast || echo "$HOME/.foundry/bin/cast")}"

if [[ ! -x "$CAST_BIN" ]]; then
  echo "Error: Foundry 'cast' not found. Install Foundry or set CAST_BIN." >&2
  exit 1
fi

echo "ERC-8004 Base Mainnet Registration"
echo "  Registry : $REGISTRY"
echo "  RPC      : $RPC_URL"
echo "  AgentURI : $AGENT_URI"

if [[ "${1:-}" == "--dry-run" ]]; then
  echo ""
  echo "Running static simulation (cast call)..."
  FROM_ADDR="${SIGNER_ADDRESS:-0x0202e70990d90325A1Dca322C91471Be774E4B6f}"
  "$CAST_BIN" call "$REGISTRY" "register(string)(uint256)" "$AGENT_URI" \
    --from "$FROM_ADDR" \
    --rpc-url "$RPC_URL"
  echo "Dry-run simulation succeeded!"
  exit 0
fi

if [[ -z "${PRIVATE_KEY:-}" ]]; then
  echo "Error: Set PRIVATE_KEY=0x... (signer wallet on Base with ~$0.05 in ETH for gas)." >&2
  exit 1
fi

echo ""
echo "Broadcasting register(string) transaction on Base Mainnet..."
"$CAST_BIN" send "$REGISTRY" "register(string)" "$AGENT_URI" \
  --rpc-url "$RPC_URL" \
  --private-key "$PRIVATE_KEY"
