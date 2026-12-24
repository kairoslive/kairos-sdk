import { test } from "node:test";
import assert from "node:assert/strict";

import { KAIROS_FEE_TREASURY, WalletClient, type SponsoredTransaction } from "../src/index.ts";
import { sendSponsored, sponsoredCalls } from "../src/common.ts";
import { CHECKSUMMED, fakeFetch, fakeWallet, loginRoutes, type Call } from "./helpers.ts";

const WALLET = "0x00000000000000000000000000000000000000aa";
const HASH = (n: number) => "0x" + n.toString(16).padStart(64, "0");

const pfApprovals = {
  id: "s1",
  type: "setup",
  status: "needs_signature",
  request: {
    method: "wallet_sendCalls",
    params: [{ version: "2.0.0", chainId: "0x38", from: WALLET, atomicRequired: false, calls: [{ to: "0x1", data: "0xaa", value: "0x0" }, { to: "0x2", data: "0xbb", value: "0x0" }] }],
  },
  chainId: "0x38",
  fallbackRequests: [
    { method: "eth_sendTransaction", params: [{ from: WALLET, to: "0x1", data: "0xaa", value: "0x0" }] },
    { method: "eth_sendTransaction", params: [{ from: WALLET, to: "0x2", data: "0xbb", value: "0x0" }] },
  ],
  venue: "predictfun",
  description: "Approve Predict.fun trading",
  result: null,
  error: null,
};
const routedDeposit = {
  ...pfApprovals,
  request: { method: "eth_sendTransaction", params: [{ from: WALLET, to: "0x4cd00e387622c35bddb9b4c962c136462338bc31", data: "0xe8017952", value: "0x0", gas: "0x30d40", nonce: "0x7" }] },
  fallbackRequests: undefined,
};
const done = { id: "s1", type: "setup", status: "done", request: null, description: null, result: { ready: true, venues: {} }, error: null };

function server(first: object) {
  return fakeFetch([
    (c: Call) => (c.method === "POST" && c.path === "/v3/actions" ? ([200, first] as [number, unknown]) : undefined),
    (c: Call) => (c.method === "POST" && c.path === "/v3/actions/s1" ? ([200, done] as [number, unknown]) : undefined),
  ]);
}

function sponsor() {
  const sent: SponsoredTransaction[] = [];
  return { sent, send: async (tx: SponsoredTransaction) => (sent.push(tx), HASH(sent.length)) };
}

test("sponsored: approvals go through the sponsor one call each, and the wallet is never asked", async () => {
  const wallet = fakeWallet();
  const { impl, calls } = server(pfApprovals);
  const s = sponsor();
  await new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: wallet.provider, sponsorTransaction: s.send, fetch: impl }).setup(WALLET, { venues: ["predictfun"] });
  assert.deepEqual(wallet.methods(), []);
  assert.deepEqual(s.sent, [
    { chainId: 56, from: WALLET, to: "0x1", data: "0xaa", value: "0x0" },
    { chainId: 56, from: WALLET, to: "0x2", data: "0xbb", value: "0x0" },
  ]);
  assert.deepEqual(calls[1].body, { result: [HASH(1), HASH(2)] });
  assert.ok(calls.every((c) => c.headers["x-kairos-gas"] === "sponsored"), "every call tells Kairos the gas is sponsored");
});

test("sponsored: a single transaction answers with its hash, and gas, fee and nonce are left to the sponsor", async () => {
  const { impl, calls } = server(routedDeposit);
  const s = sponsor();
  await new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: fakeWallet().provider, sponsorTransaction: s.send, fetch: impl }).setup(WALLET);
  assert.deepEqual(s.sent, [{ chainId: 56, from: WALLET, to: "0x4cd00e387622c35bddb9b4c962c136462338bc31", data: "0xe8017952", value: "0x0" }]);
  assert.deepEqual(calls[1].body, { result: HASH(1) });
});

test("sponsored: signatures still come from the wallet", async () => {
  const wallet = fakeWallet();
  const signStep = { ...pfApprovals, request: { method: "personal_sign", params: ["0x6869", WALLET] }, fallbackRequests: undefined, chainId: null };
  const { impl, calls } = server(signStep);
  const s = sponsor();
  await new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: wallet.provider, sponsorTransaction: s.send, fetch: impl }).setup(WALLET);
  assert.deepEqual(wallet.methods(), ["personal_sign"]);
  assert.equal(s.sent.length, 0);
  assert.ok("signature" in (calls[1].body as object));
});

test("without a sponsor nothing changes: no gas header, and the wallet sends its own batch", async () => {
  const wallet = fakeWallet({ wallet_sendCalls: () => ({ id: "batch" }) });
  const { impl, calls } = server(pfApprovals);
  await new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: wallet.provider, fetch: impl }).setup(WALLET);
  assert.ok(wallet.methods().includes("wallet_sendCalls"));
  assert.ok(calls.every((c) => c.headers["x-kairos-gas"] === undefined));
});

test("sponsored: a sponsor that resolves to anything but a transaction hash fails the step before answering", async () => {
  for (const bad of [undefined, "", "0x1234", { hash: HASH(1) }]) {
    const { impl, calls } = server(pfApprovals);
    const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: fakeWallet().provider, sponsorTransaction: async () => bad as string, fetch: impl });
    await assert.rejects(client.setup(WALLET), /transaction hash/, JSON.stringify(bad));
    assert.equal(calls.length, 1, "no answer is posted");
  }
});

test("sponsored: a sponsor failure stops before the next call and posts nothing", async () => {
  const { impl, calls } = server(pfApprovals);
  let n = 0;
  const client = new WalletClient({
    baseUrl: "https://exec.test",
    partnerId: "acme",
    provider: fakeWallet().provider,
    sponsorTransaction: async () => {
      if (++n === 1) throw new Error("paymaster out of credits");
      return HASH(n);
    },
    fetch: impl,
  });
  await assert.rejects(client.setup(WALLET), /paymaster out of credits/);
  assert.equal(n, 1);
  assert.equal(calls.length, 1);
});

test("sponsored: Predict.fun fee settlements are sent by the sponsor", async () => {
  const USDT = "0x55d398326f99059ff775485246999027b3197955";
  const TREASURY = KAIROS_FEE_TREASURY.toLowerCase();
  const W = CHECKSUMMED.toLowerCase();
  const data = "0xa9059cbb" + TREASURY.slice(2).padStart(64, "0") + (12500000n).toString(16).padStart(64, "0");
  const base = {
    id: "s-predictfun", venue: "predictfun", holdingWallet: W, assetKey: `evm:56:${USDT}`, chainId: "56", token: USDT, treasury: TREASURY,
    decimals: 18, amountRaw: "12500000", transactionHash: null, expiresAt: null, failure: null,
  };
  const open = { ...base, status: "awaiting_signature", walletRequest: { kind: "transaction", chainId: "0x38", request: { method: "eth_sendTransaction", params: [{ from: W, to: USDT, value: "0x0", data, chainId: "0x38" }] } } };
  const { impl, calls } = fakeFetch([
    ...loginRoutes(),
    (c: Call) => (c.method === "POST" && c.path === "/v3/fees/settlements" ? ([200, open] as [number, unknown]) : undefined),
    (c: Call) => (c.method === "POST" && c.path === "/v3/fees/settlements/s-predictfun/answer" ? ([200, { ...base, status: "confirmed", walletRequest: null, transactionHash: HASH(1) }] as [number, unknown]) : undefined),
  ]);
  const wallet = fakeWallet();
  const s = sponsor();
  const settled = await new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: wallet.provider, sponsorTransaction: s.send, fetch: impl, pollIntervalMs: 1 }).fees.settle(CHECKSUMMED, "predictfun");
  assert.equal(settled.status, "confirmed");
  assert.deepEqual(wallet.methods(), ["personal_sign"], "the wallet only signs in");
  assert.deepEqual(s.sent, [{ chainId: 56, from: W, to: USDT, data, value: "0x0" }]);
  assert.deepEqual(calls.find((c) => c.path.endsWith("/answer"))!.body, { wallet: W, transactionHash: HASH(1) });
});

test("sponsoredCalls: refuses requests it cannot describe", () => {
  assert.throws(() => sponsoredCalls({ method: "eth_sendTransaction", params: [{ to: "0x1" }] }, "0x38"), /no wallet or chain/);
  assert.throws(() => sponsoredCalls({ method: "eth_sendTransaction", params: [{ from: WALLET, to: "0x1" }] }), /no wallet or chain/);
  assert.throws(() => sponsoredCalls({ method: "eth_sendTransaction", params: [{ from: WALLET, data: "0x" }] }, "0x38"), /no target/);
  assert.throws(() => sponsoredCalls({ method: "eth_sendTransaction", params: [{ from: WALLET, to: "0x1", value: "-1" }] }, "0x38"), /invalid value/);
  assert.throws(() => sponsoredCalls({ method: "wallet_sendCalls", params: [{ from: WALLET, chainId: "0x38", calls: [] }] }), /cannot sponsor/);
  assert.throws(() => sponsoredCalls({ method: "personal_sign", params: [{ from: WALLET }] }, "0x38"), /cannot sponsor/);
  assert.deepEqual(sponsoredCalls({ method: "eth_sendTransaction", params: [{ from: WALLET, to: "0x1", value: "10", chainId: "0x89" }] }, "0x38"), [
    { chainId: 137, from: WALLET, to: "0x1", data: "0x", value: "0xa" },
  ]);
});

const twoCalls = { method: "wallet_sendCalls", params: [{ from: WALLET, chainId: "0x38", calls: [{ to: "0x1", data: "0xaa" }, { to: "0x2", data: "0xbb" }] }] };

test("sendSponsored: a throttled call is asked again and the rest follow, each sent once", async () => {
  const asked: string[] = [];
  let refusals = 2;
  const sponsor = async (tx: SponsoredTransaction) => {
    asked.push(tx.to);
    if (tx.to === "0x2" && refusals-- > 0) throw Object.assign(new Error("Too many requests. Please wait to try again."), { status: 429, code: "too_many_requests" });
    return HASH(asked.length);
  };
  const hashes = await sendSponsored(sponsor, twoCalls, null, undefined, [1, 1, 1]);
  assert.deepEqual(asked, ["0x1", "0x2", "0x2", "0x2"]);
  assert.deepEqual(hashes, [HASH(1), HASH(4)]);
});

test("sendSponsored: a sponsor that stays throttled fails with its own error once the waits run out", async () => {
  let asked = 0;
  const sponsor = async () => {
    asked++;
    throw Object.assign(new Error("rate limited"), { status: 429 });
  };
  await assert.rejects(sendSponsored(sponsor, twoCalls, null, undefined, [1, 1]), /rate limited/);
  assert.equal(asked, 3);
});

test("sendSponsored: any other failure is never repeated, since the call may have been sent", async () => {
  let asked = 0;
  const sponsor = async () => {
    asked++;
    throw new Error("execution reverted");
  };
  await assert.rejects(sendSponsored(sponsor, twoCalls, null, undefined, [1, 1]), /execution reverted/);
  assert.equal(asked, 1);
});

test("sendSponsored: an abort during the wait stops before the call is asked again", async () => {
  const stop = new AbortController();
  let asked = 0;
  const sponsor = async () => {
    asked++;
    setTimeout(() => stop.abort(new Error("step expired")), 5);
    throw Object.assign(new Error("too many requests"), { status: 429 });
  };
  await assert.rejects(sendSponsored(sponsor, twoCalls, null, stop.signal, [10_000]), /step expired/);
  assert.equal(asked, 1);
});

test("sendSponsored: a throttled single transaction is never repeated, since it can move funds", async () => {
  let asked = 0;
  const sponsor = async () => {
    asked++;
    throw Object.assign(new Error("Too many requests"), { status: 429 });
  };
  const deposit = { method: "eth_sendTransaction", params: [{ from: WALLET, to: "0x1", data: "0xaa", value: "0x0", chainId: "0x38" }] };
  await assert.rejects(sendSponsored(sponsor, deposit, null, undefined, [1, 1]), /Too many requests/);
  assert.equal(asked, 1);
});
