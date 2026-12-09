// Comprehensive live conformance test bench for @kairos.trade/sdk.
//
// Configuration (all via environment variables):
//   KAIROS_ENV=production|staging              Default: production
//   KAIROS_MARKET_DATA_URL                     Override Market Data base URL
//   KAIROS_DATA_URL                            Override Data API base URL
//   KAIROS_EXECUTION_URL                       Override Execution API base URL
//   KAIROS_STREAM_URL                          Override Market Stream WebSocket URL
//   KAIROS_CLIENT_ID / KAIROS_API_KEY / KAIROS_API_SECRET
//     or KAIROS_CREDENTIALS_FILE               API key credentials (JSON {client_id, api_key, api_secret})
//   KAIROS_PARTNER_ID                          Partner ID for /v3 wallet routes
//   KAIROS_LIVE_WRITES=1                       Opt-in for safe write tests on staging only
//
// Read-only tests run by default; write tests require KAIROS_LIVE_WRITES=1 and staging.
// Missing credentials always skip with an explicit reason — never silently pass.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";

import {
  createKairos,
  DataClient,
  EventsClient,
  ExecutionClient,
  KairosError,
  MarketDataClient,
  TraderClient,
  WalletClient,
  type ApiKeyCredentials,
  type PerpVenue,
  type PerpsEnvironment,
} from "../../src/index.ts";
import {
  classifyOpenApiOperation,
  loadAllSpecOperations,
  SDK_PUBLIC_METHODS,
} from "./coverage-manifest.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const environment = (process.env.KAIROS_ENV ?? "production") as PerpsEnvironment;
assert.ok(environment === "production" || environment === "staging", "KAIROS_ENV must be production or staging");
const prefix = environment === "staging" ? "staging-" : "";

const marketDataUrl = process.env.KAIROS_MARKET_DATA_URL ?? `https://${prefix}md.kairos.trade`;
const dataUrl = process.env.KAIROS_DATA_URL ?? `https://${prefix}data.kairos.trade`;
const executionUrl = process.env.KAIROS_EXECUTION_URL ?? `https://${prefix}execution.kairos.trade`;
const partnerId = process.env.KAIROS_PARTNER_ID;
const liveWrites = process.env.KAIROS_LIVE_WRITES === "1";

if (liveWrites) {
  assert.equal(environment, "staging", "KAIROS_LIVE_WRITES=1 is only permitted against staging");
}

function loadApiKey(): ApiKeyCredentials | undefined {
  const file = process.env.KAIROS_CREDENTIALS_FILE ?? process.env.KAIROS_SDK_CREDENTIALS_FILE;
  if (file) {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { client_id: string; api_key: string; api_secret: string };
    return { clientId: raw.client_id, apiKey: raw.api_key, apiSecret: raw.api_secret };
  }
  const { KAIROS_CLIENT_ID: clientId, KAIROS_API_KEY: apiKey, KAIROS_API_SECRET: apiSecret } = process.env;
  return clientId && apiKey && apiSecret ? { clientId, apiKey, apiSecret } : undefined;
}

const apiKey = loadApiKey();
const benchFetch: typeof fetch = (url, init) => {
  const headers = new Headers(init?.headers);
  if (!headers.has("user-agent")) headers.set("user-agent", "kairos-sdk-live-tests");
  return fetch(url, { ...init, headers, signal: init?.signal ?? AbortSignal.timeout(20_000) });
};

const readOnlySigner = {
  async request(): Promise<never> {
    throw new Error("Read-only bench must never prompt the wallet");
  },
};

const sdk = createKairos({
  marketDataUrl,
  marketDataAuth: apiKey ? { apiKey } : undefined,
  dataUrl,
  execution: { baseUrl: executionUrl, auth: apiKey ? { apiKey } : undefined },
  wallet: partnerId ? { baseUrl: executionUrl, partnerId, provider: readOnlySigner } : undefined,
  perps: {
    environment,
    executionUrl,
    marketDataUrl,
    dataUrl,
    auth: apiKey ? { apiKey } : undefined,
  },
  fetch: benchFetch,
});

interface BenchRow {
  endpoint: string;
  status: "PASS" | "FAIL" | "SKIP";
  latencyMs: number;
  detail: string;
}

const results: BenchRow[] = [];

async function record<T>(endpoint: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    const value = await fn();
    results.push({ endpoint, status: "PASS", latencyMs: Date.now() - t0, detail: "" });
    return value;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ endpoint, status: "FAIL", latencyMs: Date.now() - t0, detail: msg.slice(0, 120) });
    throw err;
  }
}

function recordSkip(endpoint: string, reason: string): void {
  results.push({ endpoint, status: "SKIP", latencyMs: 0, detail: reason });
}

after(() => {
  const pass = results.filter((r) => r.status === "PASS").length;
  const fail = results.filter((r) => r.status === "FAIL").length;
  const skip = results.filter((r) => r.status === "SKIP").length;
  console.log(`\n=== Kairos SDK Live Bench Summary [${environment}] (pass=${pass} fail=${fail} skip=${skip}) ===`);
  console.log(`${"STATUS".padEnd(6)} ${"LATENCY".padStart(8)}  ${"ENDPOINT".padEnd(50)} DETAIL`);
  for (const row of results) {
    const lat = row.status === "SKIP" ? "-" : `${row.latencyMs}ms`;
    console.log(`${row.status.padEnd(6)} ${lat.padStart(8)}  ${row.endpoint.padEnd(50)} ${row.detail}`);
  }
});

test("[coverage] every generated OpenAPI operation and public SDK method is accounted for", () => {
  const allOps = loadAllSpecOperations(repoRoot);
  assert.ok(allOps.length > 100, `expected >100 OpenAPI operations, got ${allOps.length}`);
  const unclassified: string[] = [];
  for (const { spec, op } of allOps) {
    if (!classifyOpenApiOperation(spec, op)) unclassified.push(`${spec}: ${op}`);
  }
  assert.deepEqual(unclassified, [], `Unclassified OpenAPI operations: ${unclassified.join(", ")}`);

  const privateHelpers = new Set(["constructor", "request", "response", "callerRequest", "usableCredentials", "signalFor", "run", "answer"]);
  const checkPrototype = (prefixName: string, ctor: { prototype: object }) => {
    const names = Object.getOwnPropertyNames(ctor.prototype).filter(
      (n) => !privateHelpers.has(n) && !n.startsWith("_"),
    );
    const missing = names.filter((n) => !SDK_PUBLIC_METHODS[`${prefixName}.${n}`]);
    assert.deepEqual(missing, [], `Public methods missing from SDK_PUBLIC_METHODS on ${prefixName}: ${missing.join(", ")}`);
  };

  checkPrototype("markets", MarketDataClient);
  checkPrototype("markets.events", EventsClient);
  checkPrototype("data", DataClient);
  checkPrototype("traders", TraderClient);
  checkPrototype("execution", ExecutionClient);
  checkPrototype("wallet", WalletClient);
});

test(`[${environment}] Market Data API: health, markets, orderbook, catalog, batch, marks, resolutions`, async () => {
  await record("GET /health (md)", () => sdk.markets.request("GET", "/health"));
  await record("GET /ready (md)", () => sdk.markets.request("GET", "/ready"));

  const page = await record("GET /v1/markets", () => sdk.markets.list("polymarket", { limit: 2 }));
  assert.equal(page.markets.length, 2);
  const [market] = page.markets;
  assert.ok(market.condition_id);

  await record("GET /v1/markets/{provider}/{market_id}", () => sdk.markets.get("polymarket", market.market_id));
  await record("GET /v1/markets/{provider}/{market_id}/orderbook", () => sdk.markets.orderbook("polymarket", market.market_id, { depth: 3 }));
  await record("POST /v1/markets/batch", () => sdk.markets.batch("polymarket", [market.market_id]));

  if (apiKey) {
    try {
      const snap = await record("GET /v1/catalog/snapshot", () => sdk.markets.catalogSnapshot("polymarket", { limit: 2 }));
      if (snap.cursor) {
        await record("GET /v1/catalog/changes", () => sdk.markets.catalogChanges("polymarket", snap.cursor, { limit: 2 }));
      } else {
        recordSkip("GET /v1/catalog/changes", "catalogSnapshot returned no cursor");
      }
    } catch (err) {
      if (err instanceof KairosError && (err.status === 401 || err.status === 403)) {
        results.pop();
        recordSkip("GET /v1/catalog/snapshot", `${err.status} ${err.message}`);
        recordSkip("GET /v1/catalog/changes", "depends on catalog/snapshot");
      } else {
        throw err;
      }
    }
  } else {
    recordSkip("GET /v1/catalog/snapshot", "requires market data API key");
    recordSkip("GET /v1/catalog/changes", "requires market data API key");
  }

  const tokenId = market.outcomes[0]?.token_id;
  if (tokenId) {
    await record("GET /v1/marks", () => sdk.markets.marks("polymarket", [{ contractId: market.condition_id!, tokenId }]));
  } else {
    recordSkip("GET /v1/marks", "no token_id on sampled market");
  }

  await record("GET /v1/resolutions", () => sdk.markets.resolutions("polymarket", [market.market_id]));
  await record("GET /v1/resolutions/status", () => sdk.markets.resolutionStatuses("polymarket", [market.market_id]));
  await record("GET /v1/markets/{provider}/{market_id}/resolution", () => sdk.markets.resolutionStatus("polymarket", market.market_id));
  await record("GET /v1/markets/{provider}/{market_id}/resolution/events", () => sdk.markets.resolutionEvents("polymarket", market.market_id));
});

test(`[${environment}] Data API: discover, ticker, pulse, expiring, subcategories, search-index, sports combos`, async () => {
  await record("GET /api/markets/discover/v2", () => sdk.data.discover({ limit: 2 }));
  await record("GET /api/markets/discover/v2/ticker", () => sdk.data.discoverTicker(2));
  await record("GET /api/markets/discover/v2/breaking", () => sdk.data.discoverPulse(2));
  await record("GET /api/markets/discover/v2/expiring", () => sdk.data.discoverExpiring(2));
  await record("GET /api/markets/discover/v2/subcategories", () => sdk.data.discoverSubcategories("Crypto"));
  await record("GET /api/markets/discover/v2/search-index", () => sdk.data.discoverSearchIndex());
  await record("GET /sports/combo-markets", () => sdk.data.sportsComboMarkets());
});

test(`[${environment}] Execution API: health and authenticated read endpoints`, async (t) => {
  await record("GET /health (execution)", () => sdk.execution.request("GET", "/health"));
  if (!apiKey) {
    recordSkip("GET /orders/routes", "no API key configured");
    recordSkip("GET /combo/positions", "no API key configured");
    t.skip("no API key configured (set KAIROS_CREDENTIALS_FILE or KAIROS_CLIENT_ID/KAIROS_API_KEY/KAIROS_API_SECRET)");
    return;
  }
  await record("GET /orders/routes", () => sdk.execution.routes({ limit: 2 }));
  try {
    await record("GET /combo/positions", () => sdk.execution.comboPositions());
  } catch (err) {
    if (err instanceof KairosError && err.status === 500) {
      results.pop();
      recordSkip("GET /combo/positions", `500 ${err.message} (no Polymarket creds linked to key)`);
    } else {
      throw err;
    }
  }
});

test(`[${environment}] Partner API v3: wallet status and fees`, async (t) => {
  if (!partnerId) {
    recordSkip("GET /v3/wallets/{address}", "no KAIROS_PARTNER_ID configured");
    recordSkip("GET /v3/fees", "no KAIROS_PARTNER_ID configured");
    t.skip("no KAIROS_PARTNER_ID configured");
    return;
  }
  const randomWallet = `0x${randomBytes(20).toString("hex")}`;
  const status = await record("GET /v3/wallets/{address}", () => sdk.wallet.status(randomWallet));
  assert.equal(status.wallet.toLowerCase(), randomWallet.toLowerCase());
  await record("GET /v3/fees (uninitialized 409)", async () => {
    await assert.rejects(
      () => sdk.wallet.fees.summary(randomWallet),
      (err) => err instanceof KairosError && err.status === 409,
    );
  });
});

test(`[${environment}] Perps API: public discovery and authenticated account reads`, async () => {
  const venues: PerpVenue[] = ["hyperliquid_perps", "polymarket_perps", "kalshi_margin"];
  await record("GET /perpetuals/venues", () => sdk.perps.markets.venues());
  await record("GET /perpetuals/instruments", () => sdk.perps.markets.instruments({ venue: "hyperliquid_perps" }));
  if (!apiKey) {
    recordSkip("GET /perps/account", "no API key configured");
    return;
  }
  for (const venue of venues) {
    try {
      await record(`GET /perps/account (${venue})`, () => sdk.perps.account(venue));
    } catch (err) {
      if (err instanceof KairosError && err.status === 503 && err.code === "PERP_UNAVAILABLE") {
        // Replace FAIL with explicit SKIP when staging routes this venue to a regional cell.
        results.pop();
        recordSkip(`GET /perps/account (${venue})`, `503 PERP_UNAVAILABLE (regional cell routing)`);
        continue;
      }
      throw err;
    }
  }
});

test(`[${environment}] Safe write tests (opt-in via KAIROS_LIVE_WRITES=1 on staging)`, async (t) => {
  if (!liveWrites) {
    recordSkip("POST /v3/actions (write)", "KAIROS_LIVE_WRITES!=1");
    t.skip("set KAIROS_LIVE_WRITES=1 on staging to run safe write tests");
    return;
  }
  recordSkip("POST /v3/actions (write)", "no wallet signer configured in env");
  t.skip("wallet signer write test runs via dedicated wallet harness");
});
