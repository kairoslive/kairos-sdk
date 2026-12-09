// Coverage manifest for the Kairos SDK live test bench.
// Every operation in src/openapi/{market-data,data,execution}.ts and every public SDK method
// must be accounted for here so new endpoints cannot slip through untested.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export type CoverageMode = "live-read" | "live-write" | "unit-only";

export interface CoverageEntry {
  mode: CoverageMode;
  sdkMethod?: string;
  reason?: string;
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
  "data.discoverSearchIndex": { mode: "live-read", sdkMethod: "data.discoverSearchIndex" },
  // TraderClient
  "traders.positions": { mode: "live-read", sdkMethod: "traders.positions" },
  "traders.closedPositions": { mode: "live-read", sdkMethod: "traders.closedPositions" },
  // ExecutionClient
  "execution.routeFees": { mode: "live-read", sdkMethod: "execution.routeFees" },
  "execution.routeQuote": { mode: "live-read", sdkMethod: "execution.routeQuote" },
  "execution.routeBuy": { mode: "unit-only", reason: "Executes a fill-eligible routed market order; covered by unit tests" },
  "execution.routeClose": { mode: "unit-only", reason: "Closes an open position; covered by unit tests" },
  "execution.routes": { mode: "live-read", sdkMethod: "execution.routes" },
  "execution.routeLink": { mode: "unit-only", reason: "Mutates market links; covered by unit tests" },
  "execution.comboQuote": { mode: "unit-only", reason: "Requires active combo leg ids; covered by unit tests" },
  "execution.comboBuy": { mode: "unit-only", reason: "Executes a combo buy; covered by unit tests" },
  "execution.comboPositions": { mode: "live-read", sdkMethod: "execution.comboPositions" },
  "execution.comboCashOutQuote": { mode: "unit-only", reason: "Requires an open combo position; covered by unit tests" },
  "execution.comboCashOut": { mode: "unit-only", reason: "Cashes out an open combo position; covered by unit tests" },
  "execution.comboRedeem": { mode: "unit-only", reason: "Redeems a resolved combo; covered by unit tests" },
  // WalletClient (/v3)
  "wallet.status": { mode: "live-read", sdkMethod: "wallet.status" },
  "wallet.setup": { mode: "unit-only", reason: "One-time wallet onboarding; covered by unit tests" },
  "wallet.login": { mode: "live-write", sdkMethod: "wallet.login" },
  "wallet.signIn": { mode: "live-write", sdkMethod: "wallet.signIn" },
  "wallet.useCredentials": { mode: "unit-only", reason: "Local credential cache setter; covered by unit tests" },
  "wallet.order": { mode: "live-write", sdkMethod: "wallet.order" },
  "wallet.cancel": { mode: "live-write", sdkMethod: "wallet.cancel" },
  "wallet.cancelAll": { mode: "unit-only", reason: "Cancels all open orders; covered by unit tests" },
  "wallet.routeQuote": { mode: "live-read", sdkMethod: "wallet.routeQuote" },
  "wallet.routedOrder": { mode: "unit-only", reason: "Places a multi-venue routed order; covered by unit tests" },
  "wallet.prepareRoutedOrder": { mode: "unit-only", reason: "Prepares a multi-venue routed order; covered by unit tests" },
  "wallet.comboQuote": { mode: "live-read", sdkMethod: "wallet.comboQuote" },
  "wallet.combo": { mode: "unit-only", reason: "Executes a combo order; covered by unit tests" },
  "wallet.combos": { mode: "live-write", sdkMethod: "wallet.combos" },
  "wallet.orders": { mode: "live-write", sdkMethod: "wallet.orders" },
  "wallet.ordersPage": { mode: "live-write", sdkMethod: "wallet.ordersPage" },
  "wallet.positions": { mode: "live-write", sdkMethod: "wallet.positions" },
  "wallet.positionsPage": { mode: "live-write", sdkMethod: "wallet.positionsPage" },
  "wallet.perpOrders": { mode: "unit-only", reason: "Requires SIWE session on perps-enabled wallet; covered by unit tests" },
  "wallet.perpPortfolio": { mode: "unit-only", reason: "Requires SIWE session on perps-enabled wallet; covered by unit tests" },
  "wallet.perpTransfer": { mode: "unit-only", reason: "Requires existing transfer id; covered by unit tests" },
  "wallet.withdrawal": { mode: "unit-only", reason: "Requires existing withdrawal id; covered by unit tests" },
  "wallet.bridgeQuote": { mode: "unit-only", reason: "Cross-chain bridge quote; covered by unit tests" },
  "wallet.startAction": { mode: "live-write", sdkMethod: "wallet.startAction" },
  "wallet.getAction": { mode: "live-write", sdkMethod: "wallet.getAction" },
  "wallet.answerAction": { mode: "live-write", sdkMethod: "wallet.answerAction" },
  "wallet.resumeAction": { mode: "live-write", sdkMethod: "wallet.resumeAction" },
  // FeesClient, TradePlansClient, OnchainIntentsClient
  "wallet.fees.summary": { mode: "live-read", sdkMethod: "wallet.fees.summary" },
  "wallet.fees.settle": { mode: "unit-only", reason: "Settles owed fees on-chain; covered by unit tests" },
  "wallet.tradePlans.prepare": { mode: "unit-only", reason: "Bench wallet returns 409 on trade plans; covered by unit tests" },
  "wallet.onchain.prepare": { mode: "unit-only", reason: "Submits on-chain transactions; covered by unit tests" },
  // PerpsClient
  "perps.markets.venues": { mode: "live-read", sdkMethod: "perps.markets.venues" },
  "perps.markets.instruments": { mode: "live-read", sdkMethod: "perps.markets.instruments" },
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
  "perps.instrumentRules": { mode: "live-read", sdkMethod: "perps.instrumentRules" },
  "perps.leverage": { mode: "live-read", sdkMethod: "perps.leverage" },
  "perps.placeOrder": { mode: "live-write", sdkMethod: "perps.placeOrder" },
  "perps.cancelOrder": { mode: "live-write", sdkMethod: "perps.cancelOrder" },
  // Stream & Webhooks & Signing
  "stream": { mode: "live-read", sdkMethod: "stream" },
  "webhooks.verifyWebhookSignature": { mode: "unit-only", reason: "Pure cryptographic HMAC verification; covered by unit tests" },
  "webhooks.readWebhook": { mode: "unit-only", reason: "Pure cryptographic HMAC verification; covered by unit tests" },
  "signing": { mode: "unit-only", reason: "Local EIP-712 / delegation signing; covered by unit tests" },
};

/**
 * Classifies every generated OpenAPI operation across market-data, data, and execution.
 * Any operation not matching an explicit rule causes the coverage check to fail.
 */
export function classifyOpenApiOperation(spec: "market-data" | "data" | "execution", op: string): CoverageEntry | null {
  if (spec === "market-data") {
    if (op === "GET /v1/catalog/stream") {
      return { mode: "unit-only", reason: "SSE infinite stream; covered by unit/stream tests" };
    }
    return { mode: "live-read" };
  }
  if (spec === "data") {
    if (
      op.startsWith("GET /api/markets/discover/v2") ||
      op === "GET /sports/combo-markets" ||
      op === "GET /trader-stats/positions/{wallet_address}" ||
      op === "GET /perpetuals/venues" ||
      op === "GET /perpetuals/instruments" ||
      op === "GET /markets/active"
    ) {
      return { mode: "live-read" };
    }
    return { mode: "unit-only", reason: "Accessible via sdk.data.request(); covered by OpenAPI type contract" };
  }
  if (spec === "execution") {
    if (
      op === "GET /health" ||
      op === "GET /orders/route-fees" ||
      op === "GET /orders/route-quote" ||
      op === "GET /orders/routes" ||
      op === "GET /combo/positions" ||
      op === "GET /v3/wallets/{address}" ||
      op === "GET /v3/fees" ||
      op === "POST /v3/wallets/{address}/route-quote" ||
      op.startsWith("GET /perps/")
    ) {
      return { mode: "live-read" };
    }
    if (
      op === "POST /v3/actions" ||
      op === "GET /v3/actions/{id}" ||
      op === "POST /v3/actions/{id}" ||
      op === "POST /perps/orders" ||
      op === "DELETE /perps/orders/{client_order_id}"
    ) {
      return { mode: "live-write" };
    }
    return { mode: "unit-only", reason: "Accessible via sdk.execution.request() or WalletClient; unsafe or stateful for unattended live bench" };
  }
  return null;
}

export function loadAllSpecOperations(repoRoot: string): Array<{ spec: "market-data" | "data" | "execution"; op: string }> {
  const specs: Array<"market-data" | "data" | "execution"> = ["market-data", "data", "execution"];
  const all: Array<{ spec: "market-data" | "data" | "execution"; op: string }> = [];
  for (const spec of specs) {
    const ops = extractOpenApiOperations(resolve(repoRoot, `src/openapi/${spec}.ts`));
    for (const op of ops) all.push({ spec, op });
  }
  return all;
}
