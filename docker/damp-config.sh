#!/bin/sh
# Writes the app's /config.json from the node (nginx entrypoint hook, before nginx starts):
# the network (`wharfedale/<genesis hash>`) and the native asset (the chain's fee asset, WBTC).
set -eu

NODE=${NODE_UPSTREAM:-http://rpc0:18443}
EXPLORER_URL=${EXPLORER_URL:-http://localhost:8080}
WALLET_URL=${WALLET_URL:-http://localhost:8080}
FAUCET=${FAUCET:-/api/faucet}
OUT=/usr/share/nginx/html/config.json

echo "damp config: waiting for $NODE"
until info=$(wget -qO- --header 'Content-Type: application/json' \
  --post-data '{"method":"getblockchaininfo","params":[],"id":1}' "$NODE" 2>/dev/null); do
  sleep 1
done
pick() { printf '%s' "$info" | tr -d '\n ' | grep -o "\"$1\":\"[0-9a-f]\{64\}\"" | grep -o '[0-9a-f]\{64\}'; }
genesis=$(pick genesis_hash)
fee_asset=$(pick fee_asset)
[ -n "$genesis" ] && [ -n "$fee_asset" ] || { echo "damp config: unexpected getblockchaininfo: $info" >&2; exit 1; }

faucet_json=null
[ "$FAUCET" = none ] || faucet_json="\"$FAUCET\""
cat >"$OUT.tmp" <<JSON
{
  "network": "wharfedale/$genesis",
  "nativeAsset": { "id": "$fee_asset", "ticker": "WBTC", "name": "Wrapped Bitcoin", "precision": 8 },
  "esploraUrl": "/esplora",
  "registryUrl": "/registry/",
  "faucetUrl": $faucet_json,
  "explorerUrl": "$EXPLORER_URL",
  "walletUrl": "$WALLET_URL"
}
JSON
mv "$OUT.tmp" "$OUT"
echo "damp config: network wharfedale/$genesis, native asset $fee_asset"

