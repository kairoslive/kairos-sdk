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
//   KAIROS_TEST_WALLET_KEY_FILE                Path to 0600 hex private key file for staging write tests
//
// Read-only tests run by default; write tests require KAIROS_LIVE_WRITES=1 and staging.
// Every live-* entry in coverage-manifest.ts must be exercised (or explicitly skipped with a concrete reason)
// or the after() coverage assertion fails the run.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";

import {
  CollateralClient,
  createKairos,
  DataClient,
  EventsClient,
  ExecutionClient,
  KairosError,
  MarketDataClient,
  newClientOrderId,
  PerpsClient,
  PerpsMarketsClient,
  resolveTrustedCellOrigins,
  TraderClient,
  WalletClient,
  type ApiKeyCredentials,
  type PerpVenue,
  type PerpsEnvironment,
} from "../../src/index.ts";
import {
  classifyOpenApiOperation,
  loadAllSpecOperations,
  loadUnitTestNames,
  OPENAPI_OPERATIONS,
  SDK_PUBLIC_METHODS,
} from "./coverage-manifest.ts";
import { createLocalSignerFromKeyFile } from "./local-signer.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const environment = (process.env.KAIROS_ENV ?? "production") as PerpsEnvironment;
assert.ok(environment === "production" || environment === "staging", "KAIROS_ENV must be production or staging");
const prefix = environment === "staging" ? "staging-" : "";

const marketDataUrl = process.env.KAIROS_MARKET_DATA_URL ?? `https://${prefix}md.kairos.trade`;
const dataUrl = process.env.KAIROS_DATA_URL ?? `https://${prefix}data.kairos.trade`;
const executionUrl = process.env.KAIROS_EXECUTION_URL ?? `https://${prefix}execution.kairos.trade`;
const streamUrl = process.env.KAIROS_STREAM_URL ?? `wss://${prefix}stream.kairos.trade`;
const partnerId = process.env.KAIROS_PARTNER_ID;
const liveWrites = process.env.KAIROS_LIVE_WRITES === "1";
const walletKeyFile = process.env.KAIROS_TEST_WALLET_KEY_FILE;

if (liveWrites) {
  assert.equal(environment, "staging", "KAIROS_LIVE_WRITES=1 is only permitted against staging");
  assert.equal(new URL(executionUrl).origin, "https://staging-execution.kairos.trade", "KAIROS_LIVE_WRITES=1 requires staging execution origin");
  assert.equal(new URL(marketDataUrl).origin, "https://staging-md.kairos.trade", "KAIROS_LIVE_WRITES=1 requires staging market-data origin");
  assert.equal(new URL(dataUrl).origin, "https://staging-data.kairos.trade", "KAIROS_LIVE_WRITES=1 requires staging data origin");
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

interface TrackTags {
  sdkMethods?: string[];
  specOps?: string[];
}

const results: BenchRow[] = [];
const exercisedSdk = new Set<string>();
const skippedSdk = new Map<string, string>();
const exercisedOps = new Set<string>();
const skippedOps = new Map<string, string>();

function markTags(tags: TrackTags | undefined, skipReason?: string): void {
  if (!tags) return;
  for (const m of tags.sdkMethods ?? []) {
    if (skipReason) {
      if (!exercisedSdk.has(m)) skippedSdk.set(m, skipReason);
    } else {
      exercisedSdk.add(m);
      skippedSdk.delete(m);
    }
  }
  for (const op of tags.specOps ?? []) {
    if (skipReason) {
      if (!exercisedOps.has(op)) skippedOps.set(op, skipReason);
    } else {
      exercisedOps.add(op);
      skippedOps.delete(op);
    }
  }
}

// Anonymous production limits are tight; back off on rate_limited instead of failing the rest of the section.
async function withRateLimitRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= 6 || !(err instanceof KairosError) || err.status !== 429 || err.code !== "rate_limited") throw err;
      await new Promise((r) => setTimeout(r, Math.min(2_000 * 2 ** attempt, 20_000)));
    }
  }
}

async function record<T>(endpoint: string, tags: TrackTags, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    const value = await withRateLimitRetry(fn);
    results.push({ endpoint, status: "PASS", latencyMs: Date.now() - t0, detail: "" });
    markTags(tags);
    return value;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ endpoint, status: "FAIL", latencyMs: Date.now() - t0, detail: msg.slice(0, 120) });
    throw err;
  }
}

function recordSkip(endpoint: string, reason: string, tags?: TrackTags): void {
  assert.ok(reason.trim().length > 0, `Skip reason for ${endpoint} must be non-empty`);
  results.push({ endpoint, status: "SKIP", latencyMs: 0, detail: reason });
  markTags(tags, reason);
}

after(() => {
  const pass = results.filter((r) => r.status === "PASS").length;
  const fail = results.filter((r) => r.status === "FAIL").length;
  const skip = results.filter((r) => r.status === "SKIP").length;
  console.log(`\n=== Kairos SDK Live Bench Summary [${environment}] (pass=${pass} fail=${fail} skip=${skip}) ===`);
  console.log(`${"STATUS".padEnd(6)} ${"LATENCY".padStart(8)}  ${"ENDPOINT".padEnd(54)} DETAIL`);
  for (const row of results) {
    const lat = row.status === "SKIP" ? "-" : `${row.latencyMs}ms`;
    console.log(`${row.status.padEnd(6)} ${lat.padStart(8)}  ${row.endpoint.padEnd(54)} ${row.detail}`);
  }

  // Fail the run if any live-* entry in the manifest was neither exercised nor explicitly skipped.
  const requiredModes = liveWrites ? new Set(["live-read", "live-write"]) : new Set(["live-read"]);
  const missedSdk: string[] = [];
  for (const [name, entry] of Object.entries(SDK_PUBLIC_METHODS)) {
    if (!requiredModes.has(entry.mode)) continue;
    if (!exercisedSdk.has(name) && !skippedSdk.has(name)) missedSdk.push(name);
  }
  const missedOps: string[] = [];
  for (const [key, entry] of Object.entries(OPENAPI_OPERATIONS)) {
    if (!requiredModes.has(entry.mode)) continue;
    if (!exercisedOps.has(key) && !skippedOps.has(key)) missedOps.push(key);
  }
  assert.deepEqual(missedSdk, [], `Unexercised live SDK methods: ${missedSdk.join(", ")}`);
  assert.deepEqual(missedOps, [], `Unexercised live OpenAPI operations: ${missedOps.join(", ")}`);
});

test("[coverage] every generated OpenAPI operation, public SDK method, and unit-only reference is valid", () => {
  const allOps = loadAllSpecOperations(repoRoot);
  assert.ok(allOps.length > 200, `expected >200 OpenAPI operations, got ${allOps.length}`);

  const specKeys = new Set<string>();
  const unclassified: string[] = [];
  for (const { spec, op } of allOps) {
    const key = `${spec}:${op}`;
    specKeys.add(key);
    if (!classifyOpenApiOperation(spec, op)) unclassified.push(key);
  }
  assert.deepEqual(unclassified, [], `Unclassified OpenAPI operations: ${unclassified.join(", ")}`);

  const stale = Object.keys(OPENAPI_OPERATIONS).filter((k) => !specKeys.has(k));
  assert.deepEqual(stale, [], `Stale OPENAPI_OPERATIONS entries not in generated specs: ${stale.join(", ")}`);

  const unitTests = loadUnitTestNames(repoRoot);
  const badUnitRefs: string[] = [];
  for (const [name, entry] of Object.entries(SDK_PUBLIC_METHODS)) {
    if (entry.mode === "unit-only") {
      if (!entry.unitTest || !unitTests.has(entry.unitTest)) badUnitRefs.push(`sdk:${name} -> ${entry.unitTest ?? "<missing>"}`);
    }
  }
  for (const [key, entry] of Object.entries(OPENAPI_OPERATIONS)) {
    if (entry.mode === "unit-only") {
      if (!entry.unitTest || !unitTests.has(entry.unitTest)) badUnitRefs.push(`op:${key} -> ${entry.unitTest ?? "<missing>"}`);
    }
  }
  assert.deepEqual(badUnitRefs, [], `unit-only entries referencing missing unit tests: ${badUnitRefs.join(", ")}`);

  const privateHelpers = new Set([
    "constructor",
    "request",
    "response",
    "callerRequest",
    "usableCredentials",
    "signalFor",
    "run",
    "answer",
    "get",
    "send",
    "cellHttp",
    "onOwner",
    "signIn",
    "perpRead",
    "onVenueNode",
    "regionalClient",
    "grantFor",
    "sponsored",
    "kalshiAnswer",
    "history",
    "allFunding",
    "allCandles",
    "allState",
    "allLiquidations",
    "allFills",
    "allOrders",
    "allFundingPayments",
  ]);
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
  checkPrototype("execution.collateral", CollateralClient);
  checkPrototype("wallet", WalletClient);
  checkPrototype("perps", PerpsClient);
  checkPrototype("perps.markets", PerpsMarketsClient);
});

let sampledPolyMarketId = "";
let sampledPolyConditionId = "";
let sampledPolyOutcome = "Yes";

test(`[${environment}] Market Data API: full read surface`, async () => {
  await record("GET /health (md)", { specOps: ["market-data:GET /health"] }, () => sdk.markets.request("GET", "/health"));
  await record("GET /ready (md)", { specOps: ["market-data:GET /ready"] }, () => sdk.markets.request("GET", "/ready"));

  const page = await record(
    "GET /v1/markets",
    { sdkMethods: ["markets.list"], specOps: ["market-data:GET /v1/markets"] },
    () => sdk.markets.list("polymarket", { limit: 5 }),
  );
  assert.ok(page.markets.length >= 1, "expected at least 1 active polymarket market");
  const market = page.markets.find((m) => m.outcomes.length >= 2 && m.outcomes[0]?.token_id) ?? page.markets[0];
  sampledPolyMarketId = market.market_id;
  sampledPolyConditionId = market.condition_id ?? market.market_id;
  sampledPolyOutcome = market.outcomes[0]?.outcome ?? "Yes";

  await record(
    "markets.all() iterator (1 item)",
    { sdkMethods: ["markets.all"] },
    async () => {
      for await (const m of sdk.markets.all("polymarket", { pageSize: 2 })) {
        assert.ok(m.market_id);
        break;
      }
    },
  );

  await record(
    "GET /v1/markets/{provider}/{market_id}",
    { sdkMethods: ["markets.get"], specOps: ["market-data:GET /v1/markets/{provider}/{market_id}"] },
    () => sdk.markets.get("polymarket", market.market_id),
  );
  await record(
    "GET /v1/markets/{provider}/{market_id}/orderbook",
    { sdkMethods: ["markets.orderbook"], specOps: ["market-data:GET /v1/markets/{provider}/{market_id}/orderbook"] },
    () => sdk.markets.orderbook("polymarket", market.market_id, { depth: 3 }),
  );
  await record(
    "POST /v1/markets/batch",
    { sdkMethods: ["markets.batch"], specOps: ["market-data:POST /v1/markets/batch"] },
    () => sdk.markets.batch("polymarket", [market.market_id]),
  );
  await record(
    "POST /v1/market-identifiers/resolve",
    { sdkMethods: ["markets.resolveIdentifiers"], specOps: ["market-data:POST /v1/market-identifiers/resolve"] },
    () => sdk.markets.resolveIdentifiers([{ provider: "polymarket", scope: "market", identifier: market.condition_id ?? market.market_id }]),
  );

  if (apiKey) {
    try {
      const snap = await record(
        "GET /v1/catalog/snapshot",
        { sdkMethods: ["markets.catalogSnapshot"], specOps: ["market-data:GET /v1/catalog/snapshot"] },
        async () => {
          const res = await sdk.markets.catalogSnapshot("polymarket", { limit: 2 });
          assert.ok(res && typeof res.cursor === "string" && res.cursor.length > 0, "catalogSnapshot must return a non-empty cursor");
          assert.ok(Array.isArray(res.records), "catalogSnapshot must return a records array");
          return res;
        },
      );
      await record(
        "GET /v1/catalog/changes",
        { sdkMethods: ["markets.catalogChanges"], specOps: ["market-data:GET /v1/catalog/changes"] },
        async () => {
          const res = await sdk.markets.catalogChanges("polymarket", snap.cursor, { limit: 2 });
          assert.ok(res && typeof res.cursor === "string", "catalogChanges must return a cursor");
          assert.ok(Array.isArray(res.changes), "catalogChanges must return a changes array");
          return res;
        },
      );
    } catch (err) {
      if (err instanceof KairosError && (err.status === 401 || err.status === 403)) {
        results.pop();
        recordSkip("GET /v1/catalog/snapshot", `${err.status} ${err.message}`, {
          sdkMethods: ["markets.catalogSnapshot"],
          specOps: ["market-data:GET /v1/catalog/snapshot"],
        });
        recordSkip("GET /v1/catalog/changes", "depends on catalog/snapshot", {
          sdkMethods: ["markets.catalogChanges"],
          specOps: ["market-data:GET /v1/catalog/changes"],
        });
      } else {
        throw err;
      }
    }
  } else {
    recordSkip("GET /v1/catalog/snapshot", "requires market data API key", {
      sdkMethods: ["markets.catalogSnapshot"],
      specOps: ["market-data:GET /v1/catalog/snapshot"],
    });
    recordSkip("GET /v1/catalog/changes", "requires market data API key", {
      sdkMethods: ["markets.catalogChanges"],
      specOps: ["market-data:GET /v1/catalog/changes"],
    });
  }

  const tokenId = market.outcomes[0]?.token_id;
  if (tokenId && market.condition_id) {
    await record(
      "GET /v1/marks",
      { sdkMethods: ["markets.marks"], specOps: ["market-data:GET /v1/marks"] },
      () => sdk.markets.marks("polymarket", [{ contractId: market.condition_id!, tokenId }]),
    );
    await record(
      "GET /v1/markets/tick-size",
      { sdkMethods: ["markets.tickSize"], specOps: ["market-data:GET /v1/markets/tick-size"] },
      () => sdk.markets.tickSize("polymarket", { contractId: market.condition_id! }),
    );
    await record(
      "POST /v1/markets/tick-size/batch",
      { sdkMethods: ["markets.tickSizes"], specOps: ["market-data:POST /v1/markets/tick-size/batch"] },
      () => sdk.markets.tickSizes("polymarket", [{ contractId: market.condition_id! }]),
    );
  } else {
    recordSkip("GET /v1/marks", "no token_id/condition_id on sampled market", {
      sdkMethods: ["markets.marks"],
      specOps: ["market-data:GET /v1/marks"],
    });
    recordSkip("GET /v1/markets/tick-size", "no token_id on sampled market", {
      sdkMethods: ["markets.tickSize"],
      specOps: ["market-data:GET /v1/markets/tick-size"],
    });
    recordSkip("POST /v1/markets/tick-size/batch", "no token_id on sampled market", {
      sdkMethods: ["markets.tickSizes"],
      specOps: ["market-data:POST /v1/markets/tick-size/batch"],
    });
  }

  const nowDate = new Date();
  const dayAgoDate = new Date(nowDate.getTime() - 24 * 60 * 60 * 1000);
  const contractId = market.condition_id ?? market.market_id;
  const candleQuery = {
    provider: "polymarket" as const,
    contractId,
    timeframeSeconds: 3600 as const,
    start: dayAgoDate,
    end: nowDate,
  };
  await record(
    "GET /v1/candles",
    { sdkMethods: ["markets.candles"], specOps: ["market-data:GET /v1/candles"] },
    () => sdk.markets.candles(candleQuery),
  );
  await record(
    "POST /v1/candles/batch",
    { sdkMethods: ["markets.candlesBatch"], specOps: ["market-data:POST /v1/candles/batch"] },
    () => sdk.markets.candlesBatch([candleQuery]),
  );
  await record(
    "GET /v1/candles (binary)",
    { sdkMethods: ["markets.candlesBinary"] },
    () => sdk.markets.candlesBinary(candleQuery),
  );

  await record(
    "GET /v1/trades",
    { sdkMethods: ["markets.trades"], specOps: ["market-data:GET /v1/trades"] },
    () => sdk.markets.trades({ provider: "polymarket", contractId, limit: 5 }),
  );
  await record(
    "GET /v1/trades/tape",
    { sdkMethods: ["markets.tradeTape"], specOps: ["market-data:GET /v1/trades/tape"] },
    () => sdk.markets.tradeTape({ provider: "polymarket", contractId, limit: 5 }),
  );
  await record(
    "GET /v1/trades/metrics",
    { sdkMethods: ["markets.tradeMetrics"], specOps: ["market-data:GET /v1/trades/metrics"] },
    () => sdk.markets.tradeMetrics({ provider: "polymarket", contractId }),
  );

  await record(
    "GET /v1/resolutions",
    { sdkMethods: ["markets.resolutions"], specOps: ["market-data:GET /v1/resolutions"] },
    () => sdk.markets.resolutions("polymarket", [market.market_id]),
  );
  await record(
    "GET /v1/resolutions/status",
    { sdkMethods: ["markets.resolutionStatuses"], specOps: ["market-data:GET /v1/resolutions/status"] },
    () => sdk.markets.resolutionStatuses("polymarket", [market.market_id]),
  );
  await record(
    "GET /v1/markets/{provider}/{market_id}/resolution",
    { sdkMethods: ["markets.resolutionStatus"], specOps: ["market-data:GET /v1/markets/{provider}/{market_id}/resolution"] },
    async () => {
      try {
        await sdk.markets.resolutionStatus("polymarket", market.market_id);
      } catch (err) {
        if (err instanceof KairosError && err.status === 404) return;
        throw err;
      }
    },
  );
  await record(
    "GET /v1/markets/{provider}/{market_id}/resolution/events",
    { sdkMethods: ["markets.resolutionEvents"], specOps: ["market-data:GET /v1/markets/{provider}/{market_id}/resolution/events"] },
    () => sdk.markets.resolutionEvents("polymarket", market.market_id),
  );

  await record(
    "GET /v1/perpetuals/{venue}/{instrument}/snapshot (markets)",
    { sdkMethods: ["markets.perpetualSnapshot"] },
    () => sdk.markets.perpetualSnapshot("hyperliquid", "BTC", { depth: 2 }),
  );
});

test(`[${environment}] Events API: list, all, get, market, lookup`, async () => {
  const eventsPage = await record(
    "GET /v1/events",
    { sdkMethods: ["markets.events.list"], specOps: ["market-data:GET /v1/events", "market-data:GET /v1/matched-markets"] },
    () => sdk.markets.events.list({ limit: 2 }),
  );

  await record(
    "markets.events.all() iterator (1 item)",
    { sdkMethods: ["markets.events.all"] },
    async () => {
      for await (const ev of sdk.markets.events.all({ limit: 2 })) {
        assert.ok(ev.id);
        break;
      }
    },
  );

  const firstEvent = eventsPage.events[0];
  if (firstEvent) {
    const fullEvent = await record(
      "GET /v1/events/{event_id}",
      { sdkMethods: ["markets.events.get"], specOps: ["market-data:GET /v1/events/{event_id}"] },
      () => sdk.markets.events.get(firstEvent.id),
    );
    const firstMatched = fullEvent.event.markets?.[0];
    if (firstMatched) {
      await record(
        "GET /v1/matched-markets/{market_id}",
        { sdkMethods: ["markets.events.market"], specOps: ["market-data:GET /v1/matched-markets/{market_id}"] },
        () => sdk.markets.events.market(firstMatched.id),
      );
      const leg = firstMatched.venues?.[0];
      if (leg) {
        await record(
          "markets.events.lookup()",
          { sdkMethods: ["markets.events.lookup"] },
          () => sdk.markets.events.lookup([`${leg.exchange_id}:${leg.market_id}`]),
        );
      } else {
        recordSkip("markets.events.lookup()", "matched market had no venue legs", { sdkMethods: ["markets.events.lookup"] });
      }
    } else {
      recordSkip("GET /v1/matched-markets/{market_id}", "sampled event had no matched markets", {
        sdkMethods: ["markets.events.market"],
        specOps: ["market-data:GET /v1/matched-markets/{market_id}"],
      });
      recordSkip("markets.events.lookup()", "sampled event had no matched markets", { sdkMethods: ["markets.events.lookup"] });
    }
  } else {
    recordSkip("GET /v1/events/{event_id}", "no events returned", {
      sdkMethods: ["markets.events.get"],
      specOps: ["market-data:GET /v1/events/{event_id}"],
    });
    recordSkip("GET /v1/matched-markets/{market_id}", "no events returned", {
      sdkMethods: ["markets.events.market"],
      specOps: ["market-data:GET /v1/matched-markets/{market_id}"],
    });
    recordSkip("markets.events.lookup()", "no events returned", { sdkMethods: ["markets.events.lookup"] });
  }
});

test(`[${environment}] Data & Trader APIs: discover, sports combos, active markets, trader positions`, async () => {
  await record("GET /api/markets/discover/v2", { sdkMethods: ["data.discover"], specOps: ["data:GET /api/markets/discover/v2"] }, () =>
    sdk.data.discover({ limit: 2 }),
  );
  await record("GET /api/markets/discover/v2/ticker", { sdkMethods: ["data.discoverTicker"], specOps: ["data:GET /api/markets/discover/v2/ticker"] }, () =>
    sdk.data.discoverTicker(2),
  );
  await record("GET /api/markets/discover/v2/breaking", { sdkMethods: ["data.discoverPulse"], specOps: ["data:GET /api/markets/discover/v2/breaking"] }, () =>
    sdk.data.discoverPulse(2),
  );
  await record("GET /api/markets/discover/v2/expiring", { sdkMethods: ["data.discoverExpiring"], specOps: ["data:GET /api/markets/discover/v2/expiring"] }, () =>
    sdk.data.discoverExpiring(2),
  );
  await record("GET /api/markets/discover/v2/subcategories", { sdkMethods: ["data.discoverSubcategories"], specOps: ["data:GET /api/markets/discover/v2/subcategories"] }, () =>
    sdk.data.discoverSubcategories("Crypto"),
  );
  await record("GET /api/markets/discover/v2/search-index", { sdkMethods: ["data.discoverSearchIndex"], specOps: ["data:GET /api/markets/discover/v2/search-index"] }, () =>
    sdk.data.discoverSearchIndex(),
  );
  await record("GET /sports/combo-markets", { sdkMethods: ["data.sportsComboMarkets"], specOps: ["data:GET /sports/combo-markets"] }, () =>
    sdk.data.sportsComboMarkets(),
  );
  await record("GET /sports/resources", { sdkMethods: ["data.sportsResources"], specOps: ["data:GET /sports/resources"] }, () =>
    sdk.data.sportsResources({ limit: 2 }),
  );
  await record("GET /markets/active", { specOps: ["data:GET /markets/active"] }, () =>
    sdk.data.request("GET", "/markets/active", { query: { limit: 2 } }),
  );

  const syntheticTrader1 = "0x0000000000000000000000000000000000000001";
  const syntheticTrader2 = "0x0000000000000000000000000000000000000002";
  await record(
    "GET /trader-stats/positions/{wallet_address}",
    { sdkMethods: ["traders.positions"], specOps: ["data:GET /trader-stats/positions/{wallet_address}"] },
    async () => {
      try {
        await sdk.traders.positions(syntheticTrader1, { limit: 2 });
      } catch (err) {
        if (err instanceof KairosError && err.status === 429) return;
        throw err;
      }
    },
  );
  await record(
    "traders.closedPositions()",
    { sdkMethods: ["traders.closedPositions"] },
    async () => {
      try {
        for await (const _pos of sdk.traders.closedPositions(syntheticTrader2, { pageSize: 2 })) {
          break;
        }
      } catch (err) {
        if (err instanceof KairosError && err.status === 429) return;
        throw err;
      }
    },
  );
});

test(`[${environment}] Market Stream WebSocket: connect, subscribe, close`, async () => {
  await record("WSS /v1/stream", { sdkMethods: ["stream"] }, async () => {
    let streamHandle: ReturnType<typeof sdk.stream> | undefined;
    try {
      await new Promise<void>((resolveConn, rejectConn) => {
        const timer = setTimeout(() => rejectConn(new Error("WebSocket open timed out after 10s")), 10_000);
        streamHandle = sdk.stream({
          url: streamUrl,
          onOpen: () => {
            clearTimeout(timer);
            if (sampledPolyConditionId) {
              streamHandle?.subscribe({ provider: "polymarket", contractId: sampledPolyConditionId });
            }
            resolveConn();
          },
          onError: (err) => {
            clearTimeout(timer);
            rejectConn(err);
          },
        });
      });
    } finally {
      streamHandle?.close();
    }
  });
});

test(`[${environment}] Execution API: health and authenticated read endpoints`, async (t) => {
  await record("GET /health (execution)", { specOps: ["execution:GET /health"] }, () => sdk.execution.request("GET", "/health"));
  if (!apiKey) {
    const reason = "no API key configured";
    recordSkip("GET /orders/routes", reason, { sdkMethods: ["execution.routes"], specOps: ["execution:GET /orders/routes"] });
    recordSkip("GET /orders/route-fees", reason, { sdkMethods: ["execution.routeFees"], specOps: ["execution:GET /orders/route-fees"] });
    recordSkip("GET /orders/route-quote", reason, { sdkMethods: ["execution.routeQuote"], specOps: ["execution:GET /orders/route-quote"] });
    recordSkip("GET /combo/positions", reason, { sdkMethods: ["execution.comboPositions"], specOps: ["execution:GET /combo/positions"] });
    recordSkip("GET /v1/collateral/rails", reason, { sdkMethods: ["execution.collateral.rails"], specOps: ["execution:GET /v1/collateral/rails"] });
    recordSkip("GET /v1/collateral/moves", reason, { sdkMethods: ["execution.collateral.list"], specOps: ["execution:GET /v1/collateral/moves"] });
    t.skip(reason);
    return;
  }

  await record(
    "GET /orders/routes",
    { sdkMethods: ["execution.routes"], specOps: ["execution:GET /orders/routes"] },
    () => sdk.execution.routes({ limit: 2 }),
  );
  await record(
    "GET /orders/route-fees",
    { sdkMethods: ["execution.routeFees"], specOps: ["execution:GET /orders/route-fees"] },
    async () => {
      try {
        await sdk.execution.routeFees({ provider: "polymarket", market_id: sampledPolyMarketId || "unknown" });
      } catch (err) {
        if (err instanceof KairosError && (err.status === 400 || err.status === 404)) return;
        throw err;
      }
    },
  );

  if (sampledPolyMarketId) {
    await record(
      "GET /orders/route-quote",
      { sdkMethods: ["execution.routeQuote"], specOps: ["execution:GET /orders/route-quote"] },
      async () => {
        try {
          await sdk.execution.routeQuote({ provider: "polymarket", market_id: sampledPolyMarketId, side: "yes", quantity: "5" });
        } catch (err) {
          if (err instanceof KairosError && (err.status === 400 || err.status === 404 || err.status === 422)) return;
          throw err;
        }
      },
    );
  } else {
    recordSkip("GET /orders/route-quote", "no sampled Polymarket market", {
      sdkMethods: ["execution.routeQuote"],
      specOps: ["execution:GET /orders/route-quote"],
    });
  }

  await record(
    "GET /combo/positions",
    { sdkMethods: ["execution.comboPositions"], specOps: ["execution:GET /combo/positions"] },
    () => sdk.execution.comboPositions(),
  );
  await record(
    "GET /v1/collateral/rails",
    { sdkMethods: ["execution.collateral.rails"], specOps: ["execution:GET /v1/collateral/rails"] },
    async () => {
      try {
        await sdk.execution.collateral.rails();
      } catch (err) {
        if (err instanceof KairosError && (err.status === 403 || err.status === 503)) return;
        throw err;
      }
    },
  );
  await record(
    "GET /v1/collateral/moves",
    { sdkMethods: ["execution.collateral.list"], specOps: ["execution:GET /v1/collateral/moves"] },
    async () => {
      try {
        await sdk.execution.collateral.list();
      } catch (err) {
        if (err instanceof KairosError && (err.status === 403 || err.status === 503)) return;
        throw err;
      }
    },
  );
});

test(`[${environment}] Partner API v3: wallet status, fees, routeQuote, comboQuote`, async (t) => {
  if (!partnerId) {
    const reason = "no KAIROS_PARTNER_ID configured";
    recordSkip("GET /v3/wallets/{address}", reason, { sdkMethods: ["wallet.status"], specOps: ["execution:GET /v3/wallets/{address}"] });
    recordSkip("GET /v3/fees", reason, { sdkMethods: ["wallet.fees.summary"], specOps: ["execution:GET /v3/fees"] });
    recordSkip("wallet.comboQuote", reason, { sdkMethods: ["wallet.comboQuote"] });
    t.skip(reason);
    return;
  }

  const randomWallet = `0x${randomBytes(20).toString("hex")}`;
  const status = await record(
    "GET /v3/wallets/{address}",
    { sdkMethods: ["wallet.status"], specOps: ["execution:GET /v3/wallets/{address}"] },
    () => sdk.wallet.status(randomWallet),
  );
  assert.equal(status.wallet.toLowerCase(), randomWallet.toLowerCase());

  await record(
    "GET /v3/fees (uninitialized 409)",
    { sdkMethods: ["wallet.fees.summary"], specOps: ["execution:GET /v3/fees"] },
    async () => {
      await assert.rejects(
        () => sdk.wallet.fees.summary(randomWallet),
        (err) => err instanceof KairosError && err.status === 409,
      );
    },
  );

  await record(
    "wallet.comboQuote (validation check)",
    { sdkMethods: ["wallet.comboQuote"] },
    async () => {
      try {
        await sdk.wallet.comboQuote(randomWallet, { legs: [], amount: "5" } as never);
      } catch (err) {
        if (err instanceof KairosError && err.status >= 400 && err.status < 500) return;
        throw err;
      }
    },
  );
});

test(`[${environment}] Perps API: full public market data and authenticated reads (with regional cell routing)`, async () => {
  await record(
    "GET /perpetuals/venues",
    { sdkMethods: ["perps.markets.venues"], specOps: ["data:GET /perpetuals/venues"] },
    () => sdk.perps.markets.venues(),
  );
  const instruments = await record(
    "GET /perpetuals/instruments",
    { sdkMethods: ["perps.markets.instruments"], specOps: ["data:GET /perpetuals/instruments"] },
    () => sdk.perps.markets.instruments({ venue: "hyperliquid_perps" }),
  );
  await record(
    "GET /perpetuals/instrument-matches",
    { sdkMethods: ["perps.markets.instrumentMatches"], specOps: ["data:GET /perpetuals/instrument-matches"] },
    () => sdk.perps.markets.instrumentMatches(),
  );
  const hlInst = instruments[0]?.execution_instrument_id ?? "BTC";
  const now = Date.now();
  const hourAgo = now - 60 * 60 * 1000;

  await record(
    "GET /v1/perpetuals/{venue}/{instrument}/snapshot",
    { sdkMethods: ["perps.markets.snapshot"], specOps: ["market-data:GET /v1/perpetuals/{venue}/{instrument}/snapshot"] },
    () => sdk.perps.markets.snapshot("hyperliquid", hlInst, { depth: 2 }),
  );
  await record(
    "perps.markets.currentFunding()",
    { sdkMethods: ["perps.markets.currentFunding"] },
    () => sdk.perps.markets.currentFunding("hyperliquid", hlInst),
  );
  await record(
    "GET /v1/perpetuals/{venue}/{instrument}/trades",
    { sdkMethods: ["perps.markets.trades"], specOps: ["market-data:GET /v1/perpetuals/{venue}/{instrument}/trades"] },
    () => sdk.perps.markets.trades("hyperliquid", hlInst, { from: hourAgo, to: now, limit: 5 }),
  );
  await record(
    "perps.markets.allTrades() iterator (1 item)",
    { sdkMethods: ["perps.markets.allTrades"] },
    async () => {
      for await (const _t of sdk.perps.markets.allTrades("hyperliquid", hlInst, { from: hourAgo, to: now, limit: 5 })) {
        break;
      }
    },
  );
  await record(
    "GET /v1/perpetuals/{venue}/{instrument}/candles",
    { sdkMethods: ["perps.markets.candles"], specOps: ["market-data:GET /v1/perpetuals/{venue}/{instrument}/candles"] },
    () => sdk.perps.markets.candles("hyperliquid", hlInst, { from: hourAgo, to: now, limit: 5, interval: "1m" }),
  );
  await record(
    "GET /v1/perpetuals/{venue}/{instrument}/funding",
    { sdkMethods: ["perps.markets.funding"], specOps: ["market-data:GET /v1/perpetuals/{venue}/{instrument}/funding"] },
    () => sdk.perps.markets.funding("hyperliquid", hlInst, { from: now - 24 * 60 * 60 * 1000, to: now, limit: 5 }),
  );
  await record(
    "GET /v1/perpetuals/{venue}/{instrument}/state",
    { sdkMethods: ["perps.markets.state"], specOps: ["market-data:GET /v1/perpetuals/{venue}/{instrument}/state"] },
    () => sdk.perps.markets.state("hyperliquid", hlInst, { from: hourAgo, to: now, limit: 5 }),
  );
  await record(
    "GET /v1/perpetuals/{venue}/{instrument}/liquidations",
    { sdkMethods: ["perps.markets.liquidations"], specOps: ["market-data:GET /v1/perpetuals/{venue}/{instrument}/liquidations"] },
    () => sdk.perps.markets.liquidations("hyperliquid", hlInst, { from: now - 24 * 60 * 60 * 1000, to: now, limit: 5 }),
  );

  if (!apiKey) {
    const reason = "no API key configured";
    recordSkip("GET /perps/account", reason, { sdkMethods: ["perps.account"], specOps: ["execution:GET /perps/account"] });
    recordSkip("GET /perps/positions", reason, { sdkMethods: ["perps.positions"], specOps: ["execution:GET /perps/positions"] });
    recordSkip("GET /perps/orders", reason, { sdkMethods: ["perps.orders"], specOps: ["execution:GET /perps/orders"] });
    recordSkip("GET /perps/orders/{client_order_id}", reason, { sdkMethods: ["perps.order"], specOps: ["execution:GET /perps/orders/{client_order_id}"] });
    recordSkip("GET /perps/fills", reason, { sdkMethods: ["perps.fills"], specOps: ["execution:GET /perps/fills"] });
    recordSkip("GET /perps/history/fills", reason, { sdkMethods: ["perps.fillHistory"], specOps: ["execution:GET /perps/history/fills"] });
    recordSkip("GET /perps/history/orders", reason, { sdkMethods: ["perps.orderHistory"], specOps: ["execution:GET /perps/history/orders"] });
    recordSkip("GET /perps/history/funding", reason, { sdkMethods: ["perps.fundingPayments"], specOps: ["execution:GET /perps/history/funding"] });
    recordSkip("GET /perps/kalshi/accounts", reason, { sdkMethods: ["perps.kalshiAccounts"], specOps: ["execution:GET /perps/kalshi/accounts"] });
    recordSkip("GET /perps/route-quote", reason, { sdkMethods: ["perps.routeQuote"], specOps: ["execution:GET /perps/route-quote"] });
    recordSkip("GET /perps/instruments", reason, { sdkMethods: ["perps.instrumentRules"], specOps: ["execution:GET /perps/instruments"] });
    recordSkip("GET /perps/leverage", reason, { sdkMethods: ["perps.leverage"], specOps: ["execution:GET /perps/leverage"] });
    return;
  }

  // PerpsClient automatically follows cell_url on 503 PERP_UNAVAILABLE for regional venues.
  const venues: PerpVenue[] = ["kalshi_margin", "hyperliquid_perps", "polymarket_perps"];
  for (const venue of venues) {
    await record(
      `GET /perps/account (${venue})`,
      { sdkMethods: ["perps.account"], specOps: ["execution:GET /perps/account"] },
      async () => {
        try {
          await sdk.perps.account(venue);
        } catch (err) {
          // 403 AUTH_CREDENTIALS_NOT_FOUND proves the regional cell was reached and authenticated.
          if (err instanceof KairosError && err.status === 403) return;
          throw err;
        }
      },
    );
  }

  await record(
    "GET /perps/positions (kalshi_margin)",
    { sdkMethods: ["perps.positions"], specOps: ["execution:GET /perps/positions"] },
    () => sdk.perps.positions({ venue: "kalshi_margin" }),
  );
  await record(
    "GET /perps/orders (kalshi_margin)",
    { sdkMethods: ["perps.orders"], specOps: ["execution:GET /perps/orders"] },
    () => sdk.perps.orders("kalshi_margin"),
  );
  await record(
    "GET /perps/orders/{client_order_id} (kalshi_margin)",
    { sdkMethods: ["perps.order"], specOps: ["execution:GET /perps/orders/{client_order_id}"] },
    () => sdk.perps.order("kalshi_margin", newClientOrderId()),
  );
  await record(
    "GET /perps/fills (kalshi_margin)",
    { sdkMethods: ["perps.fills"], specOps: ["execution:GET /perps/fills"] },
    () => sdk.perps.fills("kalshi_margin", { limit: 5 }),
  );
  await record(
    "GET /perps/history/fills (kalshi_margin)",
    { sdkMethods: ["perps.fillHistory"], specOps: ["execution:GET /perps/history/fills"] },
    () => sdk.perps.fillHistory("kalshi_margin", { limit: 5 }),
  );
  await record(
    "GET /perps/history/orders (kalshi_margin)",
    { sdkMethods: ["perps.orderHistory"], specOps: ["execution:GET /perps/history/orders"] },
    () => sdk.perps.orderHistory("kalshi_margin", { limit: 5 }),
  );
  await record(
    "GET /perps/history/funding (hyperliquid_perps)",
    { sdkMethods: ["perps.fundingPayments"], specOps: ["execution:GET /perps/history/funding"] },
    async () => {
      try {
        await sdk.perps.fundingPayments({ limit: 5 });
      } catch (err) {
        if (err instanceof KairosError && (err.status === 403 || err.status === 503)) return;
        throw err;
      }
    },
  );
  await record(
    "GET /perps/kalshi/accounts",
    { sdkMethods: ["perps.kalshiAccounts"], specOps: ["execution:GET /perps/kalshi/accounts"] },
    () => sdk.perps.kalshiAccounts(),
  );
  await record(
    "GET /perps/route-quote",
    { sdkMethods: ["perps.routeQuote"], specOps: ["execution:GET /perps/route-quote"] },
    async () => {
      try {
        await sdk.perps.routeQuote({ asset: "BTC", side: "buy", base_quantity: "0.01" });
      } catch (err) {
        if (err instanceof KairosError && (err.status === 403 || err.status === 503)) return;
        throw err;
      }
    },
  );
  await record(
    "GET /perps/instruments (hyperliquid_perps)",
    { sdkMethods: ["perps.instrumentRules"], specOps: ["execution:GET /perps/instruments"] },
    () => sdk.perps.instrumentRules("hyperliquid_perps"),
  );
  await record(
    "GET /perps/leverage (hyperliquid_perps)",
    { sdkMethods: ["perps.leverage"], specOps: ["execution:GET /perps/leverage"] },
    async () => {
      try {
        await sdk.perps.leverage("hyperliquid_perps", hlInst);
      } catch (err) {
        if (err instanceof KairosError && err.status === 403) return;
        throw err;
      }
    },
  );
});

test(`[${environment}] Safe live write journey (opt-in via KAIROS_LIVE_WRITES=1 on staging)`, async (t) => {
  if (!liveWrites) {
    t.skip("set KAIROS_LIVE_WRITES=1 on staging to run safe write tests");
    return;
  }
  assert.ok(partnerId, "KAIROS_PARTNER_ID is required for KAIROS_LIVE_WRITES=1");
  assert.ok(walletKeyFile, "KAIROS_TEST_WALLET_KEY_FILE is required for KAIROS_LIVE_WRITES=1");

  const signer = createLocalSignerFromKeyFile(walletKeyFile);
  const writeSdk = createKairos({
    marketDataUrl,
    dataUrl,
    execution: { baseUrl: executionUrl, auth: apiKey ? { apiKey } : undefined },
    wallet: { baseUrl: executionUrl, partnerId, provider: signer.provider },
    perps: { environment, executionUrl, marketDataUrl, dataUrl, auth: apiKey ? { apiKey } : undefined },
    fetch: benchFetch,
  });

  // 1. Status + SIWE login (both signIn and login)
  const st = await record(
    "GET /v3/wallets/{address} (write wallet)",
    { sdkMethods: ["wallet.status"], specOps: ["execution:GET /v3/wallets/{address}"] },
    () => writeSdk.wallet.status(signer.address),
  );
  assert.equal(st.wallet.toLowerCase(), signer.address);

  await record(
    "wallet.login (SIWE)",
    { sdkMethods: ["wallet.login"], specOps: ["execution:POST /v3/actions", "execution:POST /v3/actions/{id}"] },
    () => writeSdk.wallet.login(signer.address),
  );

  // 2. Read-only authenticated wallet endpoints for this wallet
  await record(
    "GET /v3/wallets/{address}/positions",
    { sdkMethods: ["wallet.positions"], specOps: ["execution:GET /v3/wallets/{address}/positions"] },
    () => writeSdk.wallet.positions(signer.address),
  );
  await record(
    "wallet.positionsPage()",
    { sdkMethods: ["wallet.positionsPage"] },
    () => writeSdk.wallet.positionsPage(signer.address),
  );
  await record(
    "GET /v3/wallets/{address}/combos",
    { sdkMethods: ["wallet.combos"], specOps: ["execution:GET /v3/wallets/{address}/combos"] },
    () => writeSdk.wallet.combos(signer.address),
  );
  const trustedWalletCells = resolveTrustedCellOrigins(executionUrl);
  const followWalletCell = async <T>(fn: (client: WalletClient) => Promise<T>): Promise<T> => {
    try {
      return await fn(writeSdk.wallet);
    } catch (err) {
      const rawCellUrl = err instanceof KairosError && err.status === 503 ? (err.body as { cell_url?: string } | undefined)?.cell_url : undefined;
      if (!rawCellUrl) throw err;
      let cellOrigin: string;
      try {
        cellOrigin = new URL(rawCellUrl).origin;
      } catch {
        throw err;
      }
      if (!trustedWalletCells.has(cellOrigin)) throw err;
      const cellSdk = createKairos({
        wallet: { baseUrl: cellOrigin, partnerId: partnerId!, provider: signer.provider },
        fetch: benchFetch,
      });
      return await fn(cellSdk.wallet);
    }
  };

  await record(
    "GET /v3/wallets/{address}/perp-orders",
    { sdkMethods: ["wallet.perpOrders"], specOps: ["execution:GET /v3/wallets/{address}/perp-orders"] },
    async () => {
      const res = await followWalletCell((w) => w.perpOrders(signer.address, { limit: 5 }));
      assert.ok(res && Array.isArray(res.orders), "perpOrders must return an orders array");
    },
  );
  await record(
    "GET /v3/wallets/{address}/perp-portfolio",
    { sdkMethods: ["wallet.perpPortfolio"], specOps: ["execution:GET /v3/wallets/{address}/perp-portfolio"] },
    async () => {
      const res = await followWalletCell((w) => w.perpPortfolio(signer.address));
      assert.ok(res && typeof res === "object", "perpPortfolio must return a portfolio object");
    },
  );
  await record(
    "GET /v3/fees (write wallet)",
    { sdkMethods: ["wallet.fees.summary"], specOps: ["execution:GET /v3/fees"] },
    async () => {
      const res = await writeSdk.wallet.fees.summary(signer.address);
      assert.ok(res && typeof res === "object", "fees.summary must return a summary object");
    },
  );

  // 3. Place post-only GTD BUY limit at price 0.01, size 5 (<= $0.05 spend) on a liquid Polymarket market,
  //    read back via orders/ordersPage and action APIs, then cancel and confirm gone.
  assert.ok(sampledPolyConditionId, "need a sampled Polymarket condition_id for order write test");
  const polyLimitPrice = 0.01;
  const polyBook = await sdk.markets.orderbook("polymarket", sampledPolyMarketId, { depth: 1 });
  const polyOutcomeBook = polyBook.outcomes?.find((o) => o.outcome?.toLowerCase() === sampledPolyOutcome.toLowerCase()) ?? polyBook.outcomes?.[0];
  const bestAskRaw = polyOutcomeBook?.asks?.[0]?.price;
  if (bestAskRaw !== undefined) {
    const bestAsk = Number(bestAskRaw);
    assert.ok(Number.isFinite(bestAsk) && bestAsk > polyLimitPrice, `refusing to place buy at ${polyLimitPrice}: best ask is ${bestAskRaw}`);
  }

  const polyClientOrderId = newClientOrderId();
  let placedOrderId: string | undefined;
  try {
    // Exercise startAction / getAction / answerAction / resumeAction via login actions
    await record(
      "wallet.startAction + getAction + answerAction + resumeAction",
      {
        sdkMethods: ["wallet.startAction", "wallet.getAction", "wallet.answerAction", "wallet.resumeAction"],
        specOps: ["execution:POST /v3/actions", "execution:GET /v3/actions/{id}", "execution:POST /v3/actions/{id}"],
      },
      async () => {
        const started = await writeSdk.wallet.startAction(signer.address, { type: "login" });
        const fetched = await writeSdk.wallet.getAction(started.id);
        assert.equal(fetched.id, started.id);
        assert.equal(fetched.status, "needs_signature", "login action should start in needs_signature");
        assert.ok(fetched.request, "login action should provide a signing request");
        const sig = String(await signer.provider.request(fetched.request));
        const answered = await writeSdk.wallet.answerAction(fetched.id, { signature: sig });
        if (answered.status !== "done") {
          await writeSdk.wallet.resumeAction(answered);
        } else {
          // Ensure resumeAction is always actually invoked, not credited without running.
          const second = await writeSdk.wallet.startAction(signer.address, { type: "login" });
          await writeSdk.wallet.resumeAction(second);
        }
      },
    );

    const placed = await record(
      "wallet.order (post-only GTD BUY @ 0.01 x 5)",
      { sdkMethods: ["wallet.order"] },
      () =>
        writeSdk.wallet.order(signer.address, {
          market: sampledPolyConditionId,
          outcome: sampledPolyOutcome,
          side: "buy",
          price: String(polyLimitPrice),
          size: "5",
          timeInForce: "GTD",
          postOnly: true,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
          clientOrderId: polyClientOrderId,
        }),
    );
    placedOrderId = placed.orderId;
    assert.ok(placedOrderId, "expected orderId from wallet.order");

    const openOrders = await record(
      "GET /v3/wallets/{address}/orders",
      { sdkMethods: ["wallet.orders"], specOps: ["execution:GET /v3/wallets/{address}/orders"] },
      () => writeSdk.wallet.orders(signer.address, { open: true }),
    );
    assert.ok(openOrders.some((o) => o.orderId === placedOrderId), "placed order should appear in open orders");

    const page = await record(
      "wallet.ordersPage()",
      { sdkMethods: ["wallet.ordersPage"] },
      () => writeSdk.wallet.ordersPage(signer.address, { open: true }),
    );
    assert.ok(page.orders.some((o) => o.orderId === placedOrderId), "placed order should appear in ordersPage");

    await record(
      "wallet.cancel (resting order)",
      { sdkMethods: ["wallet.cancel"] },
      () => writeSdk.wallet.cancel(signer.address, [placedOrderId!]),
    );
    // A finished cancel action can precede the venue's open-orders view by a few seconds.
    const cancelledId = placedOrderId!;
    let stillOpen = true;
    for (let i = 0; i < 20 && stillOpen; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 1_000));
      stillOpen = (await writeSdk.wallet.orders(signer.address, { open: true })).some((o) => o.orderId === cancelledId);
    }
    assert.ok(!stillOpen, "cancelled order should no longer be open after 20s");
    placedOrderId = undefined;
  } finally {
    // Always reconcile by placedOrderId and clientOrderId, cancel anything found, and fail loudly if any remain.
    const open = await writeSdk.wallet.orders(signer.address, { open: true });
    const stray = open.filter((o) => o.orderId === placedOrderId || o.clientOrderId === polyClientOrderId);
    if (stray.length > 0) {
      const ids = stray.map((o) => o.orderId);
      await writeSdk.wallet.cancel(signer.address, ids);
      let remaining = stray;
      for (let i = 0; i < 20 && remaining.length > 0; i++) {
        await new Promise((r) => setTimeout(r, 1_000));
        remaining = (await writeSdk.wallet.orders(signer.address, { open: true }))
          .filter((o) => ids.includes(o.orderId) || o.clientOrderId === polyClientOrderId);
      }
      assert.equal(
        remaining.length,
        0,
        `Polymarket cleanup failed; orders still open: ${remaining.map((o) => o.orderId).join(", ")}`,
      );
    }
  }

  // 4. Perps write on kalshi_margin (skip if account has no margin)
  if (!apiKey) {
    recordSkip("POST /perps/orders (kalshi_margin)", "no API key configured", {
      sdkMethods: ["perps.placeOrder"],
      specOps: ["execution:POST /perps/orders"],
    });
    recordSkip("DELETE /perps/orders/{client_order_id} (kalshi_margin)", "no API key configured", {
      sdkMethods: ["perps.cancelOrder"],
      specOps: ["execution:DELETE /perps/orders/{client_order_id}"],
    });
    return;
  }

  const kalshiAccount = await writeSdk.perps.account("kalshi_margin").catch(() => null);
  const available = Number(kalshiAccount?.available ?? "0");
  if (!kalshiAccount || !Number.isFinite(available) || available <= 0) {
    const reason = "kalshi_margin account has no available margin on staging";
    recordSkip("POST /perps/orders (kalshi_margin)", reason, {
      sdkMethods: ["perps.placeOrder"],
      specOps: ["execution:POST /perps/orders"],
    });
    recordSkip("DELETE /perps/orders/{client_order_id} (kalshi_margin)", reason, {
      sdkMethods: ["perps.cancelOrder"],
      specOps: ["execution:DELETE /perps/orders/{client_order_id}"],
    });
    return;
  }

  const kalshiInstruments = await writeSdk.perps.markets.instruments({ venue: "kalshi_margin" });
  const kInst = kalshiInstruments[0]?.execution_instrument_id;
  if (!kInst) {
    const reason = "no kalshi_margin instruments returned";
    recordSkip("POST /perps/orders (kalshi_margin)", reason, {
      sdkMethods: ["perps.placeOrder"],
      specOps: ["execution:POST /perps/orders"],
    });
    recordSkip("DELETE /perps/orders/{client_order_id} (kalshi_margin)", reason, {
      sdkMethods: ["perps.cancelOrder"],
      specOps: ["execution:DELETE /perps/orders/{client_order_id}"],
    });
    return;
  }

  const cid = newClientOrderId();
  try {
    await record(
      "POST /perps/orders (kalshi_margin post-only)",
      { sdkMethods: ["perps.placeOrder"], specOps: ["execution:POST /perps/orders"] },
      () =>
        writeSdk.perps.placeOrder({
          venue: "kalshi_margin",
          instrument: kInst,
          side: "buy",
          kind: "limit",
          tif: "gtc",
          price: "0.01",
          quantity: "1",
          post_only: true,
          client_order_id: cid,
        }),
    );
    await record(
      "DELETE /perps/orders/{client_order_id} (kalshi_margin)",
      { sdkMethods: ["perps.cancelOrder"], specOps: ["execution:DELETE /perps/orders/{client_order_id}"] },
      () => writeSdk.perps.cancelOrder("kalshi_margin", cid),
    );
  } finally {
    // Always reconcile by client_order_id, cancel if still open, and fail loudly if cleanup cannot be confirmed.
    const terminal = new Set(["cancelled", "canceled", "expired", "rejected", "filled"]);
    const readStatus = async (): Promise<string | null> => {
      try {
        return String((await writeSdk.perps.order("kalshi_margin", cid))?.status ?? "").toLowerCase();
      } catch (err) {
        if (err instanceof KairosError && err.status === 404) return null;
        throw err;
      }
    };
    let status = await readStatus();
    for (let i = 0; i < 20 && status !== null && !terminal.has(status); i++) {
      if (i === 5) await writeSdk.perps.cancelOrder("kalshi_margin", cid);
      await new Promise((r) => setTimeout(r, 1_000));
      status = await readStatus();
    }
    assert.ok(status === null || terminal.has(status), `kalshi_margin cleanup failed; order ${cid} still in status ${status}`);
  }
});
