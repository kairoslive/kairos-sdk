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

test("WalletClient v3 perp/withdrawal/bridge endpoints hit expected paths with SIWE auth in partner mode", async () => {
  const { impl: fetch, calls } = fakeFetch([
    (c) => c.path === `/v3/wallets/${WALLET}/perp-orders` ? [200, { orders: [] }] : undefined,
    (c) => c.path === `/v3/wallets/${WALLET}/perp-portfolio` ? [200, { positions: [] }] : undefined,
    (c) => c.path === `/v3/wallets/${WALLET}/perp-transfers/tr-1` ? [200, { id: "tr-1", status: "completed" }] : undefined,
    (c) => c.path === `/v3/wallets/${WALLET}/withdrawals/wd-1` ? [200, { id: "wd-1", status: "completed" }] : undefined,
    (c) => c.path === `/v3/wallets/${WALLET}/bridge-quote`
      ? [200, {
          asOf: "2026-01-01T00:00:00Z",
          sourceVenue: "polymarket",
          destinationVenue: "hyperliquid",
          deliverExactly: false,
          prices: [{ provider: "relay", amountIn: "100", estimatedReceived: "99.5", minimumReceived: "99.0", feeUsd: "0.5" }],
        }]
      : undefined,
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
  assert.equal(calls[0].headers["authorization"], `SIWE ${TOKEN.token}`);

  await sdk.wallet.perpPortfolio(WALLET, { venue: "hyperliquid_perps" });
  assert.equal(calls[1].url, `https://exec.example/v3/wallets/${WALLET}/perp-portfolio?venue=hyperliquid_perps`);
  assert.equal(calls[1].headers["authorization"], `SIWE ${TOKEN.token}`);

  await sdk.wallet.perpTransfer(WALLET, "tr-1");
  assert.equal(calls[2].url, `https://exec.example/v3/wallets/${WALLET}/perp-transfers/tr-1`);
  assert.equal(calls[2].headers["authorization"], `SIWE ${TOKEN.token}`);

  await sdk.wallet.withdrawal(WALLET, "wd-1");
  assert.equal(calls[3].url, `https://exec.example/v3/wallets/${WALLET}/withdrawals/wd-1`);
  assert.equal(calls[3].headers["authorization"], `SIWE ${TOKEN.token}`);

  const quote = await sdk.wallet.bridgeQuote(WALLET, { sourceVenue: "polymarket", destinationVenue: "hyperliquid", amount: "100" });
  assert.equal(calls[4].method, "POST");
  assert.equal(calls[4].url, `https://exec.example/v3/wallets/${WALLET}/bridge-quote`);
  assert.equal(calls[4].headers["authorization"], `SIWE ${TOKEN.token}`);
  assert.equal(calls[4].headers["x-kairos-wallet-api"], "2");
  assert.equal(quote.prices[0]?.estimatedReceived, "99.5");
});

test("WalletClient perpOrders/perpPortfolio/perpTransfer/withdrawal skip SIWE in API-key mode", async () => {
  let walletPrompted = false;
  const { impl: fetch, calls } = fakeFetch([
    (c) => c.path === `/v3/wallets/${WALLET}/perp-orders` ? [200, { orders: [] }] : undefined,
    (c) => c.path === `/v3/wallets/${WALLET}/perp-portfolio` ? [200, { positions: [] }] : undefined,
    (c) => c.path === `/v3/wallets/${WALLET}/perp-transfers/tr-1` ? [200, { id: "tr-1", status: "completed" }] : undefined,
    (c) => c.path === `/v3/wallets/${WALLET}/withdrawals/wd-1` ? [200, { id: "wd-1", status: "completed" }] : undefined,
  ]);
  const sdk = createKairos({
    wallet: {
      baseUrl: "https://exec.example",
      apiKey: { clientId: "cid", apiKey: "key", apiSecret: "sec" },
      provider: {
        async request() {
          walletPrompted = true;
          throw new Error("wallet should not be prompted in API-key mode");
        },
      },
    },
    fetch,
  });

  await sdk.wallet.perpOrders(WALLET, { venue: "hyperliquid_perps" });
  await sdk.wallet.perpPortfolio(WALLET, { venue: "hyperliquid_perps" });
  await sdk.wallet.perpTransfer(WALLET, "tr-1");
  await sdk.wallet.withdrawal(WALLET, "wd-1");

  assert.equal(walletPrompted, false);
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.equal(call.headers["x-client-id"], "cid");
    assert.equal(call.headers["authorization"], undefined);
  }
});

test("PerpsClient follows allowlisted regional cell_url on 503 PERP_UNAVAILABLE", async () => {
  const cellOrigin = "https://staging-eu-west-1-polymarket.executor.kairos.trade";
  const { impl: fetch, calls } = fakeFetch([
    (c) => c.url.startsWith("https://staging-execution.kairos.trade/perps/account")
      ? [503, {
          error: "venue served by regional cell",
          code: "PERP_UNAVAILABLE",
          error_details: { code: "PERP_UNAVAILABLE", details: `cell_url=${cellOrigin}` },
        }]
      : undefined,
    (c) => c.url.startsWith(`${cellOrigin}/perps/account`)
      ? [200, { venue: "polymarket_perps", account: "0", equity: "100", available: "90", risk: "healthy" }]
      : undefined,
  ]);
  const sdk = createKairos({
    perps: {
      environment: "staging",
      auth: { apiKey: { clientId: "c", apiKey: "k", apiSecret: "s" } },
    },
    fetch,
  });
  const account = await sdk.perps.account("polymarket_perps");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://staging-execution.kairos.trade/perps/account?venue=polymarket_perps");
  assert.equal(calls[1].url, `${cellOrigin}/perps/account?venue=polymarket_perps`);
  assert.equal(account?.equity, "100");
});

test("PerpsClient allows custom host cell_url only when explicitly listed in trustedCellOrigins", async () => {
  const { impl: fetch, calls } = fakeFetch([
    (c) => c.url.startsWith("https://exec.custom.example/perps/account")
      ? [503, {
          error: "venue served by regional cell",
          code: "PERP_UNAVAILABLE",
          error_details: { code: "PERP_UNAVAILABLE", details: "cell_url=https://cell-eu.custom.example" },
        }]
      : undefined,
    (c) => c.url.startsWith("https://cell-eu.custom.example/perps/account")
      ? [200, { venue: "polymarket_perps", account: "0", equity: "50", available: "50", risk: "healthy" }]
      : undefined,
  ]);
  const sdk = createKairos({
    perps: {
      executionUrl: "https://exec.custom.example",
      trustedCellOrigins: ["https://cell-eu.custom.example"],
      auth: { apiKey: { clientId: "c", apiKey: "k", apiSecret: "s" } },
    },
    fetch,
  });
  const account = await sdk.perps.account("polymarket_perps");
  assert.equal(calls.length, 2);
  assert.equal(account?.equity, "50");
});

for (const [label, executionUrl, cellUrl] of [
  ["public-suffix lookalike", "https://app.co.uk", "https://evil.co.uk"],
  ["port change", "https://staging-execution.kairos.trade", "https://staging-eu-west-1-polymarket.executor.kairos.trade:8443"],
  ["scheme change", "https://staging-execution.kairos.trade", "http://staging-eu-west-1-polymarket.executor.kairos.trade"],
  ["cross-environment hop (staging to production)", "https://staging-execution.kairos.trade", "https://eu-west-1-polymarket.executor.kairos.trade"],
  ["custom host without allowlist", "https://exec.kairos.example", "https://cell-eu.kairos.example"],
] as const) {
  test(`PerpsClient refuses cell_url on ${label}`, async () => {
    const { impl: fetch, calls } = fakeFetch([
      () => [503, {
        error: "venue served by regional cell",
        code: "PERP_UNAVAILABLE",
        error_details: { code: "PERP_UNAVAILABLE", details: `cell_url=${cellUrl}` },
      }],
    ]);
    const sdk = createKairos({
      perps: {
        executionUrl,
        auth: { apiKey: { clientId: "c", apiKey: "k", apiSecret: "s" } },
      },
      fetch,
    });
    await assert.rejects(() => sdk.perps.account("polymarket_perps"), /PERP_UNAVAILABLE|venue served/);
    assert.equal(calls.length, 1);
  });
}

const CELL = "https://staging-eu-west-1-polymarket.executor.kairos.trade";
const cellUnavailable = (cellUrl: string) => [503, {
  error: "Exchange 'polymarket' executes on its regional cell",
  code: "CELL_UNAVAILABLE",
  error_details: { code: "CELL_UNAVAILABLE", details: `exchange_id=polymarket owner=${cellUrl} cell_url=${cellUrl}` },
}] as [number, unknown];
const executionSdk = (fetch: ReturnType<typeof fakeFetch>["impl"], baseUrl = "https://staging-execution.kairos.trade") =>
  createKairos({ execution: { baseUrl, auth: { apiKey: { clientId: "c", apiKey: "k", apiSecret: "s" } } }, fetch });

test("ExecutionClient sends a combo call once more to the allowlisted cell named by 503 CELL_UNAVAILABLE", async () => {
  const { impl: fetch, calls } = fakeFetch([
    (c) => c.url.startsWith("https://staging-execution.kairos.trade/") ? cellUnavailable(CELL) : undefined,
    (c) => c.url === `${CELL}/combo/positions` ? [200, { combos: [] }] : undefined,
    (c) => c.url === `${CELL}/combo/cash-out-quote` ? [200, { rfqId: "r", proceedsE6: "1" }] : undefined,
  ]);
  const sdk = executionSdk(fetch);
  assert.deepEqual(await sdk.execution.comboPositions(), { combos: [] });
  await sdk.execution.comboCashOutQuote({ legPositionIds: ["1", "2"], shares: 3 });
  assert.deepEqual(calls.map((c) => c.url), [
    "https://staging-execution.kairos.trade/combo/positions",
    `${CELL}/combo/positions`,
    "https://staging-execution.kairos.trade/combo/cash-out-quote",
    `${CELL}/combo/cash-out-quote`,
  ]);
  assert.deepEqual(calls[3].body, { legPositionIds: ["1", "2"], shares: 3 });
  assert.equal(new Headers(calls[1].headers).get("x-client-id"), "c");
});

for (const [label, baseUrl, cellUrl] of [
  ["cross-environment hop (staging to production)", "https://staging-execution.kairos.trade", "https://eu-west-1-polymarket.executor.kairos.trade"],
  ["scheme change", "https://staging-execution.kairos.trade", "http://staging-eu-west-1-polymarket.executor.kairos.trade"],
  ["custom host without allowlist", "https://exec.kairos.example", "https://cell-eu.kairos.example"],
] as const) {
  test(`ExecutionClient refuses CELL_UNAVAILABLE cell_url on ${label}`, async () => {
    const { impl: fetch, calls } = fakeFetch([() => cellUnavailable(cellUrl)]);
    await assert.rejects(() => executionSdk(fetch, baseUrl).execution.comboPositions(), /regional cell/);
    assert.equal(calls.length, 1);
  });
}

test("ExecutionClient follows a cell once, and never on another 503", async () => {
  const loop = fakeFetch([() => cellUnavailable(CELL)]);
  await assert.rejects(() => executionSdk(loop.impl).execution.comboPositions(), /regional cell/);
  assert.equal(loop.calls.length, 2, "the cell's own CELL_UNAVAILABLE is not followed again");
  const other = fakeFetch([() => [503, { code: "SERVICE_UNAVAILABLE", error_details: { code: "SERVICE_UNAVAILABLE", details: `cell_url=${CELL}` } }]]);
  await assert.rejects(() => executionSdk(other.impl).execution.comboPositions());
  assert.equal(other.calls.length, 1);
});
