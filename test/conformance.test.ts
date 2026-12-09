import { test } from "node:test";
import assert from "node:assert/strict";

import { createKairos } from "../src/index.ts";
import { fakeFetch, fakeWallet, TOKEN, WALLET } from "./helpers.ts";

test("MarketDataClient.orderbook hits /v1/markets/{provider}/{market_id}/orderbook with optional depth", async () => {
  const { impl: fetch, calls } = fakeFetch([
    () => [200, {
      provider: "polymarket",
      market_id: "m-1",
      outcomes: [{ outcome: "Yes", token_id: "t-1", bids: [{ price: 45, size: 100 }], asks: [{ price: 55, size: 200 }] }],
    }],
  ]);
  const sdk = createKairos({ marketDataUrl: "https://md.example", fetch });
  const book = await sdk.markets.orderbook("polymarket", "m-1", { depth: 5 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "https://md.example/v1/markets/polymarket/m-1/orderbook?depth=5");
  assert.equal(book.provider, "polymarket");
});

test("MarketDataClient.catalogSnapshot and catalogChanges hit /v1/catalog/* with exact query params", async () => {
  const { impl: fetch, calls } = fakeFetch([
    (c) => c.path === "/v1/catalog/snapshot" ? [200, { provider: "polymarket", cursor: "cur_1", items: [], has_more: false }] : undefined,
    (c) => c.path === "/v1/catalog/changes" ? [200, { provider: "polymarket", cursor: "cur_2", changes: [], has_more: false }] : undefined,
  ]);
  const sdk = createKairos({ marketDataUrl: "https://md.example", fetch });
  const snap = await sdk.markets.catalogSnapshot("polymarket", { limit: 10, pageToken: "tok_0" });
  assert.equal(calls[0].url, "https://md.example/v1/catalog/snapshot?provider=polymarket&limit=10&page_token=tok_0");
  assert.equal(snap.cursor, "cur_1");

  const changes = await sdk.markets.catalogChanges("polymarket", snap.cursor, { limit: 25 });
  assert.equal(calls[1].url, "https://md.example/v1/catalog/changes?provider=polymarket&cursor=cur_1&limit=25");
  assert.equal(changes.cursor, "cur_2");
});

test("WalletClient v3 perp/withdrawal/bridge endpoints hit expected paths", async () => {
  const { impl: fetch, calls } = fakeFetch([
    (c) => c.path === `/v3/wallets/${WALLET}/perp-orders` ? [200, { orders: [] }] : undefined,
    (c) => c.path === `/v3/wallets/${WALLET}/perp-portfolio` ? [200, { positions: [] }] : undefined,
    (c) => c.path === `/v3/wallets/${WALLET}/perp-transfers/tr-1` ? [200, { id: "tr-1", status: "completed" }] : undefined,
    (c) => c.path === `/v3/wallets/${WALLET}/withdrawals/wd-1` ? [200, { id: "wd-1", status: "completed" }] : undefined,
    (c) => c.path === `/v3/wallets/${WALLET}/bridge-quote` ? [200, { quoteId: "bq-1", estimatedOutput: "100" }] : undefined,
  ]);
  const sdk = createKairos({
    wallet: {
      baseUrl: "https://exec.example",
      partnerId: "partner-test",
      provider: fakeWallet().provider,
    },
    fetch,
  });
  sdk.wallet.useCredentials(WALLET, TOKEN);

  await sdk.wallet.perpOrders(WALLET, { venue: "hyperliquid_perps", open: true, limit: 10 });
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, `https://exec.example/v3/wallets/${WALLET}/perp-orders?venue=hyperliquid_perps&open=true&limit=10`);

  await sdk.wallet.perpPortfolio(WALLET, { venue: "hyperliquid_perps" });
  assert.equal(calls[1].url, `https://exec.example/v3/wallets/${WALLET}/perp-portfolio?venue=hyperliquid_perps`);

  await sdk.wallet.perpTransfer(WALLET, "tr-1");
  assert.equal(calls[2].url, `https://exec.example/v3/wallets/${WALLET}/perp-transfers/tr-1`);

  await sdk.wallet.withdrawal(WALLET, "wd-1");
  assert.equal(calls[3].url, `https://exec.example/v3/wallets/${WALLET}/withdrawals/wd-1`);

  await sdk.wallet.bridgeQuote(WALLET, { sourceChainId: 1, amount: "100" });
  assert.equal(calls[4].method, "POST");
  assert.equal(calls[4].url, `https://exec.example/v3/wallets/${WALLET}/bridge-quote`);
});
