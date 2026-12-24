import { test } from "node:test";
import assert from "node:assert/strict";

import { SafetyCheckError, WalletClient, type OnchainCall, type OnchainIntentTerms, type OnchainIntentView } from "../src/index.ts";
import { intentConsentRequest, intentNativeRequest } from "../src/onchain-intents.ts";
import { depositWalletsOf } from "../src/bridge-checks.ts";
import { valueHash } from "../src/common.ts";
import { ctfPositionId } from "../src/ctf-positions.ts";
import { keccak256, toHex, utf8 } from "../src/signing/keccak.ts";
import { CHECKSUMMED, TOKEN, fakeFetch, fakeWallet, loginRoutes, type Call } from "./helpers.ts";

const W = CHECKSUMMED.toLowerCase();
const D = depositWalletsOf(W)[0];
const DEPOSIT = "0x" + D.slice(2).toUpperCase();
const CONDITION = "0x" + "01".repeat(31) + "00";
const HASH = "0x" + "9a".repeat(32);
const ID = "00000000-0000-0000-0000-0000000000a1";
const CONSENT_SIG = "0x" + "c1".repeat(65);
const NATIVE_SIG = "0x" + "d2".repeat(65);

const PUSD = "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb";
const CTF = "0x4d97dcd97ec945f40cf65f87097ace5ea0476045";
const ADAPTER = "0xada100db00ca00073811820692005400218fce1f";
const ROUTER = "0x12121212006e4cd160d18e3f00711da5c3372600";
const POSITIONS = "0x006f54f7f9a22e0000cc2ab60031000000ae9fef";
const sel = (sig: string) => toHex(keccak256(utf8(sig))).slice(0, 10);
const w = (v: bigint | string) => (typeof v === "string" ? v.replace(/^0x/, "") : v.toString(16)).padStart(64, "0");

/** The two calls the server builds: approve the operator, then run the operation for `amount`. */
export function callsFor(operation: string, amount: bigint, outcome = 0): OnchainCall[] {
  const call = (target: string, data: string) => ({ target, value: "0", data });
  if (operation === "split") return [call(PUSD, sel("approve(address,uint256)") + w(ADAPTER) + w(amount)), call(ADAPTER, sel("splitPosition(address,bytes32,bytes32,uint256[],uint256)") + w(PUSD) + w(0n) + w(CONDITION) + w(160n) + w(amount) + w(2n) + w(1n) + w(2n))];
  if (operation === "merge") return [call(CTF, sel("setApprovalForAll(address,bool)") + w(ADAPTER) + w(1n)), call(ADAPTER, sel("mergePositions(address,bytes32,bytes32,uint256[],uint256)") + w(PUSD) + w(0n) + w(CONDITION) + w(160n) + w(amount) + w(2n) + w(1n) + w(2n))];
  return [call(POSITIONS, sel("setApprovalForAll(address,bool)") + w(ROUTER) + w(1n)), call(ROUTER, sel("redeem(bytes31,uint256,uint256)") + w(CONDITION.slice(2, 64) + "00") + w(BigInt(outcome)) + w(amount))];
}

/** The view the server returns: hash and both requests derived from the terms, with `edit` applied to the terms first. */
function viewFor(body: Record<string, any>, status: OnchainIntentView["intent"]["status"] = "needs_signatures", edit: (v: OnchainIntentView) => void = () => {}): OnchainIntentView {
  const terms: OnchainIntentTerms = {
    contractVersion: 1,
    id: "00000000-0000-0000-0000-0000000000a1",
    partnerId: "acme",
    audience: "https://exec.test",
    executionRegion: "us-east-1",
    signer: body.wallet,
    account: body.account,
    chainId: "137",
    market: `polymarket:${CONDITION}`,
    operation: body.operation,
    submissionOwner: body.submissionOwner,
    submissionEndpoint: "https://submit.test/submit",
    batch: { factory: "0x00000000000fb5c9adea0298d729a0cb3823cc07", nonce: "3", deadline: body.executeBefore, calls: callsFor(body.operation, BigInt(body.amountRaw), body.outcome) },
    effects: [
      { token: { kind: "erc20", contract: PUSD }, direction: "debit", amountRaw: body.amountRaw },
      { token: { kind: "erc1155", contract: CTF, tokenId: "1" }, direction: "credit", amountRaw: body.amountRaw },
      { token: { kind: "erc1155", contract: CTF, tokenId: "2" }, direction: "credit", amountRaw: body.amountRaw },
    ],
    dependencies: [],
    maxWalletGasCostRaw: "0",
    createdAt: "2026-10-28T12:00:00Z",
    executeBefore: body.executeBefore,
  };
  const view = { intent: { terms }, submission: { endpoint: "https://submit.test/submit", method: "POST", kind: "deposit_wallet_batch", body: {} } } as OnchainIntentView;
  view.intent = { terms, intentHash: "", status, committed: status !== "needs_signatures", dispatchClaimed: status === "reconciling" || status === "confirmed", transactionHash: null, proof: null };
  const seal = () => {
    view.intent.intentHash = valueHash(view.intent.terms);
    view.consentRequest = intentConsentRequest(view.intent.terms, view.intent.intentHash);
    view.nativeRequest = intentNativeRequest(view.intent.terms);
  };
  seal();
  const before = JSON.stringify(view.intent.terms);
  edit(view);
  // A server that rewrites the terms seals them again, so only the client-side rules can catch it.
  if (JSON.stringify(view.intent.terms) !== before) seal();
  return view;
}

function intentServer(edit?: (v: OnchainIntentView) => void) {
  let body: Record<string, any> = {};
  let reads = 0;
  return fakeFetch([
    ...loginRoutes(),
    (c: Call) => (c.method === "GET" && c.path === `/v3/wallets/${W}` ? [200, { wallet: W, ready: true, next: null, tradingWallet: DEPOSIT, venues: { polymarket: { ready: true, next: null, balance: "5", tradingWallet: DEPOSIT } } }] : undefined),
    (c: Call) => (c.method === "POST" && c.path === "/v3/onchain-intents" ? [200, viewFor((body = c.body as Record<string, any>), "needs_signatures", edit)] : undefined),
    (c: Call) => (c.method === "POST" && c.path === `/v3/onchain-intents/${ID}/execute` ? [200, viewFor(body, "ready")] : undefined),
    (c: Call) => (c.method === "GET" && c.path === `/v3/onchain-intents/${ID}` ? [200, viewFor(body, ++reads < 2 ? "reconciling" : "confirmed")] : undefined),
  ]);
}

const signer = () => {
  let n = 0;
  return fakeWallet({ eth_signTypedData_v4: () => (++n === 1 ? CONSENT_SIG : NATIVE_SIG) });
};

const onchainWith = (impl: (url: string, init?: RequestInit) => Promise<Response>, provider = fakeWallet().provider) =>
  new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl, pollIntervalMs: 1 }).onchain;

test("onchain.split: lowercase addresses, deposit wallet from status, Idempotency-Key, both signatures, Kairos submits, waits for confirmed", async () => {
  const { impl, calls } = intentServer();
  const wallet = signer();
  const before = Math.floor(Date.now() / 1000);
  const view = await onchainWith(impl, wallet.provider).split(CHECKSUMMED, CONDITION.toUpperCase().replace("0X", "0x"), 1_000_000n);

  assert.equal(view.intent.status, "confirmed");
  const prepare = calls.find((c) => c.path === "/v3/onchain-intents")!;
  const body = prepare.body as Record<string, any>;
  assert.match(prepare.headers["idempotency-key"], /^[0-9a-f-]{36}$/);
  assert.equal(prepare.headers.authorization, `SIWE ${TOKEN.token}`);
  assert.equal(body.wallet, W);
  assert.equal(body.account, D);
  assert.equal(body.operation, "split");
  assert.equal(body.amountRaw, "1000000");
  assert.equal(body.submissionOwner, "kairos");
  assert.equal(body.outcome, undefined);
  assert.deepEqual(body.dependencies, []);
  const deadline = Date.parse(body.executeBefore) / 1000;
  assert.ok(Number.isInteger(deadline) && deadline >= before + 959 && deadline <= before + 962);

  assert.deepEqual(wallet.methods(), ["personal_sign", "eth_chainId", "wallet_switchEthereumChain", "eth_signTypedData_v4", "eth_signTypedData_v4"]);
  assert.deepEqual(wallet.requests[2].params, [{ chainId: "0x89" }]);
  const execute = calls.filter((c) => c.path === `/v3/onchain-intents/${ID}/execute`);
  assert.equal(execute.length, 1);
  assert.deepEqual(execute[0].body, { intentHash: view.intent.intentHash, consentSignature: CONSENT_SIG, nativeSignature: NATIVE_SIG });
  assert.equal(calls.filter((c) => c.method === "GET" && c.path === `/v3/onchain-intents/${ID}`).length, 2);
});

test("onchain: refuses to sign an intent that debits a different amount or another account", async () => {
  for (const [what, edit] of [
    ["amount", (v: OnchainIntentView) => (v.intent.terms.effects[0].amountRaw = "2000000")],
    ["account", (v: OnchainIntentView) => (v.nativeRequest.params[1] = JSON.stringify({ domain: { verifyingContract: "0x" + "77".repeat(20) }, message: { wallet: D } }))],
    ["gas", (v: OnchainIntentView) => ((v.intent.terms as { maxWalletGasCostRaw: string }).maxWalletGasCostRaw = "1")],
    ["hash", (v: OnchainIntentView) => (v.intent.intentHash = HASH)],
    ["consent", (v: OnchainIntentView) => (v.consentRequest = intentConsentRequest({ ...v.intent.terms, partnerId: "other" }, v.intent.intentHash))],
    ["native nonce", (v: OnchainIntentView) => (v.nativeRequest = intentNativeRequest({ ...v.intent.terms, batch: { ...v.intent.terms.batch, nonce: "9" } }))],
    ["later", (v: OnchainIntentView) => (v.intent.terms.executeBefore = "2999-01-01T00:00:00Z")],
    ["operator", (v: OnchainIntentView) => (v.intent.terms.batch.calls[0].data = v.intent.terms.batch.calls[0].data.slice(0, 10) + "77".repeat(32) + v.intent.terms.batch.calls[0].data.slice(74))],
    ["approval token", (v: OnchainIntentView) => (v.intent.terms.batch.calls[0].target = "0x" + "44".repeat(20))],
    ["condition", (v: OnchainIntentView) => (v.intent.terms.batch.calls[1].data = v.intent.terms.batch.calls[1].data.replace(CONDITION.slice(2), "44".repeat(32)))],
    ["op amount", (v: OnchainIntentView) => (v.intent.terms.batch.calls[1].data = v.intent.terms.batch.calls[1].data.slice(0, 266) + "f".repeat(64) + v.intent.terms.batch.calls[1].data.slice(330))],
    ["extra transfer", (v: OnchainIntentView) => v.intent.terms.batch.calls.push({ target: "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb", value: "0", data: "0xa9059cbb" + "77".repeat(32) + "00".repeat(32) })],
    ["split for merge", (v: OnchainIntentView) => (v.intent.terms.batch.calls = callsFor("split", 1000000n))],
  ] as const) {
    const { impl, calls } = intentServer(edit);
    const wallet = signer();
    await assert.rejects(onchainWith(impl, wallet.provider).merge(CHECKSUMMED, `polymarket:${CONDITION}`, "1000000", { account: DEPOSIT }), (e: unknown) => e instanceof SafetyCheckError, what);
    assert.ok(!wallet.methods().includes("eth_signTypedData_v4"), `${what}: nothing signed`);
    assert.ok(!calls.some((c) => c.path.endsWith("/execute")));
  }
});

test("onchain.prepare: redeem needs an outcome; amounts and markets are checked first", async () => {
  const { impl, calls } = intentServer();
  const onchain = onchainWith(impl);
  const base = { wallet: CHECKSUMMED, account: DEPOSIT, market: CONDITION, amountRaw: "5" };
  await assert.rejects(onchain.prepare({ ...base, operation: "redeem" }), /outcome is required/);
  await assert.rejects(onchain.prepare({ ...base, operation: "split", outcome: 1 }), /only for redeem/);
  await assert.rejects(onchain.prepare({ ...base, operation: "split", amountRaw: "1.5" }), /amountRaw/);
  await assert.rejects(onchain.prepare({ ...base, operation: "split", market: "predictfun:1" }), /Polymarket/);
  assert.equal(calls.length, 0);

  await onchain.prepare({ ...base, operation: "redeem", outcome: 0, submissionOwner: "client" }, { idempotencyKey: "k-9" });
  const sent = calls.find((c) => c.path === "/v3/onchain-intents")!;
  assert.equal(sent.headers["idempotency-key"], "k-9");
  assert.equal((sent.body as { outcome: number }).outcome, 0);
  assert.equal((sent.body as { submissionOwner: string }).submissionOwner, "client");
});

test("onchain.redeem: sends the outcome from options with Kairos submission", async () => {
  const { impl, calls } = intentServer((v) => {
    v.intent.terms.effects = [
      { token: { kind: "erc20", contract: "0xc011" }, direction: "credit", amountRaw: "1000000" },
      { token: { kind: "erc1155", contract: "0x006f", tokenId: "1" }, direction: "debit", amountRaw: "1000000" },
    ];
  });
  const view = await onchainWith(impl, signer().provider).redeem(CHECKSUMMED, CONDITION, "1000000", { outcome: 1, account: DEPOSIT });
  assert.equal(view.intent.status, "confirmed");
  const body = calls.find((c) => c.path === "/v3/onchain-intents")!.body as Record<string, unknown>;
  assert.equal(body.operation, "redeem");
  assert.equal(body.outcome, 1);
  assert.equal(body.submissionOwner, "kairos");
  assert.ok(!calls.some((c) => c.path.startsWith("/v3/wallets/")), "account given, no status read");
});

test("onchain.report lowercases the hash; execute and get carry the token", async () => {
  const { impl, calls } = fakeFetch([...loginRoutes(), () => [200, {}]]);
  const onchain = onchainWith(impl);
  await onchain.report("i1", CHECKSUMMED, { intentHash: HASH, transactionHash: "0x" + "AB".repeat(32) });
  await onchain.execute("i1", CHECKSUMMED, { intentHash: HASH, consentSignature: CONSENT_SIG });
  const report = calls.find((c) => c.path === "/v3/onchain-intents/i1/reports")!;
  assert.deepEqual(report.body, { intentHash: HASH, transactionHash: "0x" + "ab".repeat(32) });
  assert.deepEqual(calls.find((c) => c.path.endsWith("/execute"))!.body, { intentHash: HASH, consentSignature: CONSENT_SIG });
  for (const c of calls.filter((c) => c.path.startsWith("/v3/onchain"))) assert.equal(c.headers.authorization, `SIWE ${TOKEN.token}`);
});

test("onchain: redeem checks the outcome the batch redeems", async () => {
  const { impl, calls } = intentServer((v) => (v.intent.terms.batch.calls = callsFor("redeem", 1000000n, 0)));
  await assert.rejects(onchainWith(impl, signer().provider).redeem(CHECKSUMMED, CONDITION, "1000000", { outcome: 1, account: DEPOSIT }), /another outcome/);
  assert.ok(!calls.some((c) => c.path.endsWith("/execute")));
});

test("onchain: a lost execute reply is retried (execute is idempotent) and a dropped read does not fail the wait", async () => {
  const { impl, calls } = intentServer();
  let failures = 0;
  const flaky = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if ((path.endsWith("/execute") && failures === 0) || (init?.method === "GET" && path.startsWith("/v3/onchain-intents/") && failures === 1)) {
      failures++;
      if (failures === 1) return new Response(JSON.stringify({ error: "gateway" }), { status: 502 });
      throw new TypeError("fetch failed");
    }
    return impl(url, init);
  };
  const view = await onchainWith(flaky, signer().provider).split(CHECKSUMMED, CONDITION, 1_000_000n, { account: DEPOSIT });
  assert.equal(view.intent.status, "confirmed");
  assert.equal(failures, 2);
  assert.equal(calls.filter((c) => c.path.endsWith("/execute")).length, 1, "the retry reached the server once");
});

// Generated by the server's onchain::Terms (order_execution_trade_plans), so drift in its encoding fails here.
test("intent hash and both signing requests match the server's own output", async () => {
  const { readFileSync } = await import("node:fs");
  const v = JSON.parse(readFileSync(new URL("./fixtures/onchain-intent-protocol.json", import.meta.url), "utf8"));
  const terms = v.intent.terms as OnchainIntentTerms;
  assert.equal(valueHash(terms), v.intent.intentHash);
  assert.deepEqual(intentConsentRequest(terms, v.intent.intentHash), v.consentRequest);
  assert.deepEqual(intentNativeRequest(terms), v.nativeRequest);
});

test("onchain.split: accepts a 1-call split when pUSD allowance is already covered, still refuses 1-call merge/redeem", async () => {
  const { impl } = intentServer((v) => {
    v.intent.terms.batch.calls = [callsFor("split", 1000000n)[1]];
  });
  const view = await onchainWith(impl, signer().provider).split(CHECKSUMMED, CONDITION, 1_000_000n, { account: DEPOSIT });
  assert.equal(view.intent.status, "confirmed");

  const oneCallMerge = intentServer((v) => {
    v.intent.terms.batch.calls = [callsFor("merge", 1000000n)[1]];
  });
  await assert.rejects(onchainWith(oneCallMerge.impl, signer().provider).merge(CHECKSUMMED, CONDITION, 1_000_000n, { account: DEPOSIT }), SafetyCheckError);
});

test("onchain: refuses unowned deposit wallet from status, bad nonce, wrong chainId, mismatched deadline, and altered dependencies", async () => {
  const unowned = fakeFetch([
    ...loginRoutes(),
    (c: Call) => (c.method === "GET" && c.path === `/v3/wallets/${W}` ? [200, { wallet: W, ready: true, next: null, tradingWallet: "0x1111111111111111111111111111111111111111" }] : undefined),
    (c: Call) => (c.method === "POST" && c.path === "/v3/onchain-intents" ? [200, viewFor(c.body as Record<string, any>)] : undefined),
  ]);
  const w0 = signer();
  await assert.rejects(onchainWith(unowned.impl, w0.provider).split(CHECKSUMMED, CONDITION, 1_000_000n), /another account/);
  assert.ok(!w0.methods().includes("eth_signTypedData_v4"));

  for (const [what, edit] of [
    ["wrong chainId", (v: OnchainIntentView) => (v.intent.terms.chainId = "1" as never)],
    ["mismatched batch deadline", (v: OnchainIntentView) => (v.intent.terms.batch.deadline = "2999-01-01T00:00:00Z")],
    ["altered dependencies", (v: OnchainIntentView) => (v.intent.terms.dependencies = [{ intentId: "other" } as never])],
    ["malformed batch nonce", (v: OnchainIntentView) => (v.intent.terms.batch.nonce = "not-a-uint")],
  ] as [string, (v: OnchainIntentView) => void][]) {
    const { impl, calls } = intentServer(edit);
    const wallet = signer();
    await assert.rejects(onchainWith(impl, wallet.provider).split(CHECKSUMMED, CONDITION, 1_000_000n, { account: DEPOSIT }), SafetyCheckError, what);
    assert.ok(!wallet.methods().includes("eth_signTypedData_v4"), what);
    assert.ok(!calls.some((c) => c.path.endsWith("/execute")), what);
  }
});

// Live Polymarket V1 markets (standard, neg-risk, seed<P, and a V1 condition ending in 00) and their published token ids.
const V1 = [
  { name: "standard", adapter: ADAPTER, collateral: "0x2791bca1f2de4661ed88a30c99a7a9449aa84174", condition: "0x6176cc868c8893cf431ae1e8103d4d4c1fcfcf239c3b3415b672151337125884", ids: [53233529358602879115478722993262404502732073224174276202211965211706009589067n, 76350537296247188972152277947349396667408693228883257954471424426267688952517n] },
  { name: "neg-risk", adapter: "0xada2005600dec949baf300f4c6120000bdb6eaab", collateral: "0x3a3bd7bb9528e159577f7c2e685cc81a765002e2", condition: "0x50ba3b2af740147e567c7f30a03e47fd7ecb3349ad074d6474f69a4bb78cca37", ids: [115485050905874461220249308404072778478835015611003953366814384952159981969953n, 57722603281378748009838406244351716042300145150280739089166919058703400500647n] },
  { name: "seed-below-p", adapter: ADAPTER, collateral: "0x2791bca1f2de4661ed88a30c99a7a9449aa84174", condition: "0x2232353eadccd26a40d742e78710cbbe11b4a4edea3de0f1ec0ffaea09ded474", ids: [39205608908244924548518560473016670390371373444267844135299168432895228066110n, 90551269545871706045280592586496698591076110260711967028537806986277843558771n] },
  { name: "ends-in-00", adapter: ADAPTER, collateral: "0x2791bca1f2de4661ed88a30c99a7a9449aa84174", condition: "0xf07d6177e9b12995958e1e9591514625dd36f268272bb7f1fd50a4ebcd443f00", ids: [20856232218462908647934156023046484389120971210559970852641953102200997574466n, 77178442568152143618929145752539780427750514143541384963069225651661305258015n] },
];

test("ctfPositionId: derives the token ids Polymarket publishes", () => {
  for (const m of V1) assert.deepEqual([ctfPositionId(m.collateral, m.condition, 0), ctfPositionId(m.collateral, m.condition, 1)], m.ids, m.name);
});

/** The server's V1 redemption: approve the adapter, move the exact balances to it, redeem. */
function v1Redeem(v: OnchainIntentView, m: (typeof V1)[number], balances: [bigint, bigint], ids = m.ids, payout = "1000000"): void {
  const call = (target: string, data: string) => ({ target, value: "0", data });
  const t = v.intent.terms;
  t.market = `polymarket:${m.condition}`;
  t.batch.calls = [
    call(CTF, sel("setApprovalForAll(address,bool)") + w(m.adapter) + w(1n)),
    call(CTF, sel("safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)") + [D, m.adapter, 160n, 256n, 352n, 2n, ids[0], ids[1], 2n, balances[0], balances[1], 0n].map(w).join("")),
    call(m.adapter, sel("redeemPositions(address,bytes32,bytes32,uint256[])") + [PUSD, 0n, m.condition, 128n, 2n, 1n, 2n].map(w).join("")),
  ];
  t.effects = [
    { token: { kind: "erc20", contract: PUSD }, direction: "credit", amountRaw: payout },
    ...ids.map((id, i) => ({ token: { kind: "erc1155" as const, contract: CTF, tokenId: id.toString() }, direction: "debit" as const, amountRaw: balances[i].toString() })).filter((e) => e.amountRaw !== "0"),
  ];
}

test("onchain.redeem: a V1 market redeems its whole position, both outcomes included", async () => {
  for (const m of V1) {
    for (const [outcome, balances, payout] of [
      [0, [1000000n, 0n], "1000000"],
      [0, [1000000n, 250000n], "1000000"],
      [1, [0n, 1000000n], "1000000"],
      [1, [250000n, 1000000n], "500000"],
    ] as [0 | 1, [bigint, bigint], string][]) {
      const { impl } = intentServer((v) => v1Redeem(v, m, balances, m.ids, payout));
      const view = await onchainWith(impl, signer().provider).redeem(CHECKSUMMED, m.condition, "1000000", { outcome, account: DEPOSIT });
      assert.equal(view.intent.status, "confirmed", `${m.name} outcome=${outcome} ${balances}`);
    }
  }
});

test("onchain.redeem: refuses a V1 batch that moves, approves or pays anything else", async () => {
  const [m, other] = V1;
  const good: [bigint, bigint] = [1000000n, 250000n];
  const swap = (v: OnchainIntentView, i: number, from: string, to: string) => {
    const c = v.intent.terms.batch.calls[i];
    assert.ok(c.data.includes(from));
    c.data = c.data.replace(from, to);
  };
  const evil = "00000000000000000000000000000000000000ee";
  const cases: [string, (v: OnchainIntentView) => void][] = [
    ["another market's tokens", (v) => v1Redeem(v, m, good, other.ids)],
    ["tokens to another address", (v) => (v1Redeem(v, m, good), swap(v, 1, w(m.adapter), w(evil)))],
    ["tokens from another account", (v) => (v1Redeem(v, m, good), swap(v, 1, w(D), w(evil)))],
    ["wrong approval target", (v) => (v1Redeem(v, m, good), (v.intent.terms.batch.calls[0].target = POSITIONS))],
    ["another operator", (v) => (v1Redeem(v, m, good), swap(v, 0, w(m.adapter), w(evil)))],
    ["wrong pin target", (v) => (v1Redeem(v, m, good), (v.intent.terms.batch.calls[1].target = POSITIONS))],
    ["another adapter", (v) => (v1Redeem(v, m, good), (v.intent.terms.batch.calls[2].target = "0x" + evil))],
    ["another condition", (v) => (v1Redeem(v, m, good), swap(v, 2, w(m.condition), w(other.condition)))],
    ["another amount", (v) => v1Redeem(v, m, [2000000n, 0n])],
    ["wrong outcome", (v) => v1Redeem(v, m, [250000n, 1000000n])],
    ["short pin calldata", (v) => (v1Redeem(v, m, good), (v.intent.terms.batch.calls[1].data = "0x2eb2c2d6"))],
    ["truncated pin missing second balance", (v) => (v1Redeem(v, m, good), (v.intent.terms.batch.calls[1].data = v.intent.terms.batch.calls[1].data.slice(0, 10 + 64 * 10)))],
    ["non-hex calldata", (v) => (v1Redeem(v, m, good), (v.intent.terms.batch.calls[1].data = "0x" + "zz".repeat(388)))],
    ["trailing calldata", (v) => (v1Redeem(v, m, good), (v.intent.terms.batch.calls[1].data += "00"))],
    ["a fourth call", (v) => (v1Redeem(v, m, good), v.intent.terms.batch.calls.push(v.intent.terms.batch.calls[0]))],
    ["native coin", (v) => (v1Redeem(v, m, good), (v.intent.terms.batch.calls[2].value = "1"))],
    ["an unnamed debit", (v) => (v1Redeem(v, m, good), v.intent.terms.effects.pop())],
    ["a false debit", (v) => (v1Redeem(v, m, good), (v.intent.terms.effects[2].amountRaw = "1"))],
    ["debit with wrong contract", (v) => (v1Redeem(v, m, good), ((v.intent.terms.effects[1].token as any).contract = POSITIONS))],
    ["debit with null token", (v) => (v1Redeem(v, m, good), ((v.intent.terms.effects[1] as any).token = null))],
    ["missing pUSD credit", (v) => (v1Redeem(v, m, good), v.intent.terms.effects.shift())],
    ["zero pUSD credit", (v) => v1Redeem(v, m, good, m.ids, "0")],
    ["payout exceeding held balances", (v) => v1Redeem(v, m, good, m.ids, "1250001")],
    ["credit of wrong token", (v) => (v1Redeem(v, m, good), ((v.intent.terms.effects[0].token as any).contract = "0x" + evil))],
    ["credit with wrong token kind", (v) => (v1Redeem(v, m, good), ((v.intent.terms.effects[0].token as any) = { kind: "erc1155", contract: PUSD, tokenId: "1" }))],
    ["unknown effect direction", (v) => (v1Redeem(v, m, good), v.intent.terms.effects.push({ token: { kind: "erc20", contract: PUSD }, direction: "burn" as never, amountRaw: "1" }))],
  ];
  for (const [what, edit] of cases) {
    const { impl } = intentServer(edit);
    const wallet = signer();
    await assert.rejects(onchainWith(impl, wallet.provider).redeem(CHECKSUMMED, m.condition, "1000000", { outcome: 0, account: DEPOSIT }), SafetyCheckError, what);
    assert.ok(!wallet.methods().includes("eth_signTypedData_v4"), `${what}: nothing signed`);
  }
});

test("onchain.split: an unlimited pUSD approval is signed only for the two contracts trading needs it for", async () => {
  const MAX = 2n ** 256n - 1n;
  const NEG = V1[1].adapter;
  const router = (amount: bigint) => ({ target: ROUTER, value: "0", data: sel("split(bytes31,uint256)") + w(CONDITION) + w(amount) });
  const through = (target: string) => (v: OnchainIntentView) => {
    const op = target === ROUTER ? router(1000000n) : { ...callsFor("split", 1000000n)[1], target };
    v.intent.terms.batch.calls = [{ target: PUSD, value: "0", data: sel("approve(address,uint256)") + w(target) + w(MAX) }, op];
  };
  for (const target of [NEG, ROUTER]) {
    const { impl } = intentServer(through(target));
    assert.equal((await onchainWith(impl, signer().provider).split(CHECKSUMMED, CONDITION, 1_000_000n, { account: DEPOSIT })).intent.status, "confirmed", target);
  }
  const refused: [string, (v: OnchainIntentView) => void][] = [
    ["the standard adapter", through(ADAPTER)],
    ["another spender", (v) => (through(NEG)(v), (v.intent.terms.batch.calls[0].data = sel("approve(address,uint256)") + w("0x" + "ee".repeat(20)) + w(MAX)))],
    ["more than asked but not unlimited", (v) => (through(NEG)(v), (v.intent.terms.batch.calls[0].data = sel("approve(address,uint256)") + w(NEG) + w(MAX - 1n)))],
    ["another token", (v) => (through(NEG)(v), (v.intent.terms.batch.calls[0].target = "0x2791bca1f2de4661ed88a30c99a7a9449aa84174"))],
  ];
  for (const [what, edit] of refused) {
    const { impl } = intentServer(edit);
    await assert.rejects(onchainWith(impl, signer().provider).split(CHECKSUMMED, CONDITION, 1_000_000n, { account: DEPOSIT }), SafetyCheckError, what);
  }
  // Unlimited pUSD approval is also refused on merge even for neg-risk adapter.
  const mergeWithUnlimited = intentServer((v) => {
    const op = { ...callsFor("merge", 1000000n)[1], target: NEG };
    v.intent.terms.batch.calls = [{ target: PUSD, value: "0", data: sel("approve(address,uint256)") + w(NEG) + w(MAX) }, op];
  });
  await assert.rejects(onchainWith(mergeWithUnlimited.impl, signer().provider).merge(CHECKSUMMED, CONDITION, 1_000_000n, { account: DEPOSIT }), SafetyCheckError, "unlimited on merge");
});
