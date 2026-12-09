// Contract tests validating scrubbed staging response fixtures against SDK and OpenAPI shapes.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

import type { MarketPage, WalletStatus, PerpInstrument, PerpSnapshot, PerpsMarketsClient } from "../src/index.ts";
import type { paths as MarketDataPaths } from "../src/openapi/market-data.ts";
import type { paths as DataPaths } from "../src/openapi/data.ts";

const fixturesDir = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/staging");

function loadFixture<T>(name: string): T {
  return JSON.parse(readFileSync(resolve(fixturesDir, `${name}.json`), "utf8")) as T;
}

test("staging fixture: markets-list conforms to MarketPage", () => {
  const page = loadFixture<MarketPage>("markets-list");
  assert.equal(page.exchange_id, "polymarket");
  assert.ok(Array.isArray(page.markets) && page.markets.length >= 1);
  const [m] = page.markets;
  assert.equal(typeof m.market_id, "string");
  assert.equal(typeof m.title, "string");
  assert.ok(Array.isArray(m.outcomes));
});

test("staging fixture: market-orderbook conforms to MarketDataPaths orderbook response", () => {
  type OrderbookRes = MarketDataPaths["/v1/markets/{provider}/{market_id}/orderbook"]["get"]["responses"][200]["content"]["application/json"];
  const book = loadFixture<OrderbookRes>("market-orderbook");
  assert.equal(book.provider, "polymarket");
  assert.equal(typeof book.contract_id, "string");
  assert.ok(Array.isArray(book.outcomes));
});

test("staging fixture: events-list conforms to MarketDataPaths /v1/events response", () => {
  type EventsRes = MarketDataPaths["/v1/events"]["get"]["responses"][200]["content"]["application/json"];
  const res = loadFixture<EventsRes>("events-list");
  assert.ok(Array.isArray(res.events));
  assert.equal(typeof res.count, "number");
});

test("staging fixture: data-discover conforms to DataPaths /api/markets/discover/v2 response", () => {
  type DiscoverRes = DataPaths["/api/markets/discover/v2"]["get"]["responses"][200]["content"]["application/json"];
  const res = loadFixture<DiscoverRes>("data-discover");
  assert.ok(Array.isArray(res.markets));
});

test("staging fixture: perps-venues and perps-instruments conform to Perps SDK types", () => {
  const venues = loadFixture<Awaited<ReturnType<PerpsMarketsClient["venues"]>>>("perps-venues");
  assert.ok(Array.isArray(venues) && venues.length >= 1);
  assert.equal(typeof venues[0].venue, "string");

  const instruments = loadFixture<PerpInstrument[]>("perps-instruments");
  assert.ok(Array.isArray(instruments) && instruments.length >= 1);
  assert.equal(typeof instruments[0].execution_instrument_id, "string");
});

test("staging fixture: perps-snapshot conforms to PerpSnapshot", () => {
  const snap = loadFixture<PerpSnapshot>("perps-snapshot");
  assert.equal(typeof snap.venue, "string");
  assert.equal(typeof snap.venue_instrument_id, "string");
});

test("staging fixture: wallet-status conforms to WalletStatus with synthetic address", () => {
  const status = loadFixture<WalletStatus>("wallet-status");
  assert.equal(status.wallet.toLowerCase(), "0x0000000000000000000000000000000000000001");
  assert.equal(typeof status.ready, "boolean");
});
