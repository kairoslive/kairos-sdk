import assert from "node:assert/strict";
import { test } from "node:test";

import { createKairos, KairosError } from "../src/index.ts";
import { fakeFetch } from "./helpers.ts";

test("matched catalog maps venue filters, date windows, cursors, and canonical side lookup", async () => {
  const { impl, calls } = fakeFetch([
    call => call.path === "/v1/events" ? [200, new URL(call.url).searchParams.has("cursor")
      ? { events: [{ id: "two" }], next_cursor: null, has_more: false }
      : { events: [{ id: "one" }], next_cursor: "+next", has_more: true }] : undefined,
    call => call.path === "/v1/matched-markets" ? [200, { markets: { "kalshi:KX": { ref_side: "no" } } }] : undefined,
    () => [200, { event: { id: "slash/id" } }],
  ]);
  const { markets } = createKairos({ fetch: impl });
  const ids = [];
  for await (const event of markets.events.all({
    venue: ["polymarket", "kalshi"], executableVenue: ["polymarket"], startsAfter: new Date("2026-01-02Z"),
    includeMarkets: false, sort: "start_time", limit: 1,
  })) ids.push(event.id);
  assert.deepEqual(ids, ["one", "two"]);
  const query = new URL(calls[1].url).searchParams;
  assert.equal(query.get("cursor"), "+next");
  assert.equal(query.get("venue"), "polymarket,kalshi");
  assert.equal(query.get("executable_venue"), "polymarket");
  assert.equal(query.get("starts_after"), "2026-01-02T00:00:00.000Z");
  assert.equal(query.get("include_markets"), "false");
  assert.equal((await markets.events.lookup(["kalshi:KX"])).markets["kalshi:KX"].ref_side, "no");
  await markets.events.get("slash/id");
  assert.equal(calls.at(-1)?.path, "/v1/events/slash%2Fid");
});

test("REST operations keep credentials on their own API and preserve typed transport errors", async () => {
  const { impl, calls } = fakeFetch([
    call => call.path === "/orders/route-quote" ? [200, { link_id: "route" }] : undefined,
    call => call.path.startsWith("/orders/") ? [403, { code: "FORBIDDEN", error: "Unavailable" }] : undefined,
    () => [200, { markets: [] }],
  ]);
  const kairos = createKairos({
    fetch: impl, data: { baseUrl: "https://data.test", auth: { bearer: "data-token" } },
    execution: { baseUrl: "https://exec.test", auth: { apiKey: { clientId: "client", apiKey: "key", apiSecret: "secret" } } },
  });
  await kairos.data.discover({ provider: "all", limit: 20 });
  await kairos.execution.routeQuote({ provider: "polymarket", market_id: "m", side: "yes", quantity: "10" });
  await assert.rejects(kairos.execution.request("GET", "/orders/{order_id}", { path: { order_id: "a/b?" } }), (err: unknown) =>
    err instanceof KairosError && err.status === 403 && err.code === "FORBIDDEN");
  assert.equal(calls[0].url, "https://data.test/api/markets/discover/v2?provider=all&limit=20");
  assert.equal(calls[0].headers.authorization, "Bearer data-token");
  assert.equal(calls[0].headers["x-api-secret"], undefined);
  assert.equal(calls[1].headers.authorization, undefined);
  assert.equal(calls[1].headers["x-api-secret"], "secret");
  assert.equal(calls[2].path, "/orders/a%2Fb%3F");
});

test("REST response preserves binary bodies and headers", async () => {
  const kairos = createKairos({
    fetch: async (_url, init) => {
      assert.equal(new Headers(init?.headers).get("accept"), "application/octet-stream");
      return new Response(Uint8Array.of(1, 2, 3), { headers: { "x-frame": "test" } });
    },
  });
  const response = await kairos.markets.response("GET", "/v1/candles", {
    query: { provider: "kalshi", contract_id: "m", timeframe_seconds: 60, start: "2026-10-01T00:00:00Z", end: "2026-10-02T00:00:00Z" },
    accept: "application/octet-stream",
  });
  assert.equal(response.headers.get("x-frame"), "test");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(1, 2, 3));
});

test("ExecutionClient routed limit orders pass limit fields, keep server defaults omitted, and expose quote/view fields", async () => {
  const sorFeeEstimate = {
    billingMode: "sor_active",
    isEstimate: true,
    benchmarkKind: "second_best_venue",
    benchmarkVenue: "kalshi",
    estimatedBenchmarkPrice: "0.53",
    estimatedFillPrice: "0.51",
    estimatedSavingsUsd: "0.40",
    estimatedSavingsBps: "200",
    estimatedKairosFeeUsd: "0.08",
    estimatedPartnerFeeUsd: "0.00",
    estimatedTotalFeeUsd: "0.08",
    maxFeeUsd: "0.20",
    uncapped: false,
  };
  const { impl, calls } = fakeFetch([
    (c) => c.path === "/orders/route-quote" ? [200, {
      routed: true,
      requested: "20",
      planned: "15",
      unfilled: "5",
      unallocated: "5",
      sweep_quantity: "8",
      price: "0.52",
      time_in_force: "GTD",
      post_only: false,
      max_effective_price: "0.53",
      sor_fee_estimate: sorFeeEstimate,
      notes: [],
      legs: [
        {
          provider: "polymarket",
          market_id: "m-poly",
          token_id: "t-yes",
          quantity: "8",
          limit_price: "0.51",
          effective_limit: "0.51",
          est_notional: "4.08",
          est_fee: "0",
          below_min_notional: false,
          role: "taker",
          time_in_force: "FAK",
          post_only: false,
          expiration_minutes: null,
        },
        {
          provider: "kalshi",
          market_id: "m-kalshi",
          token_id: "KX-YES",
          quantity: "7",
          limit_price: "0.52",
          effective_limit: "0.525",
          est_notional: "3.64",
          est_fee: "0.035",
          below_min_notional: false,
          role: "maker",
          time_in_force: "GTD",
          post_only: false,
          expiration_minutes: 30,
        },
      ],
    }] : undefined,
    (c) => c.path === "/orders/route-buy" ? [200, {
      route_order_id: "route-1",
      status: "submitting",
      requested: "20",
      planned: "15",
      legs: [],
      notes: [],
    }] : undefined,
    (c) => c.path === "/orders/route-close" ? [200, {
      route_order_id: "route-2",
      status: "submitting",
      closing: "10",
      legs: [],
      notes: [],
    }] : undefined,
    (c) => c.path === "/orders/routes" ? [200, [{
      id: "route-1",
      provider: "polymarket",
      market_id: "m-poly",
      action: "buy",
      side: "yes",
      requested_qty: "20",
      filled_qty: "8",
      status: "live",
      created_at: "2026-12-24T00:00:00",
      can_cancel: true,
      has_resting_legs: true,
      time_in_force: "GTD",
      post_only: false,
      limit_price_bps: "5200",
      legs: [{
        provider: "kalshi",
        planned_qty: "7",
        planned_limit_price_bps: 5200,
        role: "maker",
        time_in_force: "GTD",
      }],
    }]] : undefined,
  ]);
  const kairos = createKairos({
    fetch: impl,
    execution: { baseUrl: "https://exec.test", auth: { apiKey: { clientId: "c", apiKey: "k", apiSecret: "s" } } },
  });

  const quote = await kairos.execution.routeQuote({
    provider: "polymarket",
    market_id: "m-poly",
    side: "yes",
    action: "buy",
    quantity: "20",
    price: "0.52",
    time_in_force: "GTD",
    post_only: false,
    expiration_minutes: 30,
    max_effective_price: "0.53",
  });
  assert.equal(quote.unallocated, "5");
  assert.equal(quote.sweep_quantity, "8");
  assert.equal(quote.sor_fee_estimate?.estimatedTotalFeeUsd, "0.08");
  assert.equal(quote.legs[1].role, "maker");
  assert.equal(quote.legs[1].expiration_minutes, 30);
  const quoteParams = new URL(calls[0].url).searchParams;
  assert.equal(quoteParams.get("action"), "buy");
  assert.equal(quoteParams.get("price"), "0.52");
  assert.equal(quoteParams.get("time_in_force"), "GTD");
  assert.equal(quoteParams.get("post_only"), "false");
  assert.equal(quoteParams.get("expiration_minutes"), "30");
  assert.equal(quoteParams.get("max_effective_price"), "0.53");

  // Server-defaulted fields remain optional and omitted on the wire when not passed.
  await kairos.execution.routeBuy({ provider: "polymarket", market_id: "m-poly", side: "yes", quantity: "10" });
  assert.deepEqual(calls[1].body, { provider: "polymarket", market_id: "m-poly", side: "yes", quantity: "10" });

  await kairos.execution.routeBuy({
    provider: "polymarket",
    market_id: "m-poly",
    side: "yes",
    quantity: "20",
    price: "0.52",
    time_in_force: "GTD",
    post_only: true,
    expiration_minutes: 30,
    max_effective_price: "0.53",
  });
  assert.deepEqual(calls[2].body, {
    provider: "polymarket",
    market_id: "m-poly",
    side: "yes",
    quantity: "20",
    price: "0.52",
    time_in_force: "GTD",
    post_only: true,
    expiration_minutes: 30,
    max_effective_price: "0.53",
  });

  await kairos.execution.routeClose({ provider: "polymarket", market_id: "m-poly", side: "yes" });
  assert.deepEqual(calls[3].body, { provider: "polymarket", market_id: "m-poly", side: "yes" });

  await kairos.execution.routeClose({
    provider: "polymarket",
    market_id: "m-poly",
    side: "yes",
    quantity: "10",
    price: "0.49",
    time_in_force: "GTC",
    post_only: true,
    expiration_minutes: 60,
    max_effective_price: "0.48",
  });
  assert.deepEqual(calls[4].body, {
    provider: "polymarket",
    market_id: "m-poly",
    side: "yes",
    quantity: "10",
    price: "0.49",
    time_in_force: "GTC",
    post_only: true,
    expiration_minutes: 60,
    max_effective_price: "0.48",
  });

  const routes = await kairos.execution.routes({ limit: 5 });
  assert.equal(routes[0].can_cancel, true);
  assert.equal(routes[0].has_resting_legs, true);
  assert.equal(routes[0].legs[0].role, "maker");
});

test("ExecutionClient routeCancel cancels a resting route and rejects empty ids or server errors", async () => {
  const { impl, calls } = fakeFetch([
    (c) => (c.path === "/orders/routes/route%2F1/cancel" ? [200, { route_order_id: "route-1", status: "cancelling" }] : undefined),
    (c) => (c.path === "/orders/routes/missing/cancel" ? [404, { error: "route not found" }] : undefined),
    (c) => (c.path === "/orders/routes/route-1/cancel" ? [503, { error: "store unavailable" }] : undefined),
  ]);
  const kairos = createKairos({
    fetch: impl,
    execution: { baseUrl: "https://exec.test", auth: { apiKey: { clientId: "c", apiKey: "k", apiSecret: "s" } } },
  });

  assert.throws(() => kairos.execution.routeCancel(""), TypeError);
  assert.throws(() => kairos.execution.routeCancel("   "), TypeError);
  assert.equal(calls.length, 0);

  const { signal } = new AbortController();
  const cancelled = await kairos.execution.routeCancel("route/1", { signal });
  assert.equal(calls[0].signal, signal);
  assert.deepEqual(cancelled, { route_order_id: "route-1", status: "cancelling" });
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, "/orders/routes/route%2F1/cancel");
  assert.equal(calls[0].headers["x-api-secret"], "s");

  await assert.rejects(kairos.execution.routeCancel("missing"), (err: unknown) => err instanceof KairosError && err.status === 404);
  await assert.rejects(kairos.execution.routeCancel("route-1"), (err: unknown) => err instanceof KairosError && err.status === 503);
});

test("DataClient sportsResources forwards query filters and surfaces errors", async () => {
  const page = {
    items: [{
      id: "res-1",
      dataset: "stats",
      resource: "boxscore",
      feed_game_id: "fg-1",
      game_id: "g-1",
      sport_family: "basketball",
      league: "nba",
      sport: "nba",
      rev: "12",
      occurred_at_ms: 1700000000000,
      data: { homeScore: 102 },
    }],
    next_cursor: "cur-2",
    has_more: true,
  };
  const { impl, calls } = fakeFetch([
    (c) => (new URL(c.url).searchParams.get("limit") === "0" ? [422, { detail: [{ msg: "invalid limit" }] }] : [200, page]),
  ]);
  const kairos = createKairos({ dataUrl: "https://data.test", fetch: impl });

  const res = await kairos.data.sportsResources({
    dataset: "stats",
    resource: "boxscore",
    league: "nba",
    game_id: "g-1",
    limit: 10,
    cursor: "cur-1",
  });
  assert.equal(res.items[0].id, "res-1");
  assert.equal(res.has_more, true);
  assert.equal(res.next_cursor, "cur-2");
  const query = new URL(calls[0].url).searchParams;
  assert.equal(calls[0].path, "/sports/resources");
  assert.equal(query.get("dataset"), "stats");
  assert.equal(query.get("resource"), "boxscore");
  assert.equal(query.get("league"), "nba");
  assert.equal(query.get("game_id"), "g-1");
  assert.equal(query.get("limit"), "10");
  assert.equal(query.get("cursor"), "cur-1");

  await assert.rejects(
    kairos.data.sportsResources({ limit: 0 }),
    (err: unknown) => err instanceof KairosError && err.status === 422,
  );
});
