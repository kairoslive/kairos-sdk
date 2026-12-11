#!/usr/bin/env bash
set -euo pipefail

mkdir -p "$HOME/.cache"
scratch=$(mktemp -d "$HOME/.cache/kairos-sdk-pack.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
archive=$(npm pack --silent --ignore-scripts --pack-destination "$scratch")
cd "$scratch"
npm install --offline --ignore-scripts --no-audit --no-fund --no-package-lock "./$archive"

node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { WalletClient } from "@kairos.trade/sdk";

const wallet = "0x00000000000000000000000000000000000000aa";
const clientOrderId = "first order/&";
const order = { orderId: "saved", venue: "polymarket", clientOrderId, status: "filled" };
const kairos = new WalletClient({
  baseUrl: "https://execution.test",
  apiKey: { clientId: "fixture", apiKey: "fixture", apiSecret: "fixture" },
  provider: { async request() { assert.fail("an order lookup must not prompt this wallet"); } },
  async fetch(raw, options) {
    const url = new URL(raw);
    assert.equal(options.method, "GET");
    assert.equal(url.pathname, `/v3/wallets/${wallet}/orders/by-client`);
    assert.equal(url.searchParams.get("venue"), "polymarket");
    assert.equal(url.searchParams.get("clientOrderId"), clientOrderId);
    return Response.json({ order });
  },
});
assert.deepEqual(await kairos.orderByClientId(wallet, "polymarket", clientOrderId), order);
JS
