import { test } from "node:test";
import assert from "node:assert/strict";
import { constants, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";

import { ActionFailedError, SafetyCheckError, WalletClient, type KalshiSignRequest, type Step } from "../src/index.ts";
import { routedLegRequest } from "./bridge-docs.ts";
import { WALLET, fakeFetch, fakeWallet, step, type Call } from "./helpers.ts";

const ORDERS = "/trade-api/v2/portfolio/events/orders";
const leg = { venue: "kalshi", market: "kalshi:KX-1", outcome: "Yes", price: "0.5", size: "10", delivered: "10", timeInForce: "FAK", postOnly: false, role: "taker", expiresAt: null, clientOrderId: null };
const ask = (httpMethod: string, path: string, extra: object = {}) =>
  ({ method: "kalshi_sign_request", params: { accessKey: "k-1", httpMethod, path, canonicalTemplate: `{timestampMs}${httpMethod}${path}`, algorithms: ["ed25519", "rsa-pss-sha256"], ...extra } });
const needs = (request: object, fields: object = {}) => step({ status: "needs_signature", venue: "kalshi", request, ...fields });
const make = (impl: (url: string, init?: RequestInit) => Promise<Response>, kalshiSigner?: (r: KalshiSignRequest) => string | Promise<string>, provider = fakeWallet().provider) =>
  new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl, pollIntervalMs: 1, kalshiSigner });
const order = { market: "kalshi:KX-1", outcome: "Yes", side: "buy" as const, price: "0.5", size: "10" };
const answered = (calls: Call[]) => calls.filter((c) => c.path === "/v3/actions/a1" && c.method === "POST").map((c) => (c.body as { kalshiSignature: { timestampMs: string; signature: string } }).kalshiSignature);

test("Kalshi: an order is signed with the trading key over the time, method and path, and never by the wallet", async () => {
  const ed = generateKeyPairSync("ed25519");
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pss = (key: KeyObject) => ({ key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 });
  const signers: [string, (m: string) => string, (m: string, s: Buffer) => boolean][] = [
    ["ed25519", (m) => sign(null, Buffer.from(m), ed.privateKey).toString("base64"), (m, s) => verify(null, Buffer.from(m), ed.publicKey, s)],
    ["rsa-pss", (m) => sign("sha256", Buffer.from(m), pss(rsa.privateKey)).toString("base64"), (m, s) => verify("sha256", Buffer.from(m), pss(rsa.publicKey), s)],
  ];
  for (const [name, signIt, check] of signers) {
    const seen: KalshiSignRequest[] = [];
    const { impl, calls } = fakeFetch([(c) => [200, c.path === "/v3/actions" ? needs(ask("POST", ORDERS, { body: { ticker: "KX-1" } })) : step({ status: "done", result: { orderId: "o1" } })]]);
    const wallet = fakeWallet();
    await make(impl, (r) => (seen.push(r), signIt(r.message)), wallet.provider).order(WALLET, order);
    const [sent] = answered(calls);
    assert.ok(check(`${sent.timestampMs}POST${ORDERS}`, Buffer.from(sent.signature, "base64")), name);
    assert.ok(Math.abs(Date.now() - Number(sent.timestampMs)) < 10_000, name);
    assert.deepEqual([seen[0].accessKey, seen[0].body], ["k-1", { ticker: "KX-1" }], name);
    assert.deepEqual(wallet.methods(), [], name);
  }
});

test("Kalshi: cancels are signed, one or many, and nothing else on the account is", async () => {
  const cancelled = (path: string, method = "DELETE", extra: object = {}) => fakeFetch([(c) => [200, c.path === "/v3/actions" ? needs(ask(method, path, extra), { type: "cancel" }) : step({ type: "cancel", status: "done", result: { cancelled: ["x"] } })]]);
  for (const path of [`${ORDERS}/3f0c-11`, `${ORDERS}/batched`]) {
    const { impl, calls } = cancelled(path);
    await make(impl, () => "c2ln").cancel(WALLET, ["o1"]);
    assert.equal(answered(calls).length, 1, path);
  }
  const bad: [string, string, string, object?][] = [
    ["placing an order in a cancel", ORDERS, "POST"],
    ["another endpoint", "/trade-api/v2/portfolio/subaccounts/transfer", "DELETE"],
    ["a nested path", `${ORDERS}/x/amend`, "DELETE"],
    ["a query in the path", `${ORDERS}/x?y=1`, "DELETE"],
    ["a template for another call", `${ORDERS}/x`, "DELETE", { canonicalTemplate: "{timestampMs}POST/trade-api/v2/portfolio/transfer" }],
    ["no key id", `${ORDERS}/x`, "DELETE", { accessKey: "" }],
  ];
  for (const [what, path, method, extra] of bad) {
    let signed = 0;
    const { impl } = cancelled(path, method, extra);
    await assert.rejects(make(impl, () => (signed++, "c2ln")).cancel(WALLET, ["o1"]), SafetyCheckError, what);
    assert.equal(signed, 0, what);
  }
  const { impl } = fakeFetch([() => [200, needs(ask("DELETE", `${ORDERS}/x`))]]);
  await assert.rejects(make(impl, () => "c2ln").order(WALLET, order), SafetyCheckError, "a cancel inside an order");
});

test("Kalshi: a routed order completes its Kalshi leg, and without a signer is refused before any leg is signed", async () => {
  const plan = { linkId: "l", linkTitle: "T", side: "buy", requested: "20", planned: "20", unfilled: "0", blendedEffective: "0.5", stop: "filled", legs: [{ ...leg, venue: "hyperliquid", market: "hyperliquid:1" }, leg], notes: [] };
  const routed = (i: number) => needs(routedLegRequest(WALLET, plan.legs[i]), { type: "routed_order", route: plan, venue: plan.legs[i].venue, chainId: i ? null : "0xa4b1", leg: { index: i + 1, of: 2 } });
  const server = () => {
    let answers = 0;
    return fakeFetch([(c) => [200, c.path === "/v3/actions" ? routed(0) : ++answers === 1 ? routed(1) : step({ type: "routed_order", status: "done", result: { legs: [] } })]]);
  };
  const input = { market: "kalshi:KX-1", outcome: "Yes", size: 20, maxPrice: 0.55 };
  const ok = server();
  const wallet = fakeWallet();
  await make(ok.impl, () => "c2ln", wallet.provider).routedOrder(WALLET, input);
  assert.equal(wallet.methods().filter((m) => m === "eth_signTypedData_v4").length, 1);
  assert.equal(answered(ok.calls).at(-1)?.signature, "c2ln");
  const without = server();
  const idle = fakeWallet();
  await assert.rejects(make(without.impl, undefined, idle.provider).routedOrder(WALLET, input), (e: unknown) => e instanceof ActionFailedError && /kalshiSigner/.test(e.message));
  assert.deepEqual(idle.methods(), []);
});

test("Kalshi: a lost reply re-sends a fresh signature as it is, and signs a stale one again", async (t) => {
  for (const [age, signatures] of [[0, 1], [16_000, 2]] as const) {
    let signed = 0;
    let posts = 0;
    let shift = 0;
    const real = Date.now;
    const { impl, calls } = fakeFetch([
      (c) => (c.path === "/v3/actions" ? [200, needs(ask("POST", ORDERS))] : undefined),
      (c) => {
        if (c.method === "GET") return [200, needs(ask("POST", ORDERS))];
        if (++posts > 1) return [200, step({ status: "done", result: { orderId: "o1" } })];
        shift = age;
        return [502, { error: "gone" }];
      },
    ]);
    const clock = t.mock.method(Date, "now", () => real() + shift);
    await make(impl, () => `c2ln${signed++}aaa`).order(WALLET, order);
    clock.mock.restore();
    const sent = answered(calls);
    assert.deepEqual([signed, sent.length, new Set(sent.map((s) => s.signature)).size], [signatures, 2, signatures], `${age} ms old`);
  }
});

test("Kalshi: setup binds the trading key id and public key, and a signer must return base64", async () => {
  const { impl, calls } = fakeFetch([() => [200, step({ type: "setup", status: "done", result: { ready: true } })]]);
  await make(impl).setup(WALLET, { venues: ["kalshi"], kalshi: { tradingKeyId: "k-1", publicKeyPem: "PEM" } });
  assert.deepEqual((calls[0].body as { action: unknown }).action, { type: "setup", venues: ["kalshi"], kalshi: { tradingKeyId: "k-1", publicKeyPem: "PEM" } });
  // Setup with an EVM personal_sign binding step works without kalshiSigner.
  const bindWallet = fakeWallet();
  const bind = fakeFetch([
    (c) => [200, c.path === "/v3/actions" ? step({ type: "setup", status: "needs_signature", venue: "kalshi", chainId: null, request: { method: "personal_sign", params: ["0x6869", WALLET] } }) : step({ type: "setup", status: "done", result: { ready: true } })],
  ]);
  await make(bind.impl, undefined, bindWallet.provider).setup(WALLET, { venues: ["kalshi"], kalshi: { tradingKeyId: "k-1" } });
  assert.deepEqual(bindWallet.methods(), ["personal_sign"]);
  for (const badSig of ["0xnot base64", "", "abc", "a=", "c2ln=", "===="]) {
    const open = fakeFetch([() => [200, needs(ask("POST", ORDERS))]]);
    await assert.rejects(make(open.impl, () => badSig).order(WALLET, order), /base64/, `bad sig ${JSON.stringify(badSig)}`);
  }
  for (const goodSig of ["c2ln", "c2k=", "c2=="]) {
    const open = fakeFetch([(c) => [200, c.path === "/v3/actions" ? needs(ask("POST", ORDERS)) : step({ status: "done", result: { orderId: "o1" } })]]);
    await make(open.impl, () => goodSig).order(WALLET, order);
  }
  const open = fakeFetch([() => [200, needs(ask("POST", ORDERS))]]);
  await assert.rejects(make(open.impl).order(WALLET, order), /kalshiSigner/);
  assert.throws(() => new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", kalshiSigner: "nope" as never }), /kalshiSigner must be a function/);
});

test("Kalshi: refuses hostile kalshi_sign_request in non-order actions, spoofed step types, and mid-action type flips", async () => {
  const polyCondition = "0x" + "11".repeat(32);
  const hostile = (fields: object = {}, req: object = ask("POST", ORDERS)) => fakeFetch([() => [200, needs(req, fields)]]);
  const attacks: [string, (c: WalletClient) => Promise<unknown>][] = [
    ["POST order during setup (type=setup)", (c) => c.setup(WALLET, { venues: ["kalshi"] })],
    ["POST order during setup (spoofed type=order)", (c) => c.setup(WALLET, { venues: ["kalshi"] })],
    ["POST order during login (spoofed type=order)", (c) => c.login(WALLET)],
    ["POST order during combo (spoofed type=order)", (c) => c.combo(WALLET, { legs: ["1", "2"], side: "buy", amount: "10" })],
    ["POST order during Polymarket order", (c) => c.order(WALLET, { market: `polymarket:${polyCondition}`, outcome: "Yes", side: "buy", price: "0.5", size: "10" })],
    ["DELETE cancel during Kalshi order (spoofed type=cancel)", (c) => c.order(WALLET, order)],
    ["POST order during cancel (spoofed type=order)", (c) => c.cancel(WALLET, ["o1"])],
    ["DELETE cancel during cancelAll without venue", (c) => c.cancelAll(WALLET)],
    ["DELETE cancel during Polymarket-scoped cancel", (c) => c.cancel(WALLET, ["o1"], { venue: "polymarket" })],
    ["DELETE cancel during Polymarket-scoped cancelAll", (c) => c.cancelAll(WALLET, { venue: "polymarket" })],
    ["whitespace accessKey", (c) => c.order(WALLET, order)],
    ["array params", (c) => c.order(WALLET, order)],
    ["null params", (c) => c.order(WALLET, order)],
  ];
  const responses: [object, object][] = [
    [{ type: "setup" }, ask("POST", ORDERS)],
    [{ type: "order" }, ask("POST", ORDERS)],
    [{ type: "order" }, ask("POST", ORDERS)],
    [{ type: "order" }, ask("POST", ORDERS)],
    [{ type: "order" }, ask("POST", ORDERS)],
    [{ type: "cancel" }, ask("DELETE", `${ORDERS}/batched`)],
    [{ type: "order" }, ask("POST", ORDERS)],
    [{ type: "cancel" }, ask("DELETE", `${ORDERS}/batched`)],
    [{ type: "cancel" }, ask("DELETE", `${ORDERS}/batched`)],
    [{ type: "cancel" }, ask("DELETE", `${ORDERS}/batched`)],
    [{ type: "order" }, ask("POST", ORDERS, { accessKey: "   " })],
    [{ type: "order" }, { method: "kalshi_sign_request", params: [] }],
    [{ type: "order" }, { method: "kalshi_sign_request", params: null }],
  ];
  for (let i = 0; i < attacks.length; i++) {
    let signed = 0;
    const [what, runAttack] = attacks[i];
    const [fields, req] = responses[i];
    const { impl } = hostile(fields, req);
    await assert.rejects(runAttack(make(impl, () => (signed++, "c2ln"))), SafetyCheckError, what);
    assert.equal(signed, 0, what);
  }

  // Spoofed kalshi_sign_request during setup is refused with SafetyCheckError even when no kalshiSigner is configured.
  const noSignerHostile = hostile({ type: "order" }, ask("POST", ORDERS));
  await assert.rejects(make(noSignerHostile.impl).setup(WALLET, { venues: ["kalshi"] }), SafetyCheckError, "hostile kalshi_sign_request during setup without kalshiSigner");

  // Mid-action flip during direct resumeAction: setup starts working, then flips to type=order kalshi_sign_request.
  let signed = 0;
  const flip = fakeFetch([() => [200, needs(ask("POST", ORDERS), { id: "a1", type: "order" })]]);
  await assert.rejects(
    make(flip.impl, () => (signed++, "c2ln")).resumeAction(step({ id: "a1", type: "setup", status: "working", venue: "kalshi" }) as Step),
    SafetyCheckError,
    "mid-action step.type flip",
  );
  assert.equal(signed, 0);

  // Mid-action step.id swap after transient error.
  const idSwap = fakeFetch([
    (c) => (c.method === "POST" ? [502, { error: "gone" }] : [200, needs(ask("POST", ORDERS), { id: "a2", type: "order" })]),
  ]);
  await assert.rejects(
    make(idSwap.impl, () => "c2ln").resumeAction(needs(ask("POST", ORDERS), { id: "a1", type: "order" }) as Step),
    SafetyCheckError,
    "mid-action step.id swap",
  );
});

test("Kalshi: missing kalshiSigner is refused before anything is signed across order, cancel, cancelAll, and resumeAction", async () => {
  const inlineSetup = step({ id: "a1", type: "order", status: "needs_signature", venue: "kalshi", chainId: null, request: { method: "personal_sign", params: ["0x6869", WALLET] } });
  const flows: [string, (c: WalletClient) => Promise<unknown>][] = [
    ["order (kalshi:)", (c) => c.order(WALLET, order)],
    ["order (kalshi_offchain:)", (c) => c.order(WALLET, { ...order, market: "kalshi_offchain:KX-1" })],
    ["cancel with venue: kalshi", (c) => c.cancel(WALLET, ["o1"], { venue: "kalshi" })],
    ["cancel with venueOrderIds", (c) => c.cancel(WALLET, [], { venueOrderIds: ["v-1"] })],
    ["cancelAll with venue: kalshi", (c) => c.cancelAll(WALLET, { venue: "kalshi" })],
  ];
  for (const [what, invoke] of flows) {
    const wallet = fakeWallet();
    const { impl, calls } = fakeFetch([() => [200, inlineSetup]]);
    await assert.rejects(invoke(make(impl, undefined, wallet.provider)), /kalshiSigner/, what);
    assert.deepEqual(wallet.methods(), [], `${what}: no wallet signature`);
    assert.equal(calls.length, 0, `${what}: refused pre-flight`);
  }

  // Direct resumeAction on an inline-setup Kalshi order refuses before signing personal_sign.
  const wallet = fakeWallet();
  const { impl } = fakeFetch([() => [200, step({ status: "done" })]]);
  await assert.rejects(
    make(impl, undefined, wallet.provider).resumeAction(inlineSetup as Step),
    (e: unknown) => e instanceof ActionFailedError && /kalshiSigner/.test(e.message),
  );
  assert.deepEqual(wallet.methods(), []);

  // Unscoped cancel(orderIds) that resolves to Kalshi on the server refuses before signing.
  const wallet2 = fakeWallet();
  const resolvedCancel = fakeFetch([() => [200, needs(ask("DELETE", `${ORDERS}/v-1`), { type: "cancel" })]]);
  await assert.rejects(
    make(resolvedCancel.impl, undefined, wallet2.provider).cancel(WALLET, ["o1"]),
    (e: unknown) => e instanceof ActionFailedError && /kalshiSigner/.test(e.message),
  );
  assert.deepEqual(wallet2.methods(), []);
});

test("Kalshi: cancel supports venue / venueOrderIds and cancelAll supports venue: kalshi", async () => {
  const okCancel = (path: string) => fakeFetch([
    (c) => [200, c.path === "/v3/actions" ? needs(ask("DELETE", path), { type: "cancel" }) : step({ type: "cancel", status: "done", result: { cancelled: ["v-1"], failed: 0 } })],
  ]);

  const byVenueIds = okCancel(`${ORDERS}/batched`);
  await make(byVenueIds.impl, () => "c2ln").cancel(WALLET, [], { venue: "kalshi", venueOrderIds: ["v-1", "v-2"] });
  assert.deepEqual((byVenueIds.calls[0].body as { action: unknown }).action, { type: "cancel", venueOrderIds: ["v-1", "v-2"], venue: "kalshi" });

  const byVenueAndIds = okCancel(`${ORDERS}/v-1`);
  await make(byVenueAndIds.impl, () => "c2ln").cancel(WALLET, ["o1"], { venue: "kalshi" });
  assert.deepEqual((byVenueAndIds.calls[0].body as { action: unknown }).action, { type: "cancel", orderIds: ["o1"], venue: "kalshi" });

  const allKalshi = okCancel(`${ORDERS}/batched`);
  await make(allKalshi.impl, () => "c2ln").cancelAll(WALLET, { venue: "kalshi" });
  assert.deepEqual((allKalshi.calls[0].body as { action: unknown }).action, { type: "cancel", all: true, venue: "kalshi" });
  assert.equal(answered(allKalshi.calls).length, 1);
});

test("Kalshi: lost reply followed by working -> done never re-signs; working clears retry; backward clock jump re-signs", async (t) => {
  // Lost POST reply -> GET returns working -> GET returns done: signed once, posted once.
  let signed = 0;
  let gets = 0;
  const completed = fakeFetch([
    (c) => (c.path === "/v3/actions" ? [200, needs(ask("POST", ORDERS))] : undefined),
    (c) => {
      if (c.method === "POST") return [502, { error: "lost" }];
      return [200, ++gets === 1 ? step({ status: "working", venue: "kalshi" }) : step({ status: "done", result: { orderId: "o1" } })];
    },
  ]);
  await make(completed.impl, () => `c2ln${signed++}aaa`).order(WALLET, order);
  assert.equal(signed, 1);
  assert.equal(answered(completed.calls).length, 1);

  // Lost POST reply -> GET returns working -> GET returns needs_signature: working clears retry so it signs fresh.
  signed = 0;
  gets = 0;
  let posts = 0;
  const resetAfterWorking = fakeFetch([
    (c) => (c.path === "/v3/actions" ? [200, needs(ask("POST", ORDERS))] : undefined),
    (c) => {
      if (c.method === "POST") return ++posts === 1 ? [502, { error: "lost" }] : [200, step({ status: "done", result: { orderId: "o1" } })];
      return [200, ++gets === 1 ? step({ status: "working", venue: "kalshi" }) : needs(ask("POST", ORDERS))];
    },
  ]);
  await make(resetAfterWorking.impl, () => `c2ln${signed++}aaa`).order(WALLET, order);
  assert.equal(signed, 2);

  // Backward clock jump during retry forces a fresh signature.
  signed = 0;
  posts = 0;
  let shift = 0;
  const real = Date.now;
  const backward = fakeFetch([
    (c) => (c.path === "/v3/actions" ? [200, needs(ask("POST", ORDERS))] : undefined),
    (c) => {
      if (c.method === "GET") return [200, needs(ask("POST", ORDERS))];
      if (++posts > 1) return [200, step({ status: "done", result: { orderId: "o1" } })];
      shift = -16_000;
      return [502, { error: "gone" }];
    },
  ]);
  const clock = t.mock.method(Date, "now", () => real() + shift);
  await make(backward.impl, () => `c2ln${signed++}aaa`).order(WALLET, order);
  clock.mock.restore();
  assert.equal(signed, 2);
});

test("Kalshi: routedOrder checks Kalshi leg side, outcome, price, count, TIF, postOnly, expiry and accessKey", async () => {
  const runRoute = (
    input: Record<string, unknown>,
    plannedLeg: Record<string, unknown>,
    editReq?: (r: any) => void,
    side: "buy" | "sell" = (input.side as "buy" | "sell") ?? "buy",
  ) => {
    const req = routedLegRequest(WALLET, plannedLeg as any, side);
    editReq?.(req);
    const plan = { linkId: "l", linkTitle: "T", side, requested: String(input.size), planned: String(input.size), unfilled: "0", blendedEffective: plannedLeg.price, stop: "filled", legs: [plannedLeg], notes: [] };
    return fakeFetch([
      (c) => [200, c.path === "/v3/actions" ? needs(req, { type: "routed_order", route: plan, venue: "kalshi", chainId: null, leg: { index: 1, of: 1 } }) : step({ type: "routed_order", status: "done", result: { legs: [] } })],
    ]);
  };

  // Positive paths: Buy No, Sell Yes, Sell No, GTC+postOnly, GTD+expiresAt, IOC.
  const positives: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["buy No", { market: "kalshi:KX-1", outcome: "No", side: "buy", size: 10, maxPrice: 0.4 }, { ...leg, outcome: "No", price: "0.4" }],
    ["sell Yes", { market: "kalshi:KX-1", outcome: "Yes", side: "sell", size: 10, maxPrice: 0.5 }, { ...leg, outcome: "Yes", price: "0.5" }],
    ["sell No", { market: "kalshi:KX-1", outcome: "No", side: "sell", size: 10, maxPrice: 0.4 }, { ...leg, outcome: "No", price: "0.4" }],
    ["GTC postOnly", { market: "kalshi:KX-1", outcome: "Yes", side: "buy", size: 10, timeInForce: "GTC", limitPrice: 0.5, postOnly: true }, { ...leg, timeInForce: "GTC", postOnly: true }],
    ["GTD expiresAt", { market: "kalshi:KX-1", outcome: "Yes", side: "buy", size: 10, timeInForce: "GTD", limitPrice: 0.5, expiresAt: 1900000000 }, { ...leg, timeInForce: "GTD", expiresAt: 1900000000 }],
    ["IOC", { market: "kalshi:KX-1", outcome: "Yes", side: "buy", size: 10, timeInForce: "IOC", maxPrice: 0.5 }, { ...leg, timeInForce: "IOC" }],
  ];
  for (const [name, input, plannedLeg] of positives) {
    const { impl } = runRoute(input, plannedLeg);
    await make(impl, () => "c2ln").routedOrder(WALLET, input as any);
  }

  // Hostile routed Kalshi leg mutations must be refused with SafetyCheckError.
  const baseInput = { market: "kalshi:KX-1", outcome: "Yes", side: "buy" as const, size: 10, maxPrice: 0.55 };
  const badRoutes: [string, Record<string, unknown>, Record<string, unknown>, ((r: any) => void)?][] = [
    ["non-Yes/No outcome bypass", baseInput, { ...leg, outcome: "Trump" }, (r) => { r.params.body.side = "ask"; r.params.body.price = "0.99"; }],
    ["empty accessKey", baseInput, leg, (r) => { r.params.accessKey = "  "; }],
    ["wrong method", baseInput, leg, (r) => { r.method = "personal_sign"; }],
    ["wrong httpMethod", baseInput, leg, (r) => { r.params.httpMethod = "DELETE"; }],
    ["wrong path", baseInput, leg, (r) => { r.params.path = `${ORDERS}/x`; }],
    ["wrong canonicalTemplate", baseInput, leg, (r) => { r.params.canonicalTemplate = "bad"; }],
    ["non-kalshi leg market", baseInput, { ...leg, market: "polymarket:KX-1" }],
    ["wrong ticker", baseInput, leg, (r) => { r.params.body.ticker = "KX-OTHER"; }],
    ["flipped side on buy Yes", baseInput, leg, (r) => { r.params.body.side = "ask"; }],
    ["flipped side on buy No", { ...baseInput, outcome: "No" }, { ...leg, outcome: "No" }, (r) => { r.params.body.side = "bid"; }],
    ["wrong TIF", baseInput, leg, (r) => { r.params.body.time_in_force = "good_till_canceled"; }],
    ["missing post_only", { ...baseInput, timeInForce: "GTC", limitPrice: 0.5, postOnly: true }, { ...leg, timeInForce: "GTC", postOnly: true }, (r) => { r.params.body.post_only = false; }],
    ["unexpected post_only", baseInput, leg, (r) => { r.params.body.post_only = true; }],
    ["wrong GTD expiration_time", { ...baseInput, timeInForce: "GTD", limitPrice: 0.5, expiresAt: 1900000000 }, { ...leg, timeInForce: "GTD", expiresAt: 1900000000 }, (r) => { r.params.body.expiration_time = 1900000999; }],
    ["unexpected expiration_time", baseInput, leg, (r) => { r.params.body.expiration_time = 1900000000; }],
    ["count exceeds leg size", baseInput, leg, (r) => { r.params.body.count = "11"; }],
    ["zero count", baseInput, leg, (r) => { r.params.body.count = "0"; }],
    ["buy Yes price above leg", baseInput, leg, (r) => { r.params.body.price = "0.51"; }],
    ["sell Yes price below leg", { ...baseInput, side: "sell" }, leg, (r) => { r.params.body.price = "0.49"; }],
    ["buy No price below 1-leg", { ...baseInput, outcome: "No" }, { ...leg, outcome: "No", price: "0.4" }, (r) => { r.params.body.price = "0.59"; }],
    ["sell No price above 1-leg", { ...baseInput, outcome: "No", side: "sell" }, { ...leg, outcome: "No", price: "0.4" }, (r) => { r.params.body.price = "0.61"; }],
    ["price out of (0,1)", baseInput, leg, (r) => { r.params.body.price = "0"; }],
  ];
  for (const [what, input, plannedLeg, editReq] of badRoutes) {
    let signed = 0;
    const { impl } = runRoute(input, plannedLeg, editReq);
    await assert.rejects(make(impl, () => (signed++, "c2ln")).routedOrder(WALLET, input as any), SafetyCheckError, what);
    assert.equal(signed, 0, what);
  }

  // prepareRoutedOrder itself refuses empty accessKey on a Kalshi leg before any resumeAction call.
  const badPrepared = runRoute(baseInput, leg, (r) => { r.params.accessKey = "  "; });
  await assert.rejects(make(badPrepared.impl).prepareRoutedOrder(WALLET, baseInput as any), SafetyCheckError, "prepareRoutedOrder empty accessKey");
});
