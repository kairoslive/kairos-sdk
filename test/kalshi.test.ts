import { test } from "node:test";
import assert from "node:assert/strict";
import { constants, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";

import { ActionFailedError, SafetyCheckError, WalletClient, type KalshiSignRequest } from "../src/index.ts";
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
  const open = fakeFetch([() => [200, needs(ask("POST", ORDERS))]]);
  await assert.rejects(make(open.impl, () => "0xnot base64").order(WALLET, order), /base64/);
  await assert.rejects(make(open.impl).order(WALLET, order), /kalshiSigner/);
});
