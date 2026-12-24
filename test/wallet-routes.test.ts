import { test } from "node:test";
import assert from "node:assert/strict";

import { ActionFailedError, KairosError, SafetyCheckError, TempoApprovalRequiredError, WaitTimeoutError, WalletClient, type Action, type RoutedOrderInput, type TempoTransaction, type WebhookType } from "../src/index.ts";
import { TEMPO_USDCE, encode, EVIL, hyperliquidOrderDoc, hyperliquidUsdTransferDoc, polymarketOrderDoc, predictfunOrderDoc, routedLegRequest } from "./bridge-docs.ts";
import { TOKEN, WALLET, fakeFetch, fakeWallet, loginRoutes, step } from "./helpers.ts";

const client = (impl: (url: string, init?: RequestInit) => Promise<Response>, provider = fakeWallet().provider, extra: object = {}) =>
  new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl, pollIntervalMs: 1, ...extra });

const leg = (fields: object = {}) => ({ role: "taker", venue: "polymarket", market: "polymarket:0xabc", outcome: "Yes", price: "0.5", size: "10", delivered: "10", timeInForce: "FAK", postOnly: false, expiresAt: null, clientOrderId: null, ...fields });
const rest = (fields: object = {}) => leg({ role: "maker", venue: "predictfun", price: "0.55", size: "15", delivered: "15", timeInForce: "GTD", expiresAt: 1900000000, ...fields });
const planOf = (legs: object[], fields: object = {}) => ({ linkId: "l", linkTitle: "T", side: "buy", requested: "25", planned: "25", unfilled: "0", blendedEffective: "0.53", stop: "filled", legs, notes: [], ...fields });
const signRequest = { method: "eth_signTypedData_v4", params: [WALLET, "{}"] };
const VENUE_CHAIN: Record<string, string | null> = { polymarket: "0x89", predictfun: "0x38", hyperliquid: "0xa4b1", kalshi: null };

/** Runs a routed order against `route` and reports whether the wallet was asked. */
async function route(order: RoutedOrderInput, plan: Record<string, any>, customReq?: object) {
  const firstLeg = Array.isArray(plan.legs) ? plan.legs[0] : undefined;
  const req = customReq ?? (firstLeg ? routedLegRequest(WALLET, firstLeg, (plan.side === "sell" ? "sell" : undefined) ?? order.side ?? "buy") : signRequest);
  const meta = firstLeg ? { venue: firstLeg.venue, chainId: VENUE_CHAIN[firstLeg.venue] ?? null, leg: { index: 1, of: plan.legs.length } } : {};
  const { impl, calls } = fakeFetch([
    (c) => (c.path === "/v3/actions" ? [200, step({ type: "routed_order", status: "needs_signature", request: req, route: plan, ...meta })] : [200, step({ type: "routed_order", status: "done", result: { legs: [] } })]),
  ]);
  const wallet = fakeWallet();
  let keyed = 0;
  const kalshiSigner = () => (keyed++, "c2ln");
  const error = await client(impl, wallet.provider, { kalshiSigner }).routedOrder(WALLET, order).then(() => undefined, (e: unknown) => e);
  return { error, signed: wallet.methods().length + keyed > 0, calls };
}

const GTD: RoutedOrderInput = { market: "polymarket:0xabc", outcome: "Yes", size: "25", limitPrice: 0.55, timeInForce: "GTD", expiresAt: 1900000000 };

test("routedOrder: a sell and a resting limit order go out in the wire's own terms", async () => {
  const sell = await route({ market: "m", outcome: "Yes", side: "sell", size: 10, maxPrice: 0.4 }, planOf([leg({ price: "0.41", size: "10" })], { side: "sell" }));
  assert.deepEqual([sell.error, sell.signed], [undefined, true]);
  assert.deepEqual((sell.calls[0].body as { action: Action }).action, { type: "routedOrder", market: "m", outcome: "Yes", side: "sell", size: "10", maxPrice: "0.4" });
  const buy = await route(GTD, planOf([leg(), rest()], { limitPrice: "0.55", sweepQuantity: "10", signatureCount: 2, unallocated: "0" }));
  assert.deepEqual([buy.error, buy.signed], [undefined, true]);
  assert.deepEqual((buy.calls[0].body as { action: Action }).action, { type: "routedOrder", market: "polymarket:0xabc", outcome: "Yes", timeInForce: "GTD", expiresAt: 1900000000, size: "25", limitPrice: "0.55" });
});

test("routedOrder: refuses a plan that breaks the price, size, side or time limits asked for, before signing", async () => {
  const sell: RoutedOrderInput = { market: "m", outcome: "Yes", side: "sell", size: 10, maxPrice: 0.4 };
  const cases: [string, RoutedOrderInput, object][] = [
    ["a buy over its limit", GTD, planOf([leg({ price: "0.56" })])],
    ["a buy over maxPrice", { market: "m", outcome: "Yes", size: 25, maxPrice: "0.49" }, planOf([leg()])],
    ["a sell under its floor", sell, planOf([leg({ price: "0.39" })], { side: "sell" })],
    ["the other side", sell, planOf([leg()])],
    ["more shares", GTD, planOf([leg({ delivered: "20" }), rest()])],
    ["more shares sold", sell, planOf([leg({ size: "11", delivered: undefined })], { side: "sell" })],
    ["a resting order nobody asked for", { market: "m", outcome: "Yes", size: 25 }, planOf([rest({ timeInForce: "GTC", expiresAt: null })])],
    ["a resting order with no end", GTD, planOf([rest({ timeInForce: "GTC", expiresAt: null })])],
    ["a later expiry", GTD, planOf([rest({ expiresAt: 1900000001 })])],
    ["two resting orders", GTD, planOf([rest({ size: "5", delivered: "5" }), rest({ size: "5", delivered: "5" })])],
    ["taking liquidity when post-only", { ...GTD, postOnly: true }, planOf([leg()])],
    ["a post-only order that may cross", { ...GTD, postOnly: true }, planOf([rest()])],
  ];
  for (const [what, order, plan] of cases) {
    const { error, signed } = await route(order, plan);
    assert.ok(error instanceof SafetyCheckError, `${what}: ${String(error)}`);
    assert.equal(signed, false, what);
  }
  const { impl } = fakeFetch([() => [200, step({ type: "routed_order", status: "needs_signature", request: signRequest, route: planOf([leg({ price: "0.9" })]) })]]);
  await assert.rejects(client(impl).prepareRoutedOrder(WALLET, GTD), SafetyCheckError, "a prepared route is checked too");
});

test("routedOrder: combinations the server refuses fail before a request", async () => {
  const { impl, calls } = fakeFetch([]);
  const c = client(impl);
  const base = { market: "m", outcome: "Yes", size: 1 };
  await assert.rejects(c.routedOrder(WALLET, { ...base, timeInForce: "GTC" }), /limitPrice/);
  await assert.rejects(c.routedOrder(WALLET, { ...base, postOnly: true }), /postOnly/);
  await assert.rejects(c.routedOrder(WALLET, { ...base, timeInForce: "GTD", limitPrice: 0.5 }), /expiresAt/);
  await assert.rejects(c.routedOrder(WALLET, { ...base, expiresAt: 1900000000 }), /expiresAt/);
  assert.equal(calls.length, 0);
});

test("routeQuote: prices a route or a perpetual under the wallet's login, API key included", async () => {
  const { impl, calls } = fakeFetch([...loginRoutes(), (c) => (c.path.endsWith("/route-quote") ? [200, planOf([leg()])] : undefined)]);
  const c = client(impl, fakeWallet().provider, { partnerId: undefined, apiKey: { clientId: "c", apiKey: "k", apiSecret: "s" } });
  const quote = await c.routeQuote(WALLET, { ...GTD, side: "buy", funding: { sourceChainId: "4217", sourceToken: TEMPO_USDCE, maxAmountRaw: "1", slippageBps: 50 } });
  assert.equal(quote.legs.length, 1);
  await c.routeQuote(WALLET, { product: "perpetual", asset: "BTC", side: "buy", baseQuantity: "0.001" });
  const sent = calls.filter((x) => x.path.endsWith("/route-quote"));
  assert.deepEqual(sent.map((x) => x.headers.authorization), [`SIWE ${TOKEN.token}`, `SIWE ${TOKEN.token}`]);
  assert.deepEqual([(sent[0].body as { limitPrice: string }).limitPrice, (sent[0].body as { funding: { maxGasCostRaw: string } }).funding.maxGasCostRaw], ["0.55", "0"]);
  assert.deepEqual(sent[1].body, { product: "perpetual", asset: "BTC", side: "buy", baseQuantity: "0.001" });
});

test("orderRecovery: follows the cursor alone through one snapshot, and starts afresh once when it expires", async () => {
  const from = new Date("2026-12-23T00:00:00Z");
  const until = "2026-12-23T06:00:00Z";
  const page = (snapshotId: string, id: string, nextCursor: string | null) => ({ snapshotId, from: from.toISOString(), until, expiresAt: until, records: [{ kind: "fill", fillId: id }], nextCursor });
  let captures = 0;
  const { impl, calls } = fakeFetch([
    (c) => {
      const cursor = new URL(c.url).searchParams.get("cursor");
      if (!cursor) return [200, page(`s${++captures}`, `${captures}a`, `s${captures}.100`)];
      return cursor === "s1.100" ? [410, { error: "snapshot expired" }] : [200, page("s2", "2b", null)];
    },
  ]);
  const c = client(impl);
  c.useCredentials(WALLET, TOKEN);
  const found = await c.orderRecovery(WALLET, { from, until });
  assert.equal(found.snapshotId, "s2");
  assert.deepEqual(found.records.map((r) => r.fillId), ["2a", "2b"]);
  assert.deepEqual(calls.map((x) => new URL(x.url).search), [
    "?from=2026-12-23T00%3A00%3A00.000Z&until=2026-12-23T06%3A00%3A00Z", "?cursor=s1.100", "?from=2026-12-23T00%3A00%3A00.000Z&until=2026-12-23T06%3A00%3A00Z", "?cursor=s2.100",
  ]);
  const gone = fakeFetch([() => [410, { error: "expired" }]]);
  const again = client(gone.impl);
  again.useCredentials(WALLET, TOKEN);
  await assert.rejects(again.orderRecovery(WALLET, { from, until }), (e: unknown) => e instanceof KairosError && e.status === 410);
  assert.equal(gone.calls.length, 2);
});

const MAX = (1n << 256n) - 1n;
const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const APPROVALS: TempoTransaction[] = [
  { step: "set_fee_token", chainId: "0x1079", to: "0xfeec000000000000000000000000000000000000", value: "0x0", data: "0xe7897444" + TEMPO_USDCE.slice(2).padStart(64, "0") },
  { step: "approve_permit2", chainId: "0x1079", to: TEMPO_USDCE, value: "0x0", data: encode("approve", PERMIT2, MAX) },
];

test("Tempo: status shows the balance on request, and a missing approval is a typed error carrying what to send", async () => {
  const source = { source: "tempo", chainId: "4217", token: TEMPO_USDCE, currency: "USDC.e", balance: "12.5", approved: false, approvals: APPROVALS };
  const { impl, calls } = fakeFetch([
    ...loginRoutes(),
    (c) => (c.path === `/v3/wallets/${WALLET}` ? [200, { wallet: WALLET, ready: true, next: null, fundingSources: [source] }] : [409, { error: "approve first", code: "TEMPO_APPROVAL_REQUIRED", approvals: APPROVALS }]),
  ]);
  const c = client(impl);
  assert.deepEqual((await c.status(WALLET, { include: "tempo" })).fundingSources, [source]);
  assert.equal(new URL(calls[0].url).search, "?include=tempo");
  const quote = c.quoteMove(WALLET, { from: { venue: "tempo", asset: "USDC.e" }, to: { venue: "polymarket", asset: "pUSD" }, amount: "5" });
  await assert.rejects(quote, (e: unknown) => e instanceof TempoApprovalRequiredError && e instanceof KairosError && e.approvals.length === 2);
});

test("approveTempo: sends each approval on Tempo once the one before it is mined", async () => {
  const order: string[] = [];
  let polls = 0;
  const wallet = fakeWallet({
    eth_sendTransaction: (p) => (order.push(`send ${(p[0] as { to: string }).to.slice(0, 6)}`), "0x" + String(order.length).repeat(64)),
    eth_getTransactionReceipt: () => (order.push("receipt"), ++polls === 1 ? null : { status: "0x1" }),
  });
  const hashes = await client(fakeFetch([]).impl, wallet.provider).approveTempo(WALLET, APPROVALS);
  assert.equal(hashes.length, 2);
  assert.deepEqual(order, ["send 0xfeec", "receipt", "receipt", "send 0x20c0", "receipt"]);
  assert.deepEqual(wallet.requests.find((r) => r.method === "wallet_switchEthereumChain")!.params, [{ chainId: "0x1079" }]);
  assert.deepEqual(wallet.requests.find((r) => r.method === "eth_sendTransaction")!.params, [{ from: WALLET, to: APPROVALS[0].to, data: APPROVALS[0].data, value: "0x0", chainId: "0x1079" }]);

  const reverted = fakeWallet({ eth_sendTransaction: () => "0x1", eth_getTransactionReceipt: () => ({ status: "0x0" }) });
  await assert.rejects(client(fakeFetch([]).impl, reverted.provider).approveTempo(WALLET, APPROVALS), /reverted/);
  assert.equal(reverted.methods().filter((m) => m === "eth_sendTransaction").length, 1);
  const slow = fakeWallet({ eth_sendTransaction: () => "0x1", eth_getTransactionReceipt: () => null });
  await assert.rejects(client(fakeFetch([]).impl, slow.provider, { timeoutMs: 5 }).approveTempo(WALLET, APPROVALS), WaitTimeoutError);
});

test("approveTempo: refuses any call but the two known ones", async () => {
  const [fee, approve] = APPROVALS;
  const cases: [string, TempoTransaction[]][] = [
    ["another spender", [{ ...approve, data: encode("approve", EVIL, MAX) }]],
    ["another token", [{ ...approve, to: EVIL }]],
    ["a transfer", [{ ...approve, data: encode("transfer", EVIL, 1n) }]],
    ["another fee token", [{ ...fee, data: "0xe7897444" + EVIL.slice(2).padStart(64, "0") }, approve]],
    ["another chain", [{ ...approve, chainId: "0x89" as never }]],
    ["native coin", [{ ...approve, value: "0x1" as never }]],
    ["an unknown step", [{ ...approve, step: "other" as never }]],
    ["a repeated step", [approve, approve]],
    ["nothing", []],
  ];
  for (const [what, approvals] of cases) {
    const wallet = fakeWallet();
    await assert.rejects(client(fakeFetch([]).impl, wallet.provider).approveTempo(WALLET, approvals), SafetyCheckError, what);
    assert.deepEqual(wallet.methods(), [], what);
  }
});

test("checkStep: runs before each prompt and can stop it", async () => {
  const { impl } = fakeFetch([(c) => (c.path === "/v3/actions" ? [200, step({ status: "needs_signature", request: signRequest })] : [200, step({ status: "done", result: {} })])]);
  const wallet = fakeWallet();
  const action: Action = { type: "perpCancel", venue: "hyperliquid_perps", clientOrderId: "a".repeat(32) };
  await assert.rejects(client(impl, wallet.provider).run(WALLET, action, { checkStep: () => { throw new Error("not this one"); } }), /not this one/);
  assert.deepEqual(wallet.methods(), []);
  const seen: string[] = [];
  await client(impl, wallet.provider).run(WALLET, action, { checkStep: (s) => void seen.push(s.id) });
  assert.deepEqual([seen, wallet.methods()], [["a1"], ["eth_signTypedData_v4"]]);
});

test("a body coded with an unknown funding or withdrawal outcome is outcome-unknown whatever its status", async () => {
  for (const code of ["PERPS_SETUP_OUTCOME_UNKNOWN", "PERPS_FUNDING_OUTCOME_UNKNOWN", "WITHDRAW_OUTCOME_UNKNOWN"]) {
    const { impl } = fakeFetch([() => [409, { error: "may have moved", code }]]);
    await assert.rejects(client(impl).getAction("x"), (e: unknown) => e instanceof KairosError && e.outcomeUnknown, code);
  }
});

// Compile-time: fields with a server default may be left out, and every emitted webhook type is known.
({ type: "perpOrder", venue: "hyperliquid_perps", instrument: "BTC", orderType: "limit", side: "buy", price: "1", quantity: "1" }) satisfies Action;
(["position.updated", "balance.updated", "transfer.completed", "transfer.failed", "move.completed", "move.failed", "sor_fee.accrued", "sor_fee.settled"]) satisfies WebhookType[];

test("routedOrder: validates venue signing payloads across Polymarket, Predict.fun, Hyperliquid, and Kalshi", async () => {
  const polyLeg = leg({ venue: "polymarket", price: "0.5", size: "10", delivered: "10" });
  const predLeg = leg({ venue: "predictfun", market: "predictfun:1", price: "0.5", size: "10", delivered: "10", timeInForce: "GTD", expiryPolicy: "session_bounded", expiresAt: 1900000000 });
  const hlLeg = leg({ venue: "hyperliquid", market: "hyperliquid:1", price: "0.5", size: "10", delivered: "10" });
  const kalshiLeg = leg({ venue: "kalshi", market: "kalshi:KX-1", price: "0.5", size: "10", delivered: "10" });
  const buyOrder: RoutedOrderInput = { market: "m", outcome: "Yes", size: 10, maxPrice: 0.55 };

  // Legitimate requests across all four venues (direct-holder Polymarket, session-bounded Predict.fun, Hyperliquid PlaceOrder & UsdClassTransfer, Kalshi).
  const okCases: [string, RoutedOrderInput, Record<string, any>, object][] = [
    ["Polymarket direct-holder", buyOrder, planOf([polyLeg]), { method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify(polymarketOrderDoc(WALLET, { side: "buy", price: "0.5", size: "10", direct: true }))] }],
    ["Predict.fun session-bounded GTC->GTD", { market: "m", outcome: "Yes", size: 10, limitPrice: 0.55, timeInForce: "GTC" }, planOf([predLeg]), routedLegRequest(WALLET, predLeg)],
    ["Hyperliquid PlaceOrder", buyOrder, planOf([hlLeg]), routedLegRequest(WALLET, hlLeg)],
    ["Hyperliquid perps-to-spot transfer on buy", buyOrder, planOf([hlLeg]), { method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify(hyperliquidUsdTransferDoc({ amount: "5.05" }))] }],
    ["Kalshi POST Yes order", buyOrder, planOf([kalshiLeg]), routedLegRequest(WALLET, kalshiLeg)],
    ["Kalshi POST No order", { ...buyOrder, outcome: "No" }, planOf([leg({ ...kalshiLeg, outcome: "No", price: "0.31" })]), routedLegRequest(WALLET, leg({ ...kalshiLeg, outcome: "No", price: "0.31" }))],
  ];
  for (const [what, order, plan, req] of okCases) {
    const res = await route(order, plan, req);
    assert.deepEqual([res.error, res.signed], [undefined, true], what);
  }

  // Hostile signing requests and plan attacks must all be refused before signing.
  const editDoc = (doc: any, fn: (d: any) => void) => { fn(doc); return { method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify(doc)] }; };
  const badCases: [string, RoutedOrderInput, Record<string, any>, object?][] = [
    ["eth_sendTransaction smuggled into routedOrder", buyOrder, planOf([polyLeg]), { method: "eth_sendTransaction", params: [{ from: WALLET, to: EVIL, value: "0x1", data: "0x" }] }],
    ["personal_sign smuggled into routedOrder", buyOrder, planOf([polyLeg]), { method: "personal_sign", params: ["0x01", WALLET] }],
    ["Polymarket wrong exchange", buyOrder, planOf([polyLeg]), editDoc(polymarketOrderDoc(WALLET, { side: "buy", price: "0.5", size: "10" }), (d) => (d.domain.verifyingContract = EVIL))],
    ["Polymarket overpaying makerAmount", buyOrder, planOf([polyLeg]), editDoc(polymarketOrderDoc(WALLET, { side: "buy", price: "0.5", size: "10" }), (d) => (d.message.contents.makerAmount = "9000000"))],
    ["Polymarket wrong side", buyOrder, planOf([polyLeg]), editDoc(polymarketOrderDoc(WALLET, { side: "buy", price: "0.5", size: "10" }), (d) => (d.message.contents.side = 1))],
    ["Polymarket wrong deposit wallet", buyOrder, planOf([polyLeg]), editDoc(polymarketOrderDoc(WALLET, { side: "buy", price: "0.5", size: "10" }), (d) => { d.message.verifyingContract = EVIL; d.message.contents.maker = EVIL; d.message.contents.signer = EVIL; })],
    ["Predict.fun wrong exchange", buyOrder, planOf([leg({ venue: "predictfun", price: "0.5", size: "10" })]), editDoc(predictfunOrderDoc(WALLET, { side: "buy", price: "0.5", size: "10" }), (d) => (d.domain.verifyingContract = EVIL))],
    ["Predict.fun overpaying makerAmount", buyOrder, planOf([leg({ venue: "predictfun", price: "0.5", size: "10" })]), editDoc(predictfunOrderDoc(WALLET, { side: "buy", price: "0.5", size: "10" }), (d) => (d.message.makerAmount = (9n * 10n ** 18n).toString()))],
    ["Predict.fun feeRateBps > 10000", buyOrder, planOf([leg({ venue: "predictfun", price: "0.5", size: "10" })]), editDoc(predictfunOrderDoc(WALLET, { side: "buy", price: "0.5", size: "10" }), (d) => (d.message.feeRateBps = "10001"))],
    ["Hyperliquid PlaceOrder wrong size", buyOrder, planOf([hlLeg]), editDoc(hyperliquidOrderDoc(WALLET, { market: "hyperliquid:1", outcome: "Yes", side: "buy", price: "0.5", size: "10", timeInForce: "FAK" }), (d) => (d.message.size = "999"))],
    ["Hyperliquid UsdClassTransfer toPerp true", buyOrder, planOf([hlLeg]), { method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify(hyperliquidUsdTransferDoc({ amount: "5", toPerp: true }))] }],
    ["Hyperliquid UsdClassTransfer huge amount", buyOrder, planOf([hlLeg]), { method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify(hyperliquidUsdTransferDoc({ amount: "500" }))] }],
    ["Hyperliquid UsdClassTransfer on sell", { market: "m", outcome: "Yes", side: "sell", size: 10 }, planOf([hlLeg], { side: "sell" }), { method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify(hyperliquidUsdTransferDoc({ amount: "5" }))] }],
    ["Kalshi DELETE instead of POST", buyOrder, planOf([kalshiLeg]), { method: "kalshi_sign_request", params: { accessKey: "k", httpMethod: "DELETE", path: "/trade-api/v2/portfolio/events/orders", canonicalTemplate: "{timestampMs}DELETE/trade-api/v2/portfolio/events/orders", body: { ticker: "KX-1", side: "bid", count: "1", price: "0.5000", time_in_force: "immediate_or_cancel" } } }],
    ["Kalshi wrong ticker", buyOrder, planOf([kalshiLeg]), { method: "kalshi_sign_request", params: { accessKey: "k", httpMethod: "POST", path: "/trade-api/v2/portfolio/events/orders", canonicalTemplate: "{timestampMs}POST/trade-api/v2/portfolio/events/orders", body: { ticker: "OTHER", side: "bid", count: "1", price: "0.5000", time_in_force: "immediate_or_cancel" } } }],
    ["Kalshi wrong book side", buyOrder, planOf([kalshiLeg]), { method: "kalshi_sign_request", params: { accessKey: "k", httpMethod: "POST", path: "/trade-api/v2/portfolio/events/orders", canonicalTemplate: "{timestampMs}POST/trade-api/v2/portfolio/events/orders", body: { ticker: "KX-1", side: "ask", count: "1", price: "0.5000", time_in_force: "immediate_or_cancel" } } }],
    ["Kalshi count over leg size", buyOrder, planOf([kalshiLeg]), { method: "kalshi_sign_request", params: { accessKey: "k", httpMethod: "POST", path: "/trade-api/v2/portfolio/events/orders", canonicalTemplate: "{timestampMs}POST/trade-api/v2/portfolio/events/orders", body: { ticker: "KX-1", side: "bid", count: "11", price: "0.5000", time_in_force: "immediate_or_cancel" } } }],
    ["Kalshi price over leg price", buyOrder, planOf([kalshiLeg]), { method: "kalshi_sign_request", params: { accessKey: "k", httpMethod: "POST", path: "/trade-api/v2/portfolio/events/orders", canonicalTemplate: "{timestampMs}POST/trade-api/v2/portfolio/events/orders", body: { ticker: "KX-1", side: "bid", count: "1", price: "0.6000", time_in_force: "immediate_or_cancel" } } }],
    ["Kalshi wrong time_in_force", buyOrder, planOf([kalshiLeg]), { method: "kalshi_sign_request", params: { accessKey: "k", httpMethod: "POST", path: "/trade-api/v2/portfolio/events/orders", canonicalTemplate: "{timestampMs}POST/trade-api/v2/portfolio/events/orders", body: { ticker: "KX-1", side: "bid", count: "1", price: "0.5000", time_in_force: "good_till_canceled" } } }],
    ["effectiveLimit over maxPrice", buyOrder, planOf([leg({ price: "0.5", effectiveLimit: "0.56" })])],
    ["GTD without expiresAt", GTD, planOf([rest({ expiresAt: null })])],
    ["unsupported timeInForce", buyOrder, planOf([leg({ timeInForce: "MKT" })])],
    ["empty route legs", buyOrder, planOf([])],
  ];
  for (const [what, order, plan, req] of badCases) {
    const { error, signed } = await route(order, plan, req);
    assert.ok(error instanceof SafetyCheckError, `${what}: ${String(error)}`);
    assert.equal(signed, false, what);
  }
  // Missing route on a needs_signature step is refused (kills checkRoute missing-route mutation).
  {
    const { impl } = fakeFetch([() => [200, step({ type: "routed_order", status: "needs_signature", request: routedLegRequest(WALLET, polyLeg) })]]);
    await assert.rejects(client(impl).routedOrder(WALLET, buyOrder), SafetyCheckError);
  }
});

test("routedOrder: a Hyperliquid GTD order is signed only with the approved end", async () => {
  const ends = 1900000000;
  const gtd = leg({ role: "maker", venue: "hyperliquid", market: "hyperliquid:1", price: "0.7", size: "16", delivered: "16", timeInForce: "GTD", expiresAt: ends });
  const order: RoutedOrderInput = { market: "hyperliquid:1", outcome: "Yes", size: 16, limitPrice: 0.7, timeInForce: "GTD", expiresAt: ends };
  const signing = (goodUntil: number | undefined, timeInForce = "GTD") => {
    const doc: any = hyperliquidOrderDoc(WALLET, { market: "hyperliquid:1", outcome: "Yes", side: "buy", price: "0.7", size: "16", timeInForce });
    if (goodUntil !== undefined) {
      const at = doc.types.PlaceOrder.findIndex((f: { name: string }) => f.name === "postOnly");
      doc.types.PlaceOrder.splice(at, 0, { name: "goodUntil", type: "uint256" });
      doc.message.goodUntil = goodUntil;
    }
    return { method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify(doc)] };
  };
  const good = await route(order, planOf([gtd]), signing(ends));
  assert.deepEqual([good.error, good.signed], [undefined, true]);
  for (const [what, req] of [["a later end", signing(ends + 1)], ["no end", signing(undefined)], ["GTC in a GTD plan", signing(ends, "GTC")]] as const) {
    const { error, signed } = await route(order, planOf([gtd]), req);
    assert.ok(error instanceof SafetyCheckError, `${what}: ${String(error)}`);
    assert.equal(signed, false, what);
  }
  const gtc = { ...gtd, timeInForce: "GTC", expiresAt: null };
  const extra = await route({ market: "hyperliquid:1", outcome: "Yes", size: 16, limitPrice: 0.7, timeInForce: "GTC" }, planOf([gtc]), signing(ends, "GTC"));
  assert.ok(extra.error instanceof SafetyCheckError && !extra.signed, "an end on an order that has none");
});

test("routedOrder: a Predict.fun GTD leg may end with the venue session, never after the plan's expiry", async () => {
  // As the server shows a resting leg, whose signed order ends at min(expiresAt, session end).
  const resting = rest({ market: "predictfun:1027194", estFee: "0", effectiveLimit: "0.55", estCost: "8.25", feeBillingScope: "per_leg", expiryPolicy: "session_bounded", size: "25", delivered: "25" });
  const signedUntil = (expiration: string) => {
    const doc = predictfunOrderDoc(WALLET, { side: "buy", price: "0.55", size: "25" });
    doc.message.expiration = expiration;
    return { method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify(doc)] };
  };
  const cases: [string, string, boolean][] = [
    ["the expiry asked for", "1900000000", true],
    ["the session end", "1899913000", true],
    ["later than asked", "1900000001", false],
    ["no end at all", "0", false],
  ];
  for (const [what, expiration, ok] of cases) {
    const { error, signed } = await route(GTD, planOf([resting]), signedUntil(expiration));
    assert.deepEqual([error === undefined, error instanceof SafetyCheckError, signed], [ok, !ok, ok], `${what}: ${String(error)}`);
  }
});

test("routedOrder: compares a plan's effective price at the 6 decimals it is shown with", async () => {
  const buy: RoutedOrderInput = { market: "m", outcome: "Yes", size: 10, maxPrice: 2 / 3 };
  const sell: RoutedOrderInput = { market: "m", outcome: "Yes", side: "sell", size: 10, maxPrice: 1 / 3 };
  const cases: [RoutedOrderInput, object, boolean][] = [
    [buy, planOf([leg({ price: "0.65", effectiveLimit: "0.666667" })]), true],
    [buy, planOf([leg({ price: "0.65", effectiveLimit: "0.666668" })]), false],
    [sell, planOf([leg({ price: "0.35", effectiveLimit: "0.333333" })], { side: "sell" }), true],
    [sell, planOf([leg({ price: "0.35", effectiveLimit: "0.333332" })], { side: "sell" }), false],
  ];
  for (const [order, plan, ok] of cases) {
    const { error, signed } = await route(order, plan);
    assert.deepEqual([error === undefined, signed], [ok, ok], `${JSON.stringify(plan)}: ${String(error)}`);
  }
});

test("routedOrder: signs no setup in the middle of a route, and says to run it", async () => {
  const typed = (primaryType: string, message: object, domain: object = { name: "ClobAuthDomain", version: "1", chainId: 137 }) =>
    ({ method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify({ types: {}, primaryType, domain, message })] });
  const cases: [string, object][] = [
    ["polymarket", typed("ClobAuth", { address: WALLET, timestamp: "1", nonce: 1, message: "This message attests that I control the given wallet" })],
    ["polymarket", typed("Batch", { wallet: WALLET, nonce: "1", deadline: "1900000000", calls: [] }, { name: "DepositWallet", version: "1", chainId: 137, verifyingContract: WALLET })],
    ["predictfun", { method: "personal_sign", params: ["0x506c65617365", WALLET] }],
    ["predictfun", { method: "wallet_sendCalls", params: [{ version: "2.0.0", chainId: "0x38", from: WALLET, atomicRequired: false, calls: [{ to: EVIL, data: "0x", value: "0x0" }] }] }],
    ["hyperliquid", typed("HyperliquidTransaction:ApproveAgent", { hyperliquidChain: "Mainnet", agentAddress: EVIL, agentName: "kairos", nonce: 1 }, { name: "HyperliquidSignTransaction", version: "1", chainId: 42161 })],
  ];
  for (const [venue, request] of cases) {
    const { error, signed } = await route({ market: "m", outcome: "Yes", size: 10 }, planOf([leg({ venue })]), request);
    assert.ok(error instanceof SafetyCheckError && /run `setup` and route again/.test(error.message), `${venue}: ${String(error)}`);
    assert.equal(signed, false);
  }
});

test("resumeAction: checks a route only through the step prepareRoutedOrder returned, or a checkStep", async () => {
  const hostile = { method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify(polymarketOrderDoc(WALLET, { side: "buy", price: "0.9", size: "10" }))] };
  const plan = planOf([leg(), leg({ venue: "predictfun" })]);
  const asking = (index: number, request: object) => step({ id: "r1", type: "routed_order", status: "needs_signature", route: plan, leg: { index, of: 2 }, request });
  const run = async (resume: (c: WalletClient, prepared: Awaited<ReturnType<WalletClient["prepareRoutedOrder"]>>) => Promise<unknown>) => {
    let answers = 0;
    const { impl } = fakeFetch([
      (c) => (c.path === "/v3/actions" || c.method === "GET" ? [200, asking(1, routedLegRequest(WALLET, leg()))] : undefined),
      () => [200, ++answers === 1 ? asking(1, hostile) : step({ id: "r1", type: "routed_order", status: "done", result: { legs: [] } })],
    ]);
    const c = client(impl);
    return resume(c, await c.prepareRoutedOrder(WALLET, { market: "m", outcome: "Yes", size: 20 })).then(() => "signed", (e: unknown) => (e instanceof SafetyCheckError ? "refused" : String(e)));
  };
  assert.equal(await run((c, prepared) => c.resumeAction(prepared)), "refused");
  assert.equal(await run((c, prepared) => c.resumeAction(structuredClone(prepared))), "signed");
  assert.equal(await run(async (c) => c.resumeAction(await c.getAction("r1"))), "signed");
  assert.match(await run(async (c) => c.resumeAction(await c.getAction("r1"), { checkStep: () => { throw new Error("mine"); } })), /mine/);
});

test("prepareRoutedOrder + resumeAction: refuses leg-2 hostile requests, plan changes, and step id/type swaps", async () => {
  const leg1 = leg({ venue: "predictfun", market: "predictfun:1", price: "0.5", size: "5", delivered: "5" });
  const leg2 = leg({ venue: "polymarket", market: "polymarket:0xabc", price: "0.5", size: "5", delivered: "5" });
  const plan = planOf([leg1, leg2]);
  const order: RoutedOrderInput = { market: "m", outcome: "Yes", size: 10, maxPrice: 0.55 };

  // 1. Leg 2 hostile request refused during resumeAction.
  {
    const badPoly = polymarketOrderDoc(WALLET, { side: "buy", price: "0.5", size: "5" });
    badPoly.message.contents.makerAmount = "99000000";
    let calls = 0;
    const { impl } = fakeFetch([
      (c) => (c.path === "/v3/actions" ? [200, step({ id: "r1", type: "routed_order", status: "needs_signature", venue: "predictfun", chainId: "0x38", route: plan, leg: { index: 1, of: 2 }, request: routedLegRequest(WALLET, leg1) })] : undefined),
      (c) => (c.path === "/v3/actions/r1" ? [200, ++calls === 1
        ? step({ id: "r1", type: "routed_order", status: "needs_signature", venue: "polymarket", chainId: "0x89", route: plan, leg: { index: 2, of: 2 }, request: { method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify(badPoly)] } })
        : step({ id: "r1", type: "routed_order", status: "done", result: { legs: [] } })] : undefined),
    ]);
    const wallet = fakeWallet();
    const c = client(impl, wallet.provider);
    const prepared = await c.prepareRoutedOrder(WALLET, order);
    await assert.rejects(c.resumeAction(prepared), SafetyCheckError);
    assert.equal(wallet.methods().filter((m) => m === "eth_signTypedData_v4").length, 1);
  }
  // 2. Plan changes mid-action (after initial working step) -> ActionFailedError.
  {
    const changed = planOf([leg1, leg({ ...leg2, price: "0.51" })]);
    let posts = 0;
    const { impl } = fakeFetch([
      (c) => (c.path === "/v3/actions" ? [200, step({ id: "r1", type: "routed_order", status: "working" })] : undefined),
      (c) => (c.method === "GET" ? [200, step({ id: "r1", type: "routed_order", status: "needs_signature", venue: "predictfun", chainId: "0x38", route: plan, leg: { index: 1, of: 2 }, request: routedLegRequest(WALLET, leg1) })] : undefined),
      (c) => (c.method === "POST" ? [200, ++posts === 1
        ? step({ id: "r1", type: "routed_order", status: "needs_signature", venue: "polymarket", chainId: "0x89", route: changed, leg: { index: 2, of: 2 }, request: routedLegRequest(WALLET, leg2) })
        : step({ id: "r1", type: "routed_order", status: "done", result: { legs: [] } })] : undefined),
    ]);
    const c = client(impl);
    const prepared = await c.prepareRoutedOrder(WALLET, order);
    await assert.rejects(c.resumeAction(prepared), (e: unknown) => e instanceof ActionFailedError && /plan changed/.test(e.message));
  }
  // 3. Server swaps step.id mid-action -> ActionFailedError.
  {
    let posts = 0;
    const { impl } = fakeFetch([
      (c) => (c.path === "/v3/actions" ? [200, step({ id: "r1", type: "routed_order", status: "needs_signature", venue: "predictfun", chainId: "0x38", route: plan, leg: { index: 1, of: 2 }, request: routedLegRequest(WALLET, leg1) })] : undefined),
      (c) => (c.method === "POST" ? [200, ++posts === 1
        ? step({ id: "r2", type: "routed_order", status: "needs_signature", venue: "polymarket", chainId: "0x89", route: plan, leg: { index: 2, of: 2 }, request: routedLegRequest(WALLET, leg2) })
        : step({ id: "r2", type: "routed_order", status: "done", result: { legs: [] } })] : undefined),
    ]);
    const c = client(impl);
    const prepared = await c.prepareRoutedOrder(WALLET, order);
    await assert.rejects(c.resumeAction(prepared), (e: unknown) => e instanceof ActionFailedError && /changed the action/.test(e.message));
  }
  // 4. MOVE_OUTCOME_UNKNOWN, SUBMISSION_OUTCOME_UNKNOWN, and OUTCOME_UNKNOWN report outcomeUnknown, and looping prompts stop.
  for (const code of ["MOVE_OUTCOME_UNKNOWN", "SUBMISSION_OUTCOME_UNKNOWN", "OUTCOME_UNKNOWN"]) {
    assert.equal(new ActionFailedError(step({ status: "failed", error: "unknown", errorCode: code }) as never).outcomeUnknown, true, code);
    assert.equal(new KairosError(503, "unknown", { code }).outcomeUnknown, true, code);
  }
  {
    let n = 0;
    const { impl } = fakeFetch([() => [200, step({ id: "loop", type: "order", status: "needs_signature", request: { method: "eth_signTypedData_v4", params: [WALLET, JSON.stringify({ n: ++n })] } })]]);
    await assert.rejects(client(impl).order(WALLET, { market: "m", outcome: "Yes", side: "buy", price: "0.5", size: "1" }), (e: unknown) => e instanceof ActionFailedError && e.outcomeUnknown);
  }
});

test("orderRecovery stops on a repeating cursor, and approveTempo honors abort and 0x01 receipt status", async () => {
  const from = "2026-12-23T00:00:00Z";
  const until = "2026-12-23T06:00:00Z";
  const { impl } = fakeFetch([() => [200, { snapshotId: "s1", from, until, expiresAt: until, records: [], nextCursor: "same" }]]);
  const c = client(impl);
  c.useCredentials(WALLET, TOKEN);
  await assert.rejects(c.orderRecovery(WALLET, { from, until }), (e: unknown) => e instanceof KairosError && e.status === 502);

  // Tempo receipt "0x01" succeeds and uppercase wallet is lowercased.
  const okWallet = fakeWallet({ eth_sendTransaction: () => "0x" + "1".repeat(64), eth_getTransactionReceipt: () => ({ status: "0x01" }) });
  const hashes = await client(fakeFetch([]).impl, okWallet.provider).approveTempo(WALLET.toUpperCase().replace("0X", "0x"), [APPROVALS[1]]);
  assert.equal(hashes.length, 1);
  assert.equal((okWallet.requests.find((r) => r.method === "eth_sendTransaction")!.params![0] as { from: string }).from, WALLET);

  // Abort during receipt polling rejects with the abort reason rather than swallowing it.
  const ac = new AbortController();
  const abortWallet = fakeWallet({
    eth_sendTransaction: () => "0x" + "2".repeat(64),
    eth_getTransactionReceipt: () => {
      ac.abort(new Error("stop polling"));
      throw ac.signal.reason;
    },
  });
  await assert.rejects(client(fakeFetch([]).impl, abortWallet.provider).approveTempo(WALLET, [APPROVALS[1]], { signal: ac.signal }), /stop polling/);
});

