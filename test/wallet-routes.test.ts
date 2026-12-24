import { test } from "node:test";
import assert from "node:assert/strict";

import { KairosError, SafetyCheckError, TempoApprovalRequiredError, WaitTimeoutError, WalletClient, type Action, type RoutedOrderInput, type TempoTransaction, type WebhookType } from "../src/index.ts";
import { TEMPO_USDCE, encode, EVIL } from "./bridge-docs.ts";
import { TOKEN, WALLET, fakeFetch, fakeWallet, loginRoutes, step } from "./helpers.ts";

const client = (impl: (url: string, init?: RequestInit) => Promise<Response>, provider = fakeWallet().provider, extra: object = {}) =>
  new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl, pollIntervalMs: 1, ...extra });

const leg = (fields: object = {}) => ({ role: "taker", venue: "polymarket", market: "polymarket:0xabc", outcome: "Yes", price: "0.5", size: "10", delivered: "10", timeInForce: "FAK", postOnly: false, expiresAt: null, clientOrderId: null, ...fields });
const rest = (fields: object = {}) => leg({ role: "maker", venue: "predictfun", price: "0.55", size: "15", delivered: "15", timeInForce: "GTD", expiresAt: 1900000000, ...fields });
const planOf = (legs: object[], fields: object = {}) => ({ linkId: "l", linkTitle: "T", side: "buy", requested: "25", planned: "25", unfilled: "0", blendedEffective: "0.53", stop: "filled", legs, notes: [], ...fields });
const signRequest = { method: "eth_signTypedData_v4", params: [WALLET, "{}"] };

/** Runs a routed order against `route` and reports whether the wallet was asked. */
async function route(order: RoutedOrderInput, plan: object) {
  const { impl, calls } = fakeFetch([
    (c) => (c.path === "/v3/actions" ? [200, step({ type: "routed_order", status: "needs_signature", request: signRequest, route: plan })] : [200, step({ type: "routed_order", status: "done", result: { legs: [] } })]),
  ]);
  const wallet = fakeWallet();
  const error = await client(impl, wallet.provider).routedOrder(WALLET, order).then(() => undefined, (e: unknown) => e);
  return { error, signed: wallet.methods().length > 0, calls };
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

