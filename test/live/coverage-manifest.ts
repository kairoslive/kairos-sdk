// Coverage manifest for the Kairos SDK live test bench.
// Every operation in src/openapi/{market-data,data,execution}.ts and every public SDK method
// is explicitly classified here. Any unlisted operation or missing unit test fails the check.

import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type SpecName = "market-data" | "data" | "execution";
export type CoverageMode = "live-read" | "live-write" | "unit-only";

export interface CoverageEntry {
  mode: CoverageMode;
  sdkMethod?: string;
  reason?: string;
  /** Exact test name in test/*.test.ts covering this entry (required when mode === "unit-only"). */
  unitTest?: string;
}

/**
 * Extracts all `"METHOD /path"` keys from a generated openapi-typescript file's `export type paths = { ... }`.
 */
export function extractOpenApiOperations(filePath: string): string[] {
  const text = readFileSync(filePath, "utf8");
  const start = text.indexOf("export type paths = {");
  const end = text.indexOf("export type webhooks =", start);
  if (start === -1 || end === -1) throw new Error(`Could not locate paths block in ${filePath}`);
  const block = text.slice(start, end);
  const ops: string[] = [];
  let currentPath: string | null = null;
  for (const line of block.split("\n")) {
    const pathMatch = /^ {4}"(\/[^"]+)": \{/.exec(line);
    if (pathMatch) {
      currentPath = pathMatch[1];
      continue;
    }
    if (currentPath) {
      const methodMatch = /^ {8}(get|post|put|patch|delete): /.exec(line);
      if (methodMatch) {
        ops.push(`${methodMatch[1].toUpperCase()} ${currentPath}`);
      }
    }
  }
  return ops;
}

/** Scans test/*.test.ts and returns the set of all `test("...")` names. */
export function loadUnitTestNames(repoRoot: string): Set<string> {
  const testDir = resolve(repoRoot, "test");
  const names = new Set<string>();
  for (const file of readdirSync(testDir)) {
    if (!file.endsWith(".test.ts")) continue;
    const text = readFileSync(resolve(testDir, file), "utf8");
    const re = /^test\(\s*"([^"]+)"/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      names.add(m[1]);
    }
  }
  return names;
}

const REST_UNIT = "REST operations keep credentials on their own API and preserve typed transport errors";

/** Public SDK surface: every exported client class and its public methods. */
export const SDK_PUBLIC_METHODS: Record<string, CoverageEntry> = {
  // MarketDataClient
  "markets.list": { mode: "live-read", sdkMethod: "markets.list" },
  "markets.all": { mode: "live-read", sdkMethod: "markets.all" },
  "markets.get": { mode: "live-read", sdkMethod: "markets.get" },
  "markets.orderbook": { mode: "live-read", sdkMethod: "markets.orderbook" },
  "markets.catalogSnapshot": { mode: "live-read", sdkMethod: "markets.catalogSnapshot" },
  "markets.catalogChanges": { mode: "live-read", sdkMethod: "markets.catalogChanges" },
  "markets.batch": { mode: "live-read", sdkMethod: "markets.batch" },
  "markets.resolveIdentifiers": { mode: "live-read", sdkMethod: "markets.resolveIdentifiers" },
  "markets.tickSize": { mode: "live-read", sdkMethod: "markets.tickSize" },
  "markets.tickSizes": { mode: "live-read", sdkMethod: "markets.tickSizes" },
  "markets.marks": { mode: "live-read", sdkMethod: "markets.marks" },
  "markets.candles": { mode: "live-read", sdkMethod: "markets.candles" },
  "markets.candlesBatch": { mode: "live-read", sdkMethod: "markets.candlesBatch" },
  "markets.candlesBinary": { mode: "live-read", sdkMethod: "markets.candlesBinary" },
  "markets.trades": { mode: "live-read", sdkMethod: "markets.trades" },
  "markets.tradeTape": { mode: "live-read", sdkMethod: "markets.tradeTape" },
  "markets.tradeMetrics": { mode: "live-read", sdkMethod: "markets.tradeMetrics" },
  "markets.resolutions": { mode: "live-read", sdkMethod: "markets.resolutions" },
  "markets.resolutionStatus": { mode: "live-read", sdkMethod: "markets.resolutionStatus" },
  "markets.resolutionStatuses": { mode: "live-read", sdkMethod: "markets.resolutionStatuses" },
  "markets.resolutionEvents": { mode: "live-read", sdkMethod: "markets.resolutionEvents" },
  "markets.perpetualSnapshot": { mode: "live-read", sdkMethod: "markets.perpetualSnapshot" },
  // EventsClient
  "markets.events.list": { mode: "live-read", sdkMethod: "markets.events.list" },
  "markets.events.all": { mode: "live-read", sdkMethod: "markets.events.all" },
  "markets.events.get": { mode: "live-read", sdkMethod: "markets.events.get" },
  "markets.events.market": { mode: "live-read", sdkMethod: "markets.events.market" },
  "markets.events.lookup": { mode: "live-read", sdkMethod: "markets.events.lookup" },
  // DataClient
  "data.discover": { mode: "live-read", sdkMethod: "data.discover" },
  "data.discoverTicker": { mode: "live-read", sdkMethod: "data.discoverTicker" },
  "data.discoverPulse": { mode: "live-read", sdkMethod: "data.discoverPulse" },
  "data.discoverExpiring": { mode: "live-read", sdkMethod: "data.discoverExpiring" },
  "data.discoverSubcategories": { mode: "live-read", sdkMethod: "data.discoverSubcategories" },
  "data.sportsComboMarkets": { mode: "live-read", sdkMethod: "data.sportsComboMarkets" },
  "data.sportsResources": { mode: "live-read", sdkMethod: "data.sportsResources" },
  "data.discoverSearchIndex": { mode: "live-read", sdkMethod: "data.discoverSearchIndex" },
  // TraderClient
  "traders.positions": { mode: "live-read", sdkMethod: "traders.positions" },
  "traders.closedPositions": { mode: "live-read", sdkMethod: "traders.closedPositions" },
  // ExecutionClient
  "execution.routeFees": { mode: "live-read", sdkMethod: "execution.routeFees" },
  "execution.routeQuote": { mode: "live-read", sdkMethod: "execution.routeQuote" },
  "execution.routeBuy": {
    mode: "unit-only",
    reason: "Executes a fill-eligible routed market order",
    unitTest: REST_UNIT,
  },
  "execution.routeClose": {
    mode: "unit-only",
    reason: "Closes an open position",
    unitTest: REST_UNIT,
  },
  "execution.routes": { mode: "live-read", sdkMethod: "execution.routes" },
  "execution.routeCancel": {
    mode: "unit-only",
    reason: "Cancels a live routed order",
    unitTest: "ExecutionClient routeCancel cancels a resting route and rejects empty ids or server errors",
  },
  "execution.routeLink": {
    mode: "unit-only",
    reason: "Mutates market links",
    unitTest: REST_UNIT,
  },
  "execution.comboQuote": {
    mode: "unit-only",
    reason: "Requires active combo leg ids",
    unitTest: REST_UNIT,
  },
  "execution.comboBuy": {
    mode: "unit-only",
    reason: "Executes a combo buy",
    unitTest: REST_UNIT,
  },
  "execution.comboPositions": { mode: "live-read", sdkMethod: "execution.comboPositions" },
  "execution.comboCashOutQuote": {
    mode: "unit-only",
    reason: "Requires an open combo position",
    unitTest: REST_UNIT,
  },
  "execution.comboCashOut": {
    mode: "unit-only",
    reason: "Cashes out an open combo position",
    unitTest: REST_UNIT,
  },
  "execution.comboRedeem": {
    mode: "unit-only",
    reason: "Redeems a resolved combo",
    unitTest: REST_UNIT,
  },
  // CollateralClient
  "execution.collateral.rails": { mode: "live-read", sdkMethod: "execution.collateral.rails" },
  "execution.collateral.quote": {
    mode: "unit-only",
    reason: "Prices a collateral move between user ledgers",
    unitTest: "CollateralClient quotes moves with default deliver_exactly and surfaces unavailable reasons",
  },
  "execution.collateral.open": {
    mode: "unit-only",
    reason: "Moves real funds between user ledgers",
    unitTest: "CollateralClient opens moves with required Idempotency-Key and supports safe replay after unknown outcomes",
  },
  "execution.collateral.list": { mode: "live-read", sdkMethod: "execution.collateral.list" },
  "execution.collateral.get": {
    mode: "unit-only",
    reason: "Requires an existing collateral move intent_id",
    unitTest: "CollateralClient reads move status by intent id and rejects empty ids",
  },
  // WalletClient (/v3)
  "wallet.status": { mode: "live-read", sdkMethod: "wallet.status" },
  "wallet.setup": {
    mode: "unit-only",
    reason: "One-time wallet onboarding",
    unitTest: "setup: polls while working and signs every step",
  },
  "wallet.login": { mode: "live-write", sdkMethod: "wallet.login" },
  "wallet.useCredentials": {
    mode: "unit-only",
    reason: "Local credential cache setter",
    unitTest: "login: a restored key is used without signing; a 401 logs in once and retries; a 429 is not retried",
  },
  "wallet.order": { mode: "live-write", sdkMethod: "wallet.order" },
  "wallet.cancel": { mode: "live-write", sdkMethod: "wallet.cancel" },
  "wallet.cancelAll": {
    mode: "unit-only",
    reason: "Cancels all open orders on the wallet",
    unitTest: "reads: status, open orders with query, positions, cancelAll payload",
  },
  "wallet.routedOrder": {
    mode: "unit-only",
    reason: "Places a multi-venue routed order",
    unitTest: "routedOrder: sends one routedOrder action, signs each leg on its venue's chain under one action id, returns every leg",
  },
  "wallet.prepareRoutedOrder": {
    mode: "unit-only",
    reason: "Prepares a multi-venue routed order",
    unitTest: "a prepared route can be reviewed without signing and resumed without starting a different action",
  },
  "wallet.comboQuote": { mode: "live-read", sdkMethod: "wallet.comboQuote" },
  "wallet.combo": {
    mode: "unit-only",
    reason: "Executes a combo order",
    unitTest: "combo: sends amounts and limits as strings, and signs a refreshed quote under the same action",
  },
  "wallet.combos": { mode: "live-write", sdkMethod: "wallet.combos" },
  "wallet.orders": { mode: "live-write", sdkMethod: "wallet.orders" },
  "wallet.ordersPage": { mode: "live-write", sdkMethod: "wallet.ordersPage" },
  "wallet.positions": { mode: "live-write", sdkMethod: "wallet.positions" },
  "wallet.positionsPage": { mode: "live-write", sdkMethod: "wallet.positionsPage" },
  "wallet.perpOrders": { mode: "live-write", sdkMethod: "wallet.perpOrders" },
  "wallet.perpPortfolio": { mode: "live-write", sdkMethod: "wallet.perpPortfolio" },
  "wallet.perpTransfer": {
    mode: "unit-only",
    reason: "Requires an existing perp transfer id",
    unitTest: "WalletClient v3 perp/withdrawal/bridge endpoints hit expected paths with SIWE auth in partner mode",
  },
  "wallet.withdrawal": {
    mode: "unit-only",
    reason: "Requires an existing withdrawal id",
    unitTest: "WalletClient v3 perp/withdrawal/bridge endpoints hit expected paths with SIWE auth in partner mode",
  },
  "wallet.bridgeQuote": {
    mode: "unit-only",
    reason: "Cross-chain bridge quote; verified via unit contract",
    unitTest: "WalletClient v3 perp/withdrawal/bridge endpoints hit expected paths with SIWE auth in partner mode",
  },
  "wallet.routeQuote": {
    mode: "unit-only",
    reason: "Needs a linked market the wallet can trade",
    unitTest: "routeQuote: prices a route or a perpetual under the wallet's login, API key included",
  },
  "wallet.tradePreview": {
    mode: "unit-only",
    reason: "Needs a wallet's trade:prepare grant",
    unitTest: "useGrant: covered reads carry the grant beside the API key, with no login and no wallet; the rest are unchanged",
  },
  "wallet.useGrant": {
    mode: "unit-only",
    reason: "Local grant setter; needs a wallet's grant",
    unitTest: "useGrant: covered reads carry the grant beside the API key, with no login and no wallet; the rest are unchanged",
  },
  "wallet.orderRecovery": {
    mode: "unit-only",
    reason: "A new snapshot replaces the wallet's current one",
    unitTest: "orderRecovery: follows the cursor alone through one snapshot, and starts afresh once when it expires",
  },
  "wallet.orderRecoveryPage": {
    mode: "unit-only",
    reason: "A new snapshot replaces the wallet's current one",
    unitTest: "orderRecovery: follows the cursor alone through one snapshot, and starts afresh once when it expires",
  },
  "wallet.quoteMove": {
    mode: "unit-only",
    reason: "Prices a funds movement",
    unitTest: "quoteMove: prices under the wallet's login and keeps what was asked for with the quote",
  },
  "wallet.move": {
    mode: "unit-only",
    reason: "Moves funds",
    unitTest: "move: each route's own requests are signed or sent, in order, and the outcome names what it ran as",
  },
  "wallet.approveTempo": {
    mode: "unit-only",
    reason: "Sends on-chain approvals",
    unitTest: "approveTempo: sends each approval on Tempo once the one before it is mined",
  },
  // GrantsClient
  "wallet.grants.challenge": {
    mode: "unit-only",
    reason: "Opens a consent request for a wallet",
    unitTest: "grants.request: asks with the API key, has the wallet sign exactly that grant, and confirms it",
  },
  "wallet.grants.sign": {
    mode: "unit-only",
    reason: "Signs a consent",
    unitTest: "grants.sign: refuses a challenge that differs from what was asked, before the wallet is prompted",
  },
  "wallet.grants.create": {
    mode: "unit-only",
    reason: "Creates a lasting grant",
    unitTest: "grants.request: asks with the API key, has the wallet sign exactly that grant, and confirms it",
  },
  "wallet.grants.request": {
    mode: "unit-only",
    reason: "Creates a lasting grant",
    unitTest: "grants.request: asks with the API key, has the wallet sign exactly that grant, and confirms it",
  },
  "wallet.grants.list": {
    mode: "unit-only",
    reason: "Signs an owner request",
    unitTest: "grants.list, reduce and revoke: the wallet's signature is the only credential sent",
  },
  "wallet.grants.reduce": {
    mode: "unit-only",
    reason: "Narrows a grant",
    unitTest: "grants.list, reduce and revoke: the wallet's signature is the only credential sent",
  },
  "wallet.grants.revoke": {
    mode: "unit-only",
    reason: "Ends a grant",
    unitTest: "grants.list, reduce and revoke: the wallet's signature is the only credential sent",
  },
  "wallet.startAction": { mode: "live-write", sdkMethod: "wallet.startAction" },
  "wallet.getAction": { mode: "live-write", sdkMethod: "wallet.getAction" },
  "wallet.answerAction": { mode: "live-write", sdkMethod: "wallet.answerAction" },
  "wallet.resumeAction": { mode: "live-write", sdkMethod: "wallet.resumeAction" },
  // FeesClient, TradePlansClient, OnchainIntentsClient
  "wallet.fees.summary": { mode: "live-read", sdkMethod: "wallet.fees.summary" },
  "wallet.fees.settle": {
    mode: "unit-only",
    reason: "Settles owed fees on-chain",
    unitTest: "fees.settle on Polymarket: signs the batch on Polygon, answers with the signature, reads until confirmed",
  },
  "wallet.fees.settleAll": {
    mode: "unit-only",
    reason: "Settles owed fees on-chain",
    unitTest: "fees.settleAll: pays the USD total on the open settlement's rail, else the first one that can be checked",
  },
  "wallet.tradePlans.prepareRouted": {
    mode: "unit-only",
    reason: "Prepares a routed, bridged buy",
    unitTest: "tradePlans.prepareRouted: sends the approved balances and limits under the wallet's login, an API key included",
  },
  "wallet.tradePlans.runPrepared": {
    mode: "unit-only",
    reason: "Bridges funds and places an order",
    unitTest: "tradePlans.runPrepared: a plan funded from two approved sources signs both bridges, then executes",
  },
  "wallet.tradePlans.prepare": {
    mode: "unit-only",
    reason: "Bench wallet returns 409 on trade plans",
    unitTest: "tradePlans.run: a Hyperliquid plan signs the Kairos order authorization for exactly this order",
  },
  "wallet.onchain.prepare": {
    mode: "unit-only",
    reason: "Submits on-chain split/merge/redeem transactions",
    unitTest: "onchain.split: lowercase addresses, deposit wallet from status, Idempotency-Key, both signatures, Kairos submits, waits for confirmed",
  },
  // PerpsClient
  "perps.markets.venues": { mode: "live-read", sdkMethod: "perps.markets.venues" },
  "perps.markets.instruments": { mode: "live-read", sdkMethod: "perps.markets.instruments" },
  "perps.markets.instrumentMatches": { mode: "live-read", sdkMethod: "perps.markets.instrumentMatches" },
  "perps.markets.snapshot": { mode: "live-read", sdkMethod: "perps.markets.snapshot" },
  "perps.markets.currentFunding": { mode: "live-read", sdkMethod: "perps.markets.currentFunding" },
  "perps.markets.trades": { mode: "live-read", sdkMethod: "perps.markets.trades" },
  "perps.markets.allTrades": { mode: "live-read", sdkMethod: "perps.markets.allTrades" },
  "perps.markets.candles": { mode: "live-read", sdkMethod: "perps.markets.candles" },
  "perps.markets.funding": { mode: "live-read", sdkMethod: "perps.markets.funding" },
  "perps.markets.state": { mode: "live-read", sdkMethod: "perps.markets.state" },
  "perps.markets.liquidations": { mode: "live-read", sdkMethod: "perps.markets.liquidations" },
  "perps.account": { mode: "live-read", sdkMethod: "perps.account" },
  "perps.positions": { mode: "live-read", sdkMethod: "perps.positions" },
  "perps.orders": { mode: "live-read", sdkMethod: "perps.orders" },
  "perps.order": { mode: "live-read", sdkMethod: "perps.order" },
  "perps.fills": { mode: "live-read", sdkMethod: "perps.fills" },
  "perps.fillHistory": { mode: "live-read", sdkMethod: "perps.fillHistory" },
  "perps.orderHistory": { mode: "live-read", sdkMethod: "perps.orderHistory" },
  "perps.fundingPayments": { mode: "live-read", sdkMethod: "perps.fundingPayments" },
  "perps.kalshiAccounts": { mode: "live-read", sdkMethod: "perps.kalshiAccounts" },
  "perps.routeQuote": { mode: "live-read", sdkMethod: "perps.routeQuote" },
  "perps.instrumentRules": { mode: "live-read", sdkMethod: "perps.instrumentRules" },
  "perps.leverage": { mode: "live-read", sdkMethod: "perps.leverage" },
  "perps.placeOrder": { mode: "live-write", sdkMethod: "perps.placeOrder" },
  "perps.cancelOrder": { mode: "live-write", sdkMethod: "perps.cancelOrder" },
  "perps.cancelAll": {
    mode: "unit-only",
    reason: "Sweeps every working perp order on the account",
    unitTest: "cancelOrder, cancelAll and reconcile send venue and account",
  },
  "perps.reconcile": {
    mode: "unit-only",
    reason: "Triggers venue-side reconciliation write",
    unitTest: "cancelOrder, cancelAll and reconcile send venue and account",
  },
  // Stream & Webhooks & Signing
  "stream": { mode: "live-read", sdkMethod: "stream" },
  "webhooks.verifyWebhookSignature": {
    mode: "unit-only",
    reason: "Pure cryptographic HMAC verification",
    unitTest: "webhook verification authenticates the raw bytes before parsing",
  },
  "webhooks.readWebhook": {
    mode: "unit-only",
    reason: "Pure cryptographic HMAC verification",
    unitTest: "webhook verification authenticates the raw bytes before parsing",
  },
  "signing": {
    mode: "unit-only",
    reason: "Local EIP-712 / delegation signing",
    unitTest: "requestHash: typed data is canonicalized inside the request, so key order and spacing do not matter",
  },
};

function unitOp(reason: string, unitTest = REST_UNIT): CoverageEntry {
  return { mode: "unit-only", reason, unitTest };
}

/**
 * Explicit classification of every generated OpenAPI operation across market-data, data, and execution.
 * No catch-all fallback: any unlisted operation causes the coverage check to fail.
 */
export const OPENAPI_OPERATIONS: Record<string, CoverageEntry> = {
  // ---- market-data (32) ----
  "market-data:GET /health": { mode: "live-read" },
  "market-data:GET /ready": { mode: "live-read" },
  "market-data:GET /v1/candles": { mode: "live-read", sdkMethod: "markets.candles" },
  "market-data:POST /v1/candles/batch": { mode: "live-read", sdkMethod: "markets.candlesBatch" },
  "market-data:GET /v1/catalog/changes": { mode: "live-read", sdkMethod: "markets.catalogChanges" },
  "market-data:GET /v1/catalog/snapshot": { mode: "live-read", sdkMethod: "markets.catalogSnapshot" },
  "market-data:GET /v1/catalog/stream": unitOp("SSE infinite stream", REST_UNIT),
  "market-data:GET /v1/events": { mode: "live-read", sdkMethod: "markets.events.list" },
  "market-data:GET /v1/events/{event_id}": { mode: "live-read", sdkMethod: "markets.events.get" },
  "market-data:POST /v1/market-identifiers/resolve": { mode: "live-read", sdkMethod: "markets.resolveIdentifiers" },
  "market-data:GET /v1/markets": { mode: "live-read", sdkMethod: "markets.list" },
  "market-data:GET /v1/markets/{provider}/{market_id}": { mode: "live-read", sdkMethod: "markets.get" },
  "market-data:GET /v1/markets/{provider}/{market_id}/orderbook": { mode: "live-read", sdkMethod: "markets.orderbook" },
  "market-data:GET /v1/markets/{provider}/{market_id}/resolution": { mode: "live-read", sdkMethod: "markets.resolutionStatus" },
  "market-data:GET /v1/markets/{provider}/{market_id}/resolution/events": { mode: "live-read", sdkMethod: "markets.resolutionEvents" },
  "market-data:POST /v1/markets/batch": { mode: "live-read", sdkMethod: "markets.batch" },
  "market-data:GET /v1/markets/tick-size": { mode: "live-read", sdkMethod: "markets.tickSize" },
  "market-data:POST /v1/markets/tick-size/batch": { mode: "live-read", sdkMethod: "markets.tickSizes" },
  "market-data:GET /v1/marks": { mode: "live-read", sdkMethod: "markets.marks" },
  "market-data:GET /v1/matched-markets": { mode: "live-read", sdkMethod: "markets.events.list" },
  "market-data:GET /v1/matched-markets/{market_id}": { mode: "live-read", sdkMethod: "markets.events.market" },
  "market-data:GET /v1/perpetuals/{venue}/{instrument}/candles": { mode: "live-read", sdkMethod: "perps.markets.candles" },
  "market-data:GET /v1/perpetuals/{venue}/{instrument}/funding": { mode: "live-read", sdkMethod: "perps.markets.funding" },
  "market-data:GET /v1/perpetuals/{venue}/{instrument}/liquidations": { mode: "live-read", sdkMethod: "perps.markets.liquidations" },
  "market-data:GET /v1/perpetuals/{venue}/{instrument}/snapshot": { mode: "live-read", sdkMethod: "perps.markets.snapshot" },
  "market-data:GET /v1/perpetuals/{venue}/{instrument}/state": { mode: "live-read", sdkMethod: "perps.markets.state" },
  "market-data:GET /v1/perpetuals/{venue}/{instrument}/trades": { mode: "live-read", sdkMethod: "perps.markets.trades" },
  "market-data:GET /v1/resolutions": { mode: "live-read", sdkMethod: "markets.resolutions" },
  "market-data:GET /v1/resolutions/status": { mode: "live-read", sdkMethod: "markets.resolutionStatuses" },
  "market-data:GET /v1/trades": { mode: "live-read", sdkMethod: "markets.trades" },
  "market-data:GET /v1/trades/metrics": { mode: "live-read", sdkMethod: "markets.tradeMetrics" },
  "market-data:GET /v1/trades/tape": { mode: "live-read", sdkMethod: "markets.tradeTape" },

  // ---- data (72) ----
  "data:GET /api/markets/discover/v2": { mode: "live-read", sdkMethod: "data.discover" },
  "data:GET /api/markets/discover/v2/breaking": { mode: "live-read", sdkMethod: "data.discoverPulse" },
  "data:GET /api/markets/discover/v2/calendar": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /api/markets/discover/v2/expiring": { mode: "live-read", sdkMethod: "data.discoverExpiring" },
  "data:GET /api/markets/discover/v2/search-index": { mode: "live-read", sdkMethod: "data.discoverSearchIndex" },
  "data:GET /api/markets/discover/v2/subcategories": { mode: "live-read", sdkMethod: "data.discoverSubcategories" },
  "data:GET /api/markets/discover/v2/ticker": { mode: "live-read", sdkMethod: "data.discoverTicker" },
  "data:GET /api/markets/trending": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /api/markets/trending/ws": unitOp("WebSocket upgrade endpoint"),
  "data:GET /api/sports/kalshi-live": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /arb-bets/": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /candles": unitOp("Legacy Data API candles; Market Data /v1/candles is primary"),
  "data:POST /candles/batch": unitOp("Legacy Data API batch candles; Market Data /v1/candles/batch is primary"),
  "data:GET /market-clusters": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /market-links/coverage": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /market-links/edges": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /market-links/featured": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /market-links/lookup": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /markets/active": { mode: "live-read" },
  "data:POST /markets/batch-prices": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /markets/crypto": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /markets/crypto/oracle-history": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /markets/crypto/ptb": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:POST /markets/details": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /markets/equity/history": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /markets/equity/snapshot": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /markets/metadata": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:POST /markets/metadata/batch": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /markets/outcomes": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /perpetuals/instrument-matches": { mode: "live-read", sdkMethod: "perps.markets.instrumentMatches" },
  "data:GET /perpetuals/instruments": { mode: "live-read", sdkMethod: "perps.markets.instruments" },
  "data:GET /perpetuals/venues": { mode: "live-read", sdkMethod: "perps.markets.venues" },
  "data:GET /pnl/{user_id}": unitOp("Typed via sdk.data.request(); requires user_id"),
  "data:GET /pnl/hover/{provider_id}/{wallet}/{contract_id}": unitOp("Typed via sdk.data.request(); UI hover endpoint"),
  "data:POST /pnl/market-wallets": unitOp("Typed via sdk.data.request(); batch wallet PnL"),
  "data:GET /pnl/providers": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /pnl/wallet-totals/{provider_id}/{wallet}": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /providers/api-access": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /providers/configs": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /providers/configs/{provider_id}": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /search-traders": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /search/markets": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /search/markets-and-events": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /search/resolve-url": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /search/screener": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /search/screener/presets": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /search/simple": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /search/suggest": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /sports/catalog": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /sports/combo-markets": { mode: "live-read", sdkMethod: "data.sportsComboMarkets" },
  "data:GET /sports/event-markets": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /sports/futures": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /sports/game-markets": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /sports/kalshi-filters": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /sports/kalshi-live-games": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /sports/live-events": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /sports/metadata": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /sports/poly-kalshi-pairings": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /sports/resources": { mode: "live-read", sdkMethod: "data.sportsResources" },
  "data:GET /sports/tournament-bracket": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /sports/upcoming-events": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /top-holders": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /trader-stats/analysis/{wallet_address}": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:POST /trader-stats/backtest-opening/{wallet_address}": unitOp("Typed via sdk.data.request(); compute-heavy backtest"),
  "data:GET /trader-stats/category-breakdown/{wallet_address}": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /trader-stats/pnl-history/{wallet_address}": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /trader-stats/positions/{wallet_address}": { mode: "live-read", sdkMethod: "traders.positions" },
  "data:GET /trader-stats/summary/{wallet_address}": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /trader-stats/trades/{wallet_address}": unitOp("Typed via sdk.data.request(); no dedicated helper"),
  "data:GET /trades/history": unitOp("Legacy Data API trades; Market Data /v1/trades is primary"),
  "data:GET /trades/metrics": unitOp("Legacy Data API trade metrics; Market Data /v1/trades/metrics is primary"),
  "data:GET /wallet-tokens/{provider}/{wallet}": unitOp("Typed via sdk.data.request(); no dedicated helper"),

  // ---- execution (142) ----
  "execution:GET /account/scopes": unitOp("Typed via sdk.execution.request(); account scope introspection"),
  "execution:POST /combo/cash-out": unitOp("Cashes out an open combo position"),
  "execution:POST /combo/cash-out-quote": unitOp("Requires an open combo position"),
  "execution:POST /combo/execute": unitOp("Executes a combo buy"),
  "execution:GET /combo/positions": { mode: "live-read", sdkMethod: "execution.comboPositions" },
  "execution:POST /combo/quote": unitOp("Requires active combo leg ids"),
  "execution:POST /combo/redeem": unitOp("Redeems a resolved combo"),
  "execution:POST /credentials/invalidate": unitOp("Invalidates cached credentials"),
  "execution:GET /exchanges": unitOp("Typed via sdk.execution.request(); exchange list"),
  "execution:GET /exchanges/{exchange_id}": unitOp("Typed via sdk.execution.request(); exchange detail"),
  "execution:POST /exchanges/{exchange_id}/allowances": unitOp("Mutates on-chain allowances"),
  "execution:GET /exchanges/{exchange_id}/capabilities": unitOp("Typed via sdk.execution.request(); exchange capabilities"),
  "execution:POST /exchanges/{exchange_id}/ctf/merge": unitOp("Submits on-chain CTF merge"),
  "execution:POST /exchanges/{exchange_id}/ctf/split": unitOp("Submits on-chain CTF split"),
  "execution:POST /exchanges/{exchange_id}/prepare-wallet": unitOp("One-time wallet preparation"),
  "execution:POST /exchanges/{exchange_id}/redeem": unitOp("Submits on-chain redemption"),
  "execution:POST /exchanges/hyperliquid/transfer": unitOp("Moves Hyperliquid funds"),
  "execution:POST /exchanges/hyperliquid/transfer/prepare": unitOp("Prepares Hyperliquid transfer"),
  "execution:POST /exchanges/hyperliquid/withdraw": unitOp("Withdraws Hyperliquid funds"),
  "execution:POST /exchanges/hyperliquid/withdraw/prepare": unitOp("Prepares Hyperliquid withdrawal"),
  "execution:POST /exchanges/kalshi/enable-trading": unitOp("One-time Kalshi onboarding"),
  "execution:POST /exchanges/polymarket/deposit-wallet/onboard": unitOp("One-time Polymarket deposit wallet onboarding"),
  "execution:POST /exchanges/polymarket/enable-trading": unitOp("One-time Polymarket onboarding"),
  "execution:POST /exchanges/polymarket/imported/relay-info": unitOp("Polymarket relay metadata"),
  "execution:GET /exchanges/predictfun/account": unitOp("Predict.fun account read"),
  "execution:GET /exchanges/predictfun/activities/{code}": unitOp("Predict.fun activity read"),
  "execution:GET /exchanges/predictfun/activities/{code}/boxes": unitOp("Predict.fun boxes read"),
  "execution:POST /exchanges/predictfun/activities/{code}/boxes/{box_id}/open": unitOp("Predict.fun stateful box open"),
  "execution:POST /exchanges/predictfun/activities/{code}/claim": unitOp("Predict.fun stateful claim"),
  "execution:POST /exchanges/predictfun/activities/{code}/matches/{match_id}/reveal": unitOp("Predict.fun stateful reveal"),
  "execution:POST /exchanges/predictfun/activities/{code}/open": unitOp("Predict.fun stateful open"),
  "execution:POST /exchanges/predictfun/activities/{code}/reveal": unitOp("Predict.fun stateful reveal"),
  "execution:GET /exchanges/predictfun/airdrops/{season_id}": unitOp("Predict.fun airdrop read"),
  "execution:POST /exchanges/predictfun/airdrops/{season_id}/claim": unitOp("Predict.fun stateful airdrop claim"),
  "execution:POST /exchanges/predictfun/airdrops/{season_id}/option": unitOp("Predict.fun stateful airdrop option"),
  "execution:PUT /exchanges/predictfun/airdrops/{season_id}/recipient": unitOp("Predict.fun stateful airdrop recipient"),
  "execution:POST /exchanges/predictfun/enable-trading": unitOp("One-time Predict.fun onboarding"),
  "execution:GET /exchanges/predictfun/points": unitOp("Predict.fun points read"),
  "execution:GET /exchanges/predictfun/points/seasons": unitOp("Predict.fun points seasons read"),
  "execution:GET /exchanges/predictfun/yield": unitOp("Predict.fun yield read"),
  "execution:POST /exchanges/predictfun/yield/claim": unitOp("Predict.fun stateful yield claim"),
  "execution:GET /health": { mode: "live-read" },
  "execution:GET /orders": unitOp("v1 order list; typed via sdk.execution.request()"),
  "execution:POST /orders": unitOp("Places a live v1 order"),
  "execution:GET /orders/{order_id}": unitOp("Requires an existing v1 order_id"),
  "execution:POST /orders/{order_id}/amend": unitOp("Amends a live v1 order"),
  "execution:POST /orders/{order_id}/cancel": unitOp("Cancels a live v1 order"),
  "execution:POST /orders/{order_id}/replace": unitOp("Replaces a live v1 order"),
  "execution:POST /orders/cancel-all": unitOp("Cancels all live v1 orders"),
  "execution:POST /orders/cancel-batch": unitOp("Cancels a batch of live v1 orders"),
  "execution:GET /orders/fee-quote": unitOp("Typed via sdk.execution.request()"),
  "execution:POST /orders/market-links": unitOp("Mutates market links"),
  "execution:POST /orders/route-buy": unitOp("Executes a fill-eligible routed market order"),
  "execution:POST /orders/route-close": unitOp("Closes an open position"),
  "execution:GET /orders/route-fees": { mode: "live-read", sdkMethod: "execution.routeFees" },
  "execution:GET /orders/route-quote": { mode: "live-read", sdkMethod: "execution.routeQuote" },
  "execution:GET /orders/routes": { mode: "live-read", sdkMethod: "execution.routes" },
  "execution:POST /orders/routes/{id}/cancel": unitOp(
    "Cancels a live routed order",
    "ExecutionClient routeCancel cancels a resting route and rejects empty ids or server errors",
  ),
  "execution:GET /perps/account": { mode: "live-read", sdkMethod: "perps.account" },
  "execution:GET /perps/fills": { mode: "live-read", sdkMethod: "perps.fills" },
  "execution:GET /perps/history/fills": { mode: "live-read", sdkMethod: "perps.fillHistory" },
  "execution:GET /perps/history/funding": { mode: "live-read", sdkMethod: "perps.fundingPayments" },
  "execution:GET /perps/history/orders": { mode: "live-read", sdkMethod: "perps.orderHistory" },
  "execution:GET /perps/history/positions": unitOp("Typed via sdk.execution.request(); no PerpsClient wrapper"),
  "execution:GET /perps/hyperliquid/builder-accounts": unitOp("Hyperliquid builder accounts; typed via execution.ts"),
  "execution:POST /perps/hyperliquid/cancel-bracket-exit": unitOp("Cancels a live Hyperliquid bracket exit"),
  "execution:GET /perps/hyperliquid/position": unitOp("Hyperliquid single-position read; perps.positions covers positions"),
  "execution:GET /perps/instruments": { mode: "live-read", sdkMethod: "perps.instrumentRules" },
  "execution:GET /perps/kalshi/accounts": { mode: "live-read", sdkMethod: "perps.kalshiAccounts" },
  "execution:GET /perps/kalshi/cross-brackets": unitOp("Kalshi cross-brackets read; typed via execution.ts"),
  "execution:POST /perps/kalshi/cross-brackets": unitOp("Arms a live Kalshi cross-bracket"),
  "execution:DELETE /perps/kalshi/cross-brackets/{id}": unitOp("Cancels a live Kalshi cross-bracket"),
  "execution:GET /perps/kalshi/funding-connection": unitOp("Browser-session-only route"),
  "execution:POST /perps/kalshi/isolated-bracket": unitOp("Arms a live Kalshi isolated bracket"),
  "execution:DELETE /perps/kalshi/isolated-bracket/{id}": unitOp("Cancels a live Kalshi isolated bracket"),
  "execution:GET /perps/kalshi/transfers": unitOp("Browser-session-only route"),
  "execution:POST /perps/kalshi/transfers": unitOp("Browser-session-only funds transfer"),
  "execution:GET /perps/leverage": { mode: "live-read", sdkMethod: "perps.leverage" },
  "execution:POST /perps/leverage": unitOp("Mutates account leverage"),
  "execution:GET /perps/orders": { mode: "live-read", sdkMethod: "perps.orders" },
  "execution:POST /perps/orders": { mode: "live-write", sdkMethod: "perps.placeOrder" },
  "execution:GET /perps/orders/{client_order_id}": { mode: "live-read", sdkMethod: "perps.order" },
  "execution:DELETE /perps/orders/{client_order_id}": { mode: "live-write", sdkMethod: "perps.cancelOrder" },
  "execution:POST /perps/orders/cancel-all": unitOp(
    "Sweeps every working perp order on the account",
    "cancelOrder, cancelAll and reconcile send venue and account",
  ),
  "execution:POST /perps/polymarket/enable/prepare": unitOp("Browser-session-only Polymarket Perps onboarding"),
  "execution:GET /perps/polymarket/enable/status": unitOp("Polymarket Perps onboarding status"),
  "execution:POST /perps/polymarket/enable/submit": unitOp("Browser-session-only Polymarket Perps onboarding"),
  "execution:GET /perps/polymarket/transfers": unitOp("Browser-session-only route"),
  "execution:POST /perps/polymarket/withdraw/prepare": unitOp("Browser-session-only funds withdrawal"),
  "execution:POST /perps/polymarket/withdraw/submit": unitOp("Browser-session-only funds withdrawal"),
  "execution:GET /perps/positions": { mode: "live-read", sdkMethod: "perps.positions" },
  "execution:POST /perps/reconcile": unitOp(
    "Triggers venue-side reconciliation write",
    "cancelOrder, cancelAll and reconcile send venue and account",
  ),
  "execution:GET /perps/route-quote": { mode: "live-read", sdkMethod: "perps.routeQuote" },
  "execution:GET /positions/exposure": unitOp("Typed via sdk.execution.request(); account exposure"),
  "execution:GET /v1/collateral/moves": { mode: "live-read", sdkMethod: "execution.collateral.list" },
  "execution:POST /v1/collateral/moves": unitOp(
    "Moves real funds between user ledgers",
    "CollateralClient opens moves with required Idempotency-Key and supports safe replay after unknown outcomes",
  ),
  "execution:GET /v1/collateral/moves/{intent_id}": unitOp(
    "Requires an existing collateral move intent_id",
    "CollateralClient reads move status by intent id and rejects empty ids",
  ),
  "execution:POST /v1/collateral/quote": unitOp(
    "Prices a collateral move between user ledgers",
    "CollateralClient quotes moves with default deliver_exactly and surfaces unavailable reasons",
  ),
  "execution:POST /v1/collateral/quotes/{quote_id}/authorization": unitOp(
    "Requires an interactive first-party session; no API-key SDK helper",
    "CollateralClient exposes no quote authorization helper for first-party session routes",
  ),
  "execution:GET /v1/collateral/rails": { mode: "live-read", sdkMethod: "execution.collateral.rails" },
  "execution:POST /v1/synthetics": unitOp("Creates a synthetic market subscription"),
  "execution:GET /v1/synthetics/{synthetic_id}": unitOp("Requires an existing synthetic_id"),
  "execution:DELETE /v1/synthetics/subscriptions/{subscription_id}": unitOp("Deletes a synthetic subscription"),
  "execution:POST /v1/synthetics/subscriptions/{subscription_id}/refresh": unitOp("Refreshes a synthetic subscription"),
  "execution:POST /v3/actions": { mode: "live-write", sdkMethod: "wallet.startAction" },
  "execution:GET /v3/actions/{id}": { mode: "live-write", sdkMethod: "wallet.getAction" },
  "execution:POST /v3/actions/{id}": { mode: "live-write", sdkMethod: "wallet.answerAction" },
  "execution:GET /v3/fees": { mode: "live-read", sdkMethod: "wallet.fees.summary" },
  "execution:POST /v3/fees/settlements": unitOp(
    "Initiates on-chain fee settlement",
    "fees.settle on Polymarket: signs the batch on Polygon, answers with the signature, reads until confirmed",
  ),
  "execution:GET /v3/fees/settlements/{id}": unitOp(
    "Reads an existing fee settlement",
    "fees.settle: an open settlement already submitted is only read until final",
  ),
  "execution:POST /v3/fees/settlements/{id}/answer": unitOp(
    "Submits a fee settlement signature",
    "fees.settle on Polymarket: signs the batch on Polygon, answers with the signature, reads until confirmed",
  ),
  "execution:POST /v3/grants/challenge": unitOp(
    "Opens a consent request for a wallet",
    "grants.request: asks with the API key, has the wallet sign exactly that grant, and confirms it",
  ),
  "execution:POST /v3/grants": unitOp(
    "Creates a lasting grant",
    "grants.request: asks with the API key, has the wallet sign exactly that grant, and confirms it",
  ),
  "execution:POST /v3/grants/manage": unitOp(
    "Lists, narrows or revokes grants with the owner's signature",
    "grants.list, reduce and revoke: the wallet's signature is the only credential sent",
  ),
  "execution:GET /v3/grants": unitOp("First-party Kairos session only; wallets use wallet.grants.list"),
  "execution:PATCH /v3/grants/{id}": unitOp("First-party Kairos session only; wallets use wallet.grants.reduce"),
  "execution:DELETE /v3/grants/{id}": unitOp("First-party Kairos session only; wallets use wallet.grants.revoke"),
  "execution:POST /v3/onchain-intents": unitOp(
    "Prepares an on-chain split/merge/redeem intent",
    "onchain.split: lowercase addresses, deposit wallet from status, Idempotency-Key, both signatures, Kairos submits, waits for confirmed",
  ),
  "execution:GET /v3/onchain-intents/{id}": unitOp(
    "Reads an on-chain intent",
    "onchain.report lowercases the hash; execute and get carry the token",
  ),
  "execution:POST /v3/onchain-intents/{id}/execute": unitOp(
    "Executes an on-chain intent",
    "onchain.split: lowercase addresses, deposit wallet from status, Idempotency-Key, both signatures, Kairos submits, waits for confirmed",
  ),
  "execution:POST /v3/onchain-intents/{id}/reports": unitOp(
    "Reports a self-submitted on-chain tx hash",
    "onchain.report lowercases the hash; execute and get carry the token",
  ),
  "execution:POST /v3/trade-plans": unitOp(
    "Bench wallet returns 409 on trade plans",
    "tradePlans.run: a Hyperliquid plan signs the Kairos order authorization for exactly this order",
  ),
  "execution:GET /v3/trade-plans/{id}": unitOp(
    "Reads an existing trade plan",
    "tradePlans.run: a lost execute reply is retried, and a dropped read does not fail the wait",
  ),
  "execution:POST /v3/trade-plans/{id}/answers": unitOp(
    "Submits a trade plan signature",
    "tradePlans.run: a Hyperliquid plan signs the Kairos order authorization for exactly this order",
  ),
  "execution:POST /v3/trade-plans/{id}/execute": unitOp(
    "Executes a trade plan",
    "tradePlans.run: a Hyperliquid plan signs the Kairos order authorization for exactly this order",
  ),
  "execution:POST /v3/trade-plans/{id}/reports": unitOp(
    "Reports a trade plan tx hash",
    "tradePlans.run: a Hyperliquid plan signs the Kairos order authorization for exactly this order",
  ),
  "execution:POST /v3/trade-plans/routed": unitOp(
    "Prepares a routed, bridged buy",
    "tradePlans.prepareRouted: sends the approved balances and limits under the wallet's login, an API key included",
  ),
  "execution:GET /v3/wallets/{address}": { mode: "live-read", sdkMethod: "wallet.status" },
  "execution:POST /v3/wallets/{address}/bridge-quote": unitOp(
    "Cross-chain bridge quote; verified via unit contract",
    "WalletClient v3 perp/withdrawal/bridge endpoints hit expected paths with SIWE auth in partner mode",
  ),
  "execution:GET /v3/wallets/{address}/combos": { mode: "live-write", sdkMethod: "wallet.combos" },
  "execution:GET /v3/wallets/{address}/orders": { mode: "live-write", sdkMethod: "wallet.orders" },
  "execution:GET /v3/wallets/{address}/orders/by-client": unitOp(
    "Client-order-id lookup; typed via execution.ts",
    "reads: status, open orders with query, positions, cancelAll payload",
  ),
  "execution:GET /v3/wallets/{address}/orders/recovery": unitOp(
    "A new snapshot replaces the wallet's current one",
    "orderRecovery: follows the cursor alone through one snapshot, and starts afresh once when it expires",
  ),
  "execution:POST /v3/wallets/{address}/moves/quote": unitOp(
    "Prices a funds movement",
    "quoteMove: prices under the wallet's login and keeps what was asked for with the quote",
  ),
  "execution:POST /v3/wallets/{address}/perp-routes": unitOp("Staging pilot; no helper until production serves it"),
  "execution:POST /v3/wallets/{address}/trade-preview": unitOp(
    "Needs a wallet's trade:prepare grant",
    "useGrant: covered reads carry the grant beside the API key, with no login and no wallet; the rest are unchanged",
  ),
  "execution:GET /v3/wallets/{address}/perp-orders": { mode: "live-write", sdkMethod: "wallet.perpOrders" },
  "execution:GET /v3/wallets/{address}/perp-portfolio": { mode: "live-write", sdkMethod: "wallet.perpPortfolio" },
  "execution:GET /v3/wallets/{address}/perp-transfers/{id}": unitOp(
    "Requires an existing perp transfer id",
    "WalletClient v3 perp/withdrawal/bridge endpoints hit expected paths with SIWE auth in partner mode",
  ),
  "execution:GET /v3/wallets/{address}/positions": { mode: "live-write", sdkMethod: "wallet.positions" },
  "execution:POST /v3/wallets/{address}/route-quote": unitOp(
    "Needs a linked market the wallet can trade",
    "routeQuote: prices a route or a perpetual under the wallet's login, API key included",
  ),
  "execution:GET /v3/wallets/{address}/withdrawals/{id}": unitOp(
    "Requires an existing withdrawal id",
    "WalletClient v3 perp/withdrawal/bridge endpoints hit expected paths with SIWE auth in partner mode",
  ),
};

export function classifyOpenApiOperation(spec: SpecName, op: string): CoverageEntry | null {
  return OPENAPI_OPERATIONS[`${spec}:${op}`] ?? null;
}

export function loadAllSpecOperations(repoRoot: string): Array<{ spec: SpecName; op: string }> {
  const specs: SpecName[] = ["market-data", "data", "execution"];
  const all: Array<{ spec: SpecName; op: string }> = [];
  for (const spec of specs) {
    const ops = extractOpenApiOperations(resolve(repoRoot, `src/openapi/${spec}.ts`));
    for (const op of ops) all.push({ spec, op });
  }
  return all;
}
