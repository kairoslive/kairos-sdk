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

  await sdk.wallet.bridgeQuote(WALLET, { sourceVenue: "polymarket", destinationVenue: "hyperliquid", amount: "100" });
  assert.equal(calls[4].method, "POST");
  assert.equal(calls[4].url, `https://exec.example/v3/wallets/${WALLET}/bridge-quote`);
});

test("PerpsClient automatically follows cell_url on 503 PERP_UNAVAILABLE within the same root domain", async () => {
  const { impl: fetch, calls } = fakeFetch([
    (c) => c.url.startsWith("https://exec.kairos.example/perps/account")
      ? [503, {
          error: "venue served by regional cell",
          code: "PERP_UNAVAILABLE",
          error_details: { code: "PERP_UNAVAILABLE", details: "cell_url=https://cell-eu.kairos.example" },
        }]
      : undefined,
    (c) => c.url.startsWith("https://cell-eu.kairos.example/perps/account")
      ? [200, { venue: "polymarket_perps", account: "0", equity: "100", available: "90", risk: "healthy" }]
      : undefined,
  ]);
  const sdk = createKairos({
    perps: {
      executionUrl: "https://exec.kairos.example",
      auth: { apiKey: { clientId: "c", apiKey: "k", apiSecret: "s" } },
    },
    fetch,
  });
  const account = await sdk.perps.account("polymarket_perps");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://exec.kairos.example/perps/account?venue=polymarket_perps");
  assert.equal(calls[1].url, "https://cell-eu.kairos.example/perps/account?venue=polymarket_perps");
  assert.equal(account?.equity, "100");
});

test("PerpsClient refuses to follow cell_url to a different root domain", async () => {
  const { impl: fetch, calls } = fakeFetch([
    () => [503, {
      error: "venue served by regional cell",
      code: "PERP_UNAVAILABLE",
      error_details: { code: "PERP_UNAVAILABLE", details: "cell_url=https://evil.otherdomain" },
    }],
  ]);
  const sdk = createKairos({
    perps: {
      executionUrl: "https://exec.example",
      auth: { apiKey: { clientId: "c", apiKey: "k", apiSecret: "s" } },
    },
    fetch,
  });
  await assert.rejects(() => sdk.perps.account("polymarket_perps"), /PERP_UNAVAILABLE|venue served/);
  assert.equal(calls.length, 1);
});
