import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

import { SafetyCheckError, WalletClient, type TradePlan, type TradePlanInput } from "../src/index.ts";
import { CHECKSUMMED, SIG, TOKEN, fakeFetch, fakeWallet, loginRoutes, type Call } from "./helpers.ts";
import { tradePlanAuthorization, tradePlanHash } from "../src/trade-plans.ts";
import { requestHash, typedDataRequest } from "../src/common.ts";
import { depositWalletsOf } from "../src/bridge-checks.ts";
import { EVIL, HYPER_USDC, TEMPO_USDCE, batchDoc, encode, hyperDocs, permit2Doc, permitDocs, sweepCall, type Doc } from "./bridge-docs.ts";

const W = CHECKSUMMED.toLowerCase();
const MARKET = "polymarket:0x" + "ab".repeat(32);
const HASH = "0x" + "cd".repeat(32);

const INPUT: TradePlanInput = { wallet: CHECKSUMMED, order: { market: MARKET, outcome: "yes", price: "0.05", size: "10" } };

const TRADING = depositWalletsOf(W)[0];
const EXCHANGE = "0xe111180000d2663c0091e4f400237545b87b996b";
const NEW_EXCHANGE = "0xe3333700ca9d93003f00f0f71f8515005f6c00aa";
const PREDICT_EXCHANGE = "0x8bc070bedab741406f4b1eb65a72bee27894b689";
const PUSD = "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb";
const USDT = "0x55d398326f99059ff775485246999027b3197955";
const SELL_INPUT: TradePlanInput = { wallet: CHECKSUMMED, order: { market: MARKET, outcome: "yes", side: "sell", price: "0.6", size: "10" } };
const ARB_USDC = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
const FUNDING = { sourceChainId: "42161", sourceToken: ARB_USDC, maxAmountRaw: "600000", slippageBps: 50 };
const unix = (at: string) => String(Date.parse(at) / 1000);
const units = (v: string, d: number) => {
  const [whole, fraction = ""] = v.split(".");
  return BigInt(whole + fraction.padEnd(d, "0").slice(0, d));
};
const fields = (names: string) => names.split(" ").map((field) => {
  const [name, type] = field.split(":");
  return { name, type };
});
const EIP712_DOMAIN = fields("name:string version:string chainId:uint256 verifyingContract:address");

/** The venue order the server asks the wallet to sign. */
function tradeDoc(p: TradePlan): Record<string, unknown> {
  const o = p.order;
  if (p.venue === "hyperliquid") {
    return {
      types: {
        EIP712Domain: fields("name:string version:string chainId:uint256"),
        PlaceOrder: fields(`wallet:address market:string outcome:string side:string price:string size:string timeInForce:string ${o.expiresAt ? "goodUntil:uint256 " : ""}postOnly:bool action:string expiresAt:uint256`),
      },
      primaryType: "PlaceOrder",
      domain: { name: "Kairos", version: "1", chainId: 42161 },
      message: { wallet: CHECKSUMMED, market: o.market, outcome: o.outcome, side: "buy", price: o.price, size: o.size, timeInForce: o.timeInForce, ...(o.expiresAt ? { goodUntil: Number(unix(o.expiresAt)) } : {}), postOnly: o.postOnly, action: p.id, expiresAt: Number(unix(p.tradeSubmitBefore)) },
    };
  }
  const sell = o.side === "sell";
  const shares = units(o.size, p.tradeBudget.decimals).toString();
  const makerAmount = sell ? shares : p.tradeBudget.notionalRaw;
  const takerAmount = sell ? p.tradeBudget.minProceedsRaw ?? "0" : shares;
  const side = sell ? 1 : 0;
  if (p.venue === "polymarket") {
    return {
      types: {
        EIP712Domain: EIP712_DOMAIN,
        Order: fields("salt:uint256 maker:address signer:address tokenId:uint256 makerAmount:uint256 takerAmount:uint256 side:uint8 signatureType:uint8 timestamp:uint256 metadata:bytes32 builder:bytes32"),
        TypedDataSign: fields("contents:Order name:string version:string chainId:uint256 verifyingContract:address salt:bytes32"),
      },
      primaryType: "TypedDataSign",
      domain: { name: "Polymarket CTF Exchange", version: "2", chainId: 137, verifyingContract: EXCHANGE },
      message: {
        contents: { salt: "7", maker: TRADING, signer: TRADING, tokenId: "123", makerAmount, takerAmount, side, signatureType: 3, timestamp: "1", metadata: HASH, builder: HASH },
        name: "DepositWallet",
        version: "1",
        chainId: 137,
        verifyingContract: TRADING,
        salt: "0x" + "00".repeat(32),
      },
    };
  }
  return {
    types: {
      EIP712Domain: EIP712_DOMAIN,
      Order: fields("salt:uint256 maker:address signer:address taker:address tokenId:uint256 makerAmount:uint256 takerAmount:uint256 expiration:uint256 nonce:uint256 feeRateBps:uint256 side:uint8 signatureType:uint8"),
    },
    primaryType: "Order",
    domain: { name: "predict.fun CTF Exchange", version: "1", chainId: 56, verifyingContract: PREDICT_EXCHANGE },
    message: { salt: "7", maker: W, signer: W, taker: "0x" + "00".repeat(20), tokenId: "123", makerAmount, takerAmount, expiration: o.expiresAt ? unix(o.expiresAt) : "0", nonce: "0", feeRateBps: "0", side, signatureType: 0 },
  };
}

function walletRequest(id: string, purpose: "trade" | "funding" | "second_funding", chainId: string, doc: unknown) {
  return { id, purpose, kind: "signature" as const, signer: W, chainId, request: typedDataRequest(W, doc), requestHash: "", collectAfter: [], executeAfter: [] as string[], status: "ready" as const, actionable: true };
}

/** Seal like the server: hash each request, hash the plan, then put the plan authorization first. */
function seal(p: TradePlan): void {
  p.requests = p.requests.filter((r) => r.purpose !== "plan");
  for (const r of p.requests) r.requestHash = requestHash(r.request);
  p.planHash = tradePlanHash(p);
  const chain = p.requests.find((r) => r.purpose === "trade")!.chainId!;
  const request = tradePlanAuthorization(p, BigInt(chain));
  p.requests.unshift({ id: "plan", purpose: "plan", kind: "signature", signer: W, chainId: chain, request, requestHash: requestHash(request), collectAfter: [], executeAfter: [], status: "ready", actionable: true });
}

/**
 * The plan a server would prepare for `body`. `edit` mimics a server that rewrites the plan and seals it consistently;
 * `tamper` changes it after sealing.
 */
function planFor(body: Record<string, any>, edit: (p: TradePlan) => void = () => {}, tamper: (p: TradePlan) => void = () => {}, docs: (d: any, id: string) => void = () => {}): TradePlan {
  const venue = body.order.market.split(":")[0];
  const decimals = venue === "predictfun" ? 18 : 6;
  const proceeds = (units(body.order.price, decimals) * units(body.order.size, decimals)) / 10n ** BigInt(decimals);
  const sell = body.order.side === "sell";
  const notional = sell ? units(body.order.size, decimals) : proceeds;
  const fee = sell ? (notional * 75n + 9999n) / 10000n : 16750n;
  const plan: TradePlan = {
    contractVersion: 1,
    id: "00000000-0000-0000-0000-000000000001",
    planHash: "",
    revision: "0",
    wallet: body.wallet,
    partnerId: "acme",
    audience: "https://exec.test",
    interactionMode: "single_batch",
    submission: { funding: "kairos", trade: "kairos" },
    status: "needs_signatures",
    venue,
    tradeExecutionRegion: "us-east-1",
    order: { ...body.order, outcome: venue === "hyperliquid" ? "#110" : body.order.outcome === "yes" ? "Yes" : body.order.outcome },
    tradingWallet: venue === "polymarket" ? TRADING : W,
    tradePayloadDigest: HASH,
    tradeBudget: {
      collateral: venue === "hyperliquid"
        ? { kind: "hypercore", environment: "mainnet", ledger: "spot", token: "USDC" }
        : { kind: "evm", chainId: venue === "predictfun" ? "56" : "137", token: venue === "predictfun" ? USDT : PUSD },
      decimals, notionalRaw: notional.toString(), maxCollateralFeeRaw: fee.toString(), maxPlatformFeeBps: 75,
      maxDebitRaw: sell ? "0" : (notional + fee).toString(), existingSpendableRaw: "0",
      ...(sell ? { minProceedsRaw: proceeds.toString() } : {}),
    },
    funding: null,
    createdAt: "2026-10-28T12:00:00Z",
    executeBefore: body.tradeSubmitBefore,
    tradeSubmitBefore: body.tradeSubmitBefore,
    requests: [],
    execution: { committed: false, phase: "collecting", fundingStatus: "not_required", tradeStatus: "not_started" },
    error: null,
  };
  if (body.funding) {
    plan.funding = {
      sourceChainId: body.funding.sourceChainId, sourceToken: body.funding.sourceToken, sourceDecimals: 6, quoteId: "q1", providerRequestId: HASH, amountInRaw: "520000", maxGasCostRaw: "0",
      destination: plan.tradeBudget.collateral, destinationDecimals: 6, recipient: plan.tradingWallet, refundRecipient: W, requiredArrivalRaw: "516750", minimumArrivalRaw: "516750", expectedArrivalRaw: "518000",
      quoteExpiresAt: body.tradeSubmitBefore, fundingSubmitBefore: body.tradeSubmitBefore, maxAmountRaw: body.funding.maxAmountRaw, slippageBps: body.funding.slippageBps,
    };
  }
  edit(plan);
  const chain = { polymarket: "0x89", predictfun: "0x38", hyperliquid: "0xa4b1" }[plan.venue];
  const doc = (d: any, id: string) => (docs(d, id), d);
  const funding = plan.funding
    ? permitDocs(W, ARB_USDC, 42161, plan.funding.amountInRaw, unix(plan.tradeSubmitBefore), docs).map((d, i) => walletRequest(`funding-${i + 1}`, "funding", "0xa4b1", d))
    : [];
  plan.requests = [...funding, { ...walletRequest("trade", "trade", chain, doc(tradeDoc(plan), "trade")), executeAfter: funding.map((f) => f.id) }];
  seal(plan);
  tamper(plan);
  return plan;
}

const PLAN = "/v3/trade-plans/00000000-0000-0000-0000-000000000001";

/** prepare → (execute) → two reads: trade_pending, then completed. */
function planServer(edit?: (p: TradePlan) => void, tamper?: (p: TradePlan) => void, docs?: (d: any, id: string) => void) {
  let prepared: TradePlan | undefined;
  let reads = 0;
  const committed = (status: TradePlan["status"], tradeStatus: string) => ({
    ...prepared!,
    status,
    execution: { ...prepared!.execution, committed: true, phase: status === "completed" ? "finished" : "trade", tradeStatus, ...(status === "completed" ? { orderId: "o1" } : {}) },
  });
  const routes = [
    ...loginRoutes(),
    (c: Call) => (c.method === "POST" && c.path === "/v3/trade-plans" ? ([200, (prepared = planFor(c.body as Record<string, any>, edit, tamper, docs))] as [number, unknown]) : undefined),
    (c: Call) => (c.method === "POST" && c.path === `${PLAN}/execute` ? ([200, committed("trade_pending", "not_started")] as [number, unknown]) : undefined),
    (c: Call) => (c.method === "GET" && c.path === PLAN ? ([200, ++reads < 2 ? committed("trade_pending", "unknown") : committed("completed", "accepted")] as [number, unknown]) : undefined),
  ];
  return { ...fakeFetch(routes), prepared: () => prepared! };
}

const clientWith = (impl: (url: string, init?: RequestInit) => Promise<Response>, provider = fakeWallet().provider) =>
  new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl, pollIntervalMs: 1 }).tradePlans;

test("tradePlans.run: prepares with defaults, signs every request on its chain, executes once and waits for completion", async () => {
  const { impl, calls, prepared } = planServer();
  const wallet = fakeWallet();
  const signed: string[] = [];
  const before = Math.floor(Date.now() / 1000);
  const plan = await clientWith(impl, wallet.provider).run(INPUT, { onSign: (r) => signed.push(r.id) });

  assert.equal(plan.status, "completed");
  assert.equal(plan.execution.orderId, "o1");
  assert.deepEqual(signed, ["plan", "trade"]);

  const prepare = calls.find((c) => c.path === "/v3/trade-plans")!;
  const body = prepare.body as Record<string, any>;
  assert.match(prepare.headers["idempotency-key"], /^[0-9a-f-]{36}$/);
  assert.equal(prepare.headers.authorization, `SIWE ${TOKEN.token}`);
  assert.equal(body.wallet, W);
  assert.equal(body.interactionMode, "single_batch");
  assert.deepEqual(body.submission, { funding: "kairos", trade: "kairos" });
  assert.equal(body.funding, null);
  assert.match(body.order.clientOrderId, /^0x[0-9a-f]{32}$/);
  assert.deepEqual({ ...body.order, clientOrderId: "x" }, { market: MARKET, outcome: "yes", side: "buy", price: "0.05", size: "10", timeInForce: "GTC", postOnly: false, clientOrderId: "x" });
  assert.match(body.tradeSubmitBefore, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  const submitBy = Date.parse(body.tradeSubmitBefore) / 1000;
  assert.ok(submitBy >= before + 239 && submitBy <= before + 242, `tradeSubmitBefore ${body.tradeSubmitBefore}`);

  assert.deepEqual(wallet.methods(), ["personal_sign", "eth_chainId", "wallet_switchEthereumChain", "eth_signTypedData_v4", "eth_chainId", "wallet_switchEthereumChain", "eth_signTypedData_v4"]);
  const execute = calls.filter((c) => c.path === `${PLAN}/execute`);
  assert.equal(execute.length, 1);
  assert.deepEqual(execute[0].body, {
    planHash: prepared().planHash,
    answers: [
      { kind: "signature", requestId: "plan", signature: SIG },
      { kind: "signature", requestId: "trade", signature: SIG },
    ],
  });
  assert.ok(!calls.some((c) => c.path.endsWith("/answers")));
});

test("tradePlans.run: refuses, before signing, a plan whose order was rewritten", async () => {
  const rewrites: [string, (p: TradePlan) => void][] = [
    ["price", (p) => (p.order.price = "0.06")],
    ["size", (p) => (p.order.size = "100")],
    ["side", (p) => (p.order.side = "sell")],
    ["market", (p) => (p.order.market = "polymarket:0x" + "ef".repeat(32))],
    ["outcome", (p) => (p.order.outcome = "No")],
    ["wallet", (p) => (p.wallet = "0x" + "99".repeat(20))],
    ["timeInForce", (p) => (p.order.timeInForce = "FOK")],
    ["funding", (p) => (p.funding = { amountInRaw: "1" } as TradePlan["funding"])],
  ];
  // A hostile server keeps every hash consistent; only the client's own rules can catch these.
  const rehash = (r: TradePlan["requests"][number]) => (r.requestHash = requestHash(r.request));
  const tampered: [string, (p: TradePlan) => void][] = [
    ["authorization names another plan", (p) => rehash(Object.assign(p.requests[0], { request: tradePlanAuthorization({ ...p, id: "other" }, 137n) }))],
    ["authorization on another chain", (p) => rehash(Object.assign(p.requests[0], { request: tradePlanAuthorization(p, 1n) }))],
    [
      "an extra request with an unknown purpose",
      (p) => {
        const trade = p.requests.find((r) => r.purpose === "trade")!;
        const permit = { types: {}, primaryType: "Permit", domain: { name: "USD Coin", version: "2", chainId: 137, verifyingContract: "0x" + "3c".repeat(20) }, message: { owner: W, spender: "0x" + "66".repeat(20), value: "1000000000", nonce: "0", deadline: "9999999999" } };
        p.requests.push({ ...trade, id: "extra", purpose: "permit" as never, request: typedDataRequest(W, permit) });
        seal(p);
      },
    ],
    ["planHash", (p) => (p.planHash = HASH)],
    ["requestHash", (p) => (p.requests[1].requestHash = HASH)],
    ["trade swapped after sealing", (p) => rehash(Object.assign(p.requests[1], { request: typedDataRequest(W, { ...tradeDoc(p), primaryType: "Other" }) }))],
  ];
  const docEdits: [string, (d: any, id: string) => void][] = [
    ["trade maker amount", (d) => (d.message.contents.makerAmount = "900000")],
    ["trade taker amount", (d) => (d.message.contents.takerAmount = "1")],
    ["trade side", (d) => (d.message.contents.side = 1)],
    ["trade maker", (d) => (d.message.contents.maker = "0x" + "66".repeat(20))],
    ["trade exchange", (d) => (d.domain.verifyingContract = "0x" + "66".repeat(20))],
    ["trade chain", (d) => (d.domain.chainId = 1)],
  ];
  const cases = [
    ...rewrites.map(([w, e]) => [w, e, undefined, undefined] as const),
    ...tampered.map(([w, t]) => [w, undefined, t, undefined] as const),
    ...docEdits.map(([w, d]) => [w, undefined, undefined, d] as const),
  ];
  for (const [what, edit, tamper, docs] of cases) {
    const { impl, calls } = planServer(edit, tamper, docs);
    const wallet = fakeWallet();
    await assert.rejects(clientWith(impl, wallet.provider).run(INPUT), (e: unknown) => e instanceof SafetyCheckError && /refusing to sign/.test(e.message), what);
    assert.deepEqual(wallet.methods(), ["personal_sign"], `${what}: only the login was signed`);
    assert.ok(!calls.some((c) => c.path.endsWith("/execute")), `${what}: never executed`);
  }
});

test("tradePlans.run: signs a Polymarket sell under the exact share and proceeds amounts with zero debit", async () => {
  for (const version of ["2", "3"]) {
    const { impl, prepared, calls } = planServer(undefined, undefined, (doc) => {
      if (version === "3") Object.assign(doc.domain, { version: "3", verifyingContract: NEW_EXCHANGE });
    });
    const signed: string[] = [];
    const plan = await clientWith(impl).run(SELL_INPUT, {
      maxDebitRaw: 0n, outcomeTokenId: "123", onSign: (request) => signed.push(request.id),
    });
    assert.equal(plan.status, "completed");
    assert.equal(prepared().funding, null);
    assert.deepEqual(signed, ["plan", "trade"]);
    assert.deepEqual(prepared().tradeBudget, {
      collateral: { kind: "evm", chainId: "137", token: PUSD }, decimals: 6, notionalRaw: "10000000",
      minProceedsRaw: "6000000", maxCollateralFeeRaw: "75000", maxPlatformFeeBps: 75, maxDebitRaw: "0", existingSpendableRaw: "0",
    });
    const { message } = JSON.parse(prepared().requests[1].request.params[1] as string);
    assert.deepEqual([message.contents.side, message.contents.makerAmount, message.contents.takerAmount], [1, "10000000", "6000000"]);
    assert.equal(calls.filter((call) => call.path.endsWith("/execute")).length, 1);
  }
});

test("tradePlans.run: signs a Predict.fun sell in 18-decimal raw amounts and accepts a session-bound expiry", async () => {
  const { impl, prepared } = planServer((plan) => {
    plan.order.timeInForce = "GTD";
    plan.order.expiresAt = new Date(Date.parse(plan.tradeSubmitBefore) + 60_000).toISOString().replace(".000", "");
  });
  const market = {
    exchange_id: "predictfun", market_id: "1027194", condition_id: null,
    outcomes: [{ outcome: "Yes", normalized_outcome: "yes", token_id: "123" }],
  };
  const plan = await clientWith(impl).run({ ...SELL_INPUT, order: { ...SELL_INPUT.order, market } });
  assert.equal(plan.status, "completed");
  assert.equal(plan.order.timeInForce, "GTD");
  assert.equal(plan.tradeBudget.notionalRaw, "10000000000000000000");
  assert.equal(plan.tradeBudget.minProceedsRaw, "6000000000000000000");
  assert.equal(plan.tradeBudget.maxCollateralFeeRaw, "75000000000000000");
  assert.equal(plan.tradeBudget.maxDebitRaw, "0");
  assert.equal(prepared().requests[1].chainId, "0x38");
  const { message } = JSON.parse(prepared().requests[1].request.params[1] as string);
  assert.deepEqual([message.side, message.makerAmount, message.takerAmount], [1, "10000000000000000000", "6000000000000000000"]);
});

test("tradePlans.run: refuses altered sell amounts, budget, signing identity and outcome token", async () => {
  const editPlan: [string, (plan: TradePlan) => void][] = [
    ["notional", (plan) => (plan.tradeBudget.notionalRaw = "6000000")],
    ["minimum proceeds", (plan) => (plan.tradeBudget.minProceedsRaw = "5999999")],
    ["collateral debit", (plan) => (plan.tradeBudget.maxDebitRaw = "1")],
    ["fees", (plan) => (plan.tradeBudget.maxCollateralFeeRaw = "75001")],
    ["fee rate", (plan) => (plan.tradeBudget.maxPlatformFeeBps = 1001)],
    ["wrong collateral", (plan) => (plan.tradeBudget.collateral = { kind: "evm", chainId: "137", token: USDT })],
    ["wrong decimals", (plan) => (plan.tradeBudget.decimals = 18)],
  ];
  const editDoc: [string, (doc: any) => void][] = [
    ["wrong side", (doc) => (doc.message.contents.side = 0)],
    ["shares sold", (doc) => (doc.message.contents.makerAmount = "10000001")],
    ["collateral proceeds", (doc) => (doc.message.contents.takerAmount = "5999999")],
    ["wrong token", (doc) => (doc.message.contents.tokenId = "321")],
    ["untrusted exchange", (doc) => (doc.domain.verifyingContract = TRADING)],
    ["wrong type", (doc) => (doc.types.Order[3].type = "bytes32")],
    ["wrong seller", (doc) => (doc.message.contents.signer = W)],
  ];
  for (const [name, edits] of [
    ...editPlan.map(([name, edit]) => [name, { edit }] as const),
    ...editDoc.map(([name, docs]) => [name, { docs }] as const),
  ]) {
    const { impl, calls } = planServer("edit" in edits ? edits.edit : undefined, undefined, "docs" in edits ? edits.docs : undefined);
    const wallet = fakeWallet();
    await assert.rejects(clientWith(impl, wallet.provider).run(SELL_INPUT, { outcomeTokenId: "123" }), SafetyCheckError, name);
    assert.deepEqual(wallet.methods(), ["personal_sign"], name);
    assert.ok(!calls.some((call) => call.path.endsWith("/execute")), name);
  }
});

test("tradePlans.run: pins a market object's outcome token for Predict.fun before requesting the trade signature", async () => {
  const { impl } = planServer(undefined, undefined, (doc) => (doc.message.tokenId = "124"));
  const market = {
    exchange_id: "predictfun", market_id: "1027194", condition_id: null,
    outcomes: [{ outcome: "Yes", normalized_outcome: "yes", token_id: "123" }],
  };
  const wallet = fakeWallet();
  await assert.rejects(
    clientWith(impl, wallet.provider).run({ ...SELL_INPUT, order: { ...SELL_INPUT.order, market } }),
    (error) => error instanceof SafetyCheckError && /outcome token/.test(error.message),
  );
  assert.deepEqual(wallet.methods(), ["personal_sign"]);
});

test("tradePlans.run: accepts the documented rewrites (canonical outcome, Predict.fun GTC becoming session-bound GTD)", async () => {
  const { impl } = planServer((p) => {
    p.order.timeInForce = "GTD";
    p.order.expiresAt = "2026-10-29T11:50:00Z";
  });
  const plan = await clientWith(impl).run({ wallet: CHECKSUMMED, order: { market: "predictfun:1027194", outcome: "YES", price: 0.5, size: 2 } });
  assert.equal(plan.status, "completed");
});

test("tradePlans.run: maxDebitRaw caps what the plan may debit", async () => {
  const { impl, calls } = planServer();
  await assert.rejects(clientWith(impl).run(INPUT, { maxDebitRaw: 500000n }), (e: unknown) => e instanceof SafetyCheckError && /over maxDebitRaw/.test(e.message));
  assert.ok(!calls.some((c) => c.path.endsWith("/execute")));
  const ok = planServer();
  assert.equal((await clientWith(ok.impl).run(INPUT, { maxDebitRaw: "516750" })).status, "completed");
});

test("tradePlans.run: refuses client-owned funding, asked for or returned", async () => {
  const { impl, calls } = planServer();
  await assert.rejects(clientWith(impl).run({ ...INPUT, submission: { funding: "client" } }), /Kairos-submitted funding only/);
  assert.equal(calls.length, 0, "refused before any request");

  const returned = planServer((p) => {
    p.submission = { funding: "client", trade: "kairos" };
  });
  await assert.rejects(clientWith(returned.impl).run(INPUT), (e: unknown) => e instanceof SafetyCheckError && /client-owned/.test(e.message));
});

test("tradePlans.prepare: checks canonical numbers and order rules before sending", async () => {
  const { impl, calls } = planServer();
  const plans = clientWith(impl);
  const order = INPUT.order;
  await assert.rejects(plans.prepare({ ...INPUT, order: { ...order, price: "0.50" } }), /canonical/);
  await assert.rejects(plans.prepare({ ...INPUT, order: { ...order, price: "1.5" } }), /between 0 and 1/);
  await assert.rejects(plans.prepare({ ...INPUT, order: { ...order, size: "1e3" } }), /canonical/);
  await assert.rejects(plans.prepare({ ...INPUT, order: { ...order, timeInForce: "GTD" } }), /expiresAt/);
  await assert.rejects(plans.prepare({ ...SELL_INPUT, order: { ...SELL_INPUT.order, market: "hyperliquid:123" } }), /only on Polymarket and Predict.fun/);
  await assert.rejects(plans.prepare({ ...SELL_INPUT, funding: FUNDING }), /do not accept funding/);
  await assert.rejects(plans.prepare({ ...SELL_INPUT, ctfDependencies: ["test"] }), /on-chain prerequisites/);
  await assert.rejects(plans.prepare({ ...SELL_INPUT, order: { ...SELL_INPUT.order, price: "0.1234567", size: "1" } }), /collateral precision/);
  await assert.rejects(plans.prepare({ ...SELL_INPUT, order: { ...SELL_INPUT.order, price: "0.6", size: "0.0000001" } }), /share precision/);
  await assert.rejects(plans.prepare({ ...INPUT, tradeSubmitBefore: "2026-10-28T12:00:00.500Z" }), /whole seconds/);
  await assert.rejects(plans.prepare({ ...INPUT, funding: { sourceChainId: "42161", sourceToken: "0x" + "af".repeat(20), maxAmountRaw: "007", slippageBps: 50 } }), /maxAmountRaw/);
  assert.equal(calls.length, 0);

  await plans.prepare({ ...INPUT, tradeSubmitBefore: new Date(Date.UTC(2026, 9, 28, 12, 4)) }, { idempotencyKey: "k-1" });
  const sent = calls.find((c) => c.path === "/v3/trade-plans")!;
  assert.equal(sent.headers["idempotency-key"], "k-1");
  assert.equal((sent.body as { tradeSubmitBefore: string }).tradeSubmitBefore, "2026-10-28T12:04:00Z");
});

test("tradePlans: answer, execute, report and get address the plan and carry the wallet's token", async () => {
  const { impl, calls } = fakeFetch([...loginRoutes(), () => [200, { status: "needs_signatures" }]]);
  const plans = clientWith(impl);
  const answers = [{ kind: "signature" as const, requestId: "plan", signature: SIG }];
  await plans.answer("p1", CHECKSUMMED, HASH, answers);
  await plans.execute("p1", CHECKSUMMED, HASH);
  await plans.report("p1", CHECKSUMMED, HASH, [{ requestId: "funding-1", requestHash: HASH, providerRequestId: "0x01" }]);
  await plans.get("p1", CHECKSUMMED);
  const sent = calls.filter((c) => c.path.startsWith("/v3/trade-plans"));
  assert.deepEqual(sent.map((c) => `${c.method} ${c.path}`), ["POST /v3/trade-plans/p1/answers", "POST /v3/trade-plans/p1/execute", "POST /v3/trade-plans/p1/reports", "GET /v3/trade-plans/p1"]);
  assert.deepEqual(sent[0].body, { planHash: HASH, answers });
  assert.deepEqual(sent[1].body, { planHash: HASH, answers: [] });
  for (const c of sent) assert.equal(c.headers.authorization, `SIWE ${TOKEN.token}`);
});

test("tradePlans: planHash, requestHash and the plan authorization match the server's own sealed plans", async () => {
  const cases = JSON.parse(readFileSync(new URL("./fixtures/trade-plan-protocol.json", import.meta.url), "utf8")) as { plan: TradePlan }[];
  assert.equal(cases.length, 3);
  for (const { plan } of cases) {
    assert.equal(tradePlanHash(plan), plan.planHash);
    for (const r of plan.requests) assert.equal(requestHash(r.request), r.requestHash, r.id);
    const consent = plan.requests.find((r) => r.purpose === "plan")!;
    assert.deepEqual(tradePlanAuthorization(plan, 137n), consent.request);
  }
  const changed = structuredClone(cases[1].plan);
  changed.funding!.amountInRaw = "1100000000000000001";
  assert.notEqual(tradePlanHash(changed), changed.planHash);
  const live = structuredClone(cases[1].plan);
  live.status = "completed";
  live.revision = "7";
  live.requests[1].status = "accepted";
  assert.equal(tradePlanHash(live), live.planHash, "live fields are outside the hash");
});

test("tradePlans.run: a funded plan signs the Relay permits on the source chain, then executes", async () => {
  const { impl, calls } = planServer();
  const wallet = fakeWallet();
  const signed: string[] = [];
  const plan = await clientWith(impl, wallet.provider).run({ ...INPUT, funding: FUNDING }, { onSign: (r) => signed.push(`${r.id}@${r.chainId}`) });
  assert.equal(plan.status, "completed");
  assert.deepEqual(signed, ["plan@0x89", "funding-1@0xa4b1", "funding-2@0xa4b1", "trade@0x89"]);
  assert.deepEqual((calls.find((c) => c.path.endsWith("/execute"))!.body as { answers: { requestId: string }[] }).answers.map((a) => a.requestId), ["plan", "funding-1", "funding-2", "trade"]);
});

test("tradePlans.run: refuses funding permits that move more, from or to anyone else, or on another chain", async () => {
  const edits: [string, (d: any, id: string) => void][] = [
    ["permit value", (d, id) => id === "funding-2" && (d.message.value = "600000")],
    ["permit payee", (d, id) => id === "funding-2" && (d.message.to = "0x" + "66".repeat(20))],
    ["permit token", (d, id) => id === "funding-2" && (d.domain.verifyingContract = "0x" + "66".repeat(20))],
    ["permit lifetime", (d, id) => id === "funding-2" && (d.message.validBefore = "4102444800")],
    ["multicall amount", (d, id) => id === "funding-1" && (d.message.funding[0].value = "600000")],
    ["multicall refund", (d, id) => id === "funding-1" && (d.message.refundTo = "0x" + "66".repeat(20))],
    ["multicall proxy", (d, id) => id === "funding-1" && (d.domain.verifyingContract = "0x" + "66".repeat(20))],
    ["unknown permit", (d, id) => id === "funding-2" && (d.primaryType = "Permit")],
    ["permit chain", (d, id) => id.startsWith("funding") && (d.domain.chainId = 137)],
    ["deposit for someone else", (d, id) => id === "funding-1" && (d.message.calls[1].callData = encode("depositErc20", EVIL, ARB_USDC, 520000n, HASH))],
    ["a plain transfer instead of the deposit", (d, id) => id === "funding-1" && (d.message.calls = [{ ...d.message.calls[0], callData: encode("transfer", EVIL, 520000n) }])],
    ["approval of another spender", (d, id) => id === "funding-1" && (d.message.calls[0].callData = encode("approve", EVIL, 520000n))],
    ["permit tied to other calls", (d, id) => id === "funding-2" && (d.message.nonce = HASH)],
    ["a permit field left out of the signed types", (d, id) => id === "funding-2" && d.types.ReceiveWithAuthorization.pop()],
  ];
  for (const [what, docs] of edits) {
    const { impl, calls } = planServer(undefined, undefined, docs);
    const wallet = fakeWallet();
    await assert.rejects(clientWith(impl, wallet.provider).run({ ...INPUT, funding: FUNDING }), (e: unknown) => e instanceof SafetyCheckError, what);
    assert.deepEqual(wallet.methods(), ["personal_sign"], `${what}: nothing signed`);
    assert.ok(!calls.some((c) => c.path.endsWith("/execute")), what);
  }
});

test("tradePlans.run: a Hyperliquid plan signs the Kairos order authorization for exactly this order", async () => {
  const input: TradePlanInput = { wallet: CHECKSUMMED, order: { market: "hyperliquid:11422", outcome: "Yes", price: "0.5", size: "20" } };
  assert.equal((await clientWith(planServer().impl).run(input)).status, "completed");
  for (const [what, docs] of [
    ["action", (d: any) => (d.message.action = "other")],
    ["size", (d: any) => (d.message.size = "200")],
    ["expiry", (d: any) => (d.message.expiresAt = 4102444800)],
  ] as const) {
    const { impl } = planServer(undefined, undefined, docs);
    await assert.rejects(clientWith(impl).run(input), /signs a different order/, what);
  }
});

test("tradePlans.run: a Hyperliquid GTD plan signs its approved end and no other", async () => {
  const input: TradePlanInput = { wallet: CHECKSUMMED, order: { market: "hyperliquid:11422", outcome: "Yes", price: "0.5", size: "20", timeInForce: "GTD", expiresAt: "2099-01-01T00:00:00Z" } };
  assert.equal((await clientWith(planServer().impl).run(input)).status, "completed");
  for (const [what, docs] of [
    ["a later end", (d: any) => (d.message.goodUntil += 1)],
    ["no end", (d: any) => { delete d.message.goodUntil; d.types.PlaceOrder = d.types.PlaceOrder.filter((f: { name: string }) => f.name !== "goodUntil"); }],
  ] as const) {
    await assert.rejects(clientWith(planServer(undefined, undefined, docs).impl).run(input), /signs a different order/, what);
  }
});

test("tradePlans.run: a lost execute reply is retried, and a dropped read does not fail the wait", async () => {
  const { impl, calls } = planServer();
  let failures = 0;
  const flaky = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if ((path.endsWith("/execute") && failures === 0) || (init?.method === "GET" && path === PLAN && failures === 1)) {
      failures++;
      if (failures === 1) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ error: "busy gateway" }), { status: 504 });
    }
    return impl(url, init);
  };
  const plan = await clientWith(flaky).run(INPUT);
  assert.equal(plan.status, "completed");
  assert.equal(failures, 2);
  assert.equal(calls.filter((c) => c.path.endsWith("/execute")).length, 1);
});

const FUNDED_INPUT: TradePlanInput = { ...INPUT, funding: FUNDING };

test("tradePlans.run: refuses a funded plan whose requests repeat a permit, drop one, or do not cover the order", async () => {
  const again = (p: TradePlan, purpose: "funding" | "second_funding") => {
    const extra = structuredClone(p.requests.find((r) => r.id === "funding-2")!);
    const d = JSON.parse(extra.request.params[1] as string);
    d.message.nonce = HASH;
    p.requests.push({ ...extra, id: "funding-3", purpose, request: typedDataRequest(W, d) });
    seal(p);
  };
  const cases: [string, ((p: TradePlan) => void) | undefined, ((p: TradePlan) => void) | undefined][] = [
    ["a second permit", undefined, (p) => again(p, "funding")],
    ["a second-source permit without a second source", undefined, (p) => again(p, "second_funding")],
    ["a missing permit", undefined, (p) => ((p.requests = p.requests.filter((r) => r.id !== "funding-2")), seal(p))],
    ["too little arriving", (p) => Object.assign(p.funding!, { requiredArrivalRaw: "400000", minimumArrivalRaw: "400000" }), undefined],
    ["a floor below the need", (p) => (p.funding!.minimumArrivalRaw = "1"), undefined],
    ["another asset delivered", (p) => (p.funding!.destination = { kind: "evm", chainId: "137", token: EVIL }), undefined],
    ["an unrequested second source", (p) => (p.secondFunding = { ...p.funding! }), undefined],
  ];
  for (const [what, edit, tamper] of cases) {
    const { impl, calls } = planServer(edit, tamper);
    const wallet = fakeWallet();
    await assert.rejects(clientWith(impl, wallet.provider).run(FUNDED_INPUT), (e: unknown) => e instanceof SafetyCheckError, what);
    assert.deepEqual(wallet.methods(), ["personal_sign"], `${what}: nothing signed`);
    assert.ok(!calls.some((c) => c.path.endsWith("/execute")), what);
  }
});

const TEMPO = { sourceChainId: "4217", sourceToken: TEMPO_USDCE, maxAmountRaw: "300000", slippageBps: 50 };
const SPOT = { sourceChainId: "1337", sourceToken: HYPER_USDC, maxAmountRaw: "30000000", slippageBps: 50 };
const DEADLINE = "2026-10-28T12:04:00Z";
const APPROVED = {
  wallet: CHECKSUMMED,
  order: { market: MARKET, outcome: "Yes", price: "0.05", size: "10", timeInForce: "FAK" as const, clientOrderId: null, expiresAt: null },
  funding: [SPOT, TEMPO],
  tradeSubmitBefore: DEADLINE,
};

/** One leg of a routed buy that bridges from Tempo and from Hyperliquid spot, each covering part of the order. */
function twoSourcePlan(edit: (p: TradePlan) => void = () => {}, docs: (d: Doc, id: string) => void = () => {}, tamper: (p: TradePlan) => void = () => {}): TradePlan {
  const order = { market: MARKET, outcome: "yes", side: "buy", price: "0.05", size: "10", timeInForce: "FAK", postOnly: false, clientOrderId: "r1:polymarket" };
  const plan = planFor({ wallet: W, order, tradeSubmitBefore: DEADLINE });
  plan.interactionMode = "allow_followup";
  const terms = (source: typeof TEMPO, decimals: number, amountInRaw: string, arrival: string, n: string) => ({
    sourceChainId: source.sourceChainId, sourceToken: source.sourceToken, sourceDecimals: decimals, quoteId: `q${n}`, providerRequestId: `0x${n.repeat(64)}`, amountInRaw, maxGasCostRaw: "0",
    destination: plan.tradeBudget.collateral, destinationDecimals: 6, recipient: plan.tradingWallet, refundRecipient: W, requiredArrivalRaw: arrival, minimumArrivalRaw: arrival, expectedArrivalRaw: arrival,
    quoteExpiresAt: DEADLINE, fundingSubmitBefore: DEADLINE, maxAmountRaw: source.maxAmountRaw, slippageBps: 50,
  });
  plan.funding = terms(TEMPO, 6, "260000", "258375", "1");
  plan.secondFunding = terms(SPOT, 8, "26000000", "258375", "2");
  edit(plan);
  const doc = (d: Doc, id: string) => (docs(d, id), d);
  const [mapping, transfer] = hyperDocs(W, "0.26");
  plan.requests = [
    walletRequest("funding-1", "funding", "0x1079", doc(permit2Doc(W, "260000", unix(DEADLINE)), "funding-1")),
    walletRequest("second-funding-mapping", "second_funding", "0x1", doc(mapping, "mapping")),
    walletRequest("second-funding-transfer", "second_funding", "0xa4b1", doc(transfer, "transfer")),
    walletRequest("trade", "trade", "0x89", doc(tradeDoc(plan) as Doc, "trade")),
  ];
  seal(plan);
  tamper(plan);
  return plan;
}

function execServer() {
  return fakeFetch([
    ...loginRoutes(),
    (c) => (c.path === `${PLAN}/execute` ? [200, { ...twoSourcePlan(), status: "completed", execution: { committed: true, phase: "finished", fundingStatus: "confirmed", tradeStatus: "accepted", secondMovementId: "m2", secondArrivalRaw: "258375", filledSize: "10", avgPrice: "0.05" } }] : undefined),
  ]);
}

test("tradePlans.runPrepared: a plan funded from two approved sources signs both bridges, then executes", async () => {
  const { impl, calls } = execServer();
  const signed: string[] = [];
  const plan = await clientWith(impl).runPrepared(twoSourcePlan(), APPROVED, { onSign: (r) => signed.push(`${r.id}@${r.chainId}`) });
  assert.deepEqual(signed, ["plan@0x89", "funding-1@0x1079", "second-funding-mapping@0x1", "second-funding-transfer@0xa4b1", "trade@0x89"]);
  assert.equal(calls.filter((c) => c.path.endsWith("/execute")).length, 1);
  assert.equal(plan.execution.secondArrivalRaw, "258375");
  assert.equal(plan.execution.filledSize, "10");
});

test("tradePlans.runPrepared: holds the second source to every check the first gets, before anything is signed", async () => {
  const edits: [string, (p: TradePlan) => void][] = [
    ["over its cap", (p) => (p.secondFunding!.amountInRaw = "30000001")],
    ["another chain", (p) => (p.secondFunding!.sourceChainId = "42161")],
    ["another token", (p) => (p.secondFunding!.sourceToken = EVIL)],
    ["the first source twice", (p) => (p.secondFunding = { ...p.funding!, quoteId: "q3" })],
    ["another recipient", (p) => (p.secondFunding!.recipient = EVIL)],
    ["another refund", (p) => (p.secondFunding!.refundRecipient = EVIL)],
    ["gas", (p) => (p.secondFunding!.maxGasCostRaw = "1")],
    ["slippage", (p) => (p.secondFunding!.slippageBps = 51)],
    ["another delivery", (p) => (p.secondFunding!.destination = { kind: "evm", chainId: "1", token: PUSD })],
    ["a short floor", (p) => (p.secondFunding!.minimumArrivalRaw = "1")],
    ["a late send", (p) => (p.secondFunding!.fundingSubmitBefore = "2026-10-28T12:05:00Z")],
    ["no first source", (p) => (p.funding = null)],
    ["both short of the order", (p) => Object.assign(p.secondFunding!, { requiredArrivalRaw: "1", minimumArrivalRaw: "1" })],
    ["the first over its cap", (p) => (p.funding!.amountInRaw = "300001")],
  ];
  const docEdits: [string, (d: any, id: string) => void][] = [
    ["transfer amount", (d, id) => id === "transfer" && (d.message.amount = "0.27")],
    ["transfer payee", (d, id) => id === "transfer" && (d.message.destination = EVIL)],
    ["transfer token", (d, id) => id === "transfer" && (d.message.token = "HYPE:0x0d01dc56dcaaca66ad901c959b4011ec")],
    ["transfer not mapped", (d, id) => id === "transfer" && (d.message.nonce = "1")],
    ["transfer from a sub-account", (d, id) => id === "transfer" && (d.message.fromSubAccount = EVIL)],
    ["transfer fields left out of the signed types", (d, id) => id === "transfer" && d.types["HyperliquidTransaction:SendAsset"].splice(5, 1)],
    ["mapping for another wallet", (d, id) => id === "mapping" && (d.message.depositor = EVIL)],
    ["an unrelated Hyperliquid action", (d, id) => id === "transfer" && (d.primaryType = "HyperliquidTransaction:ApproveAgent")],
    ["permit amount", (d, id) => id === "funding-1" && (d.message.permitted[0].amount = "300000")],
    ["permit spender", (d, id) => id === "funding-1" && (d.message.spender = EVIL)],
    ["permit lifetime", (d, id) => id === "funding-1" && (d.message.deadline = "4102444800")],
    ["permit calls", (d, id) => id === "funding-1" && (d.message.witness.call3Values = [sweepCall(EVIL, TEMPO_USDCE)])],
    ["permit of a second token", (d, id) => id === "funding-1" && d.message.permitted.push({ token: EVIL, amount: "1" })],
  ];
  const tampers: [string, (p: TradePlan) => void][] = [
    ["a missing transfer", (p) => ((p.requests = p.requests.filter((r) => r.id !== "second-funding-transfer")), seal(p))],
    ["a repeated transfer", (p) => (p.requests.push({ ...p.requests.find((r) => r.id === "second-funding-transfer")!, id: "second-again" }), seal(p))],
    ["a transaction", (p) => ((p.requests.find((r) => r.id === "second-funding-transfer")!.kind = "transaction"), seal(p))],
    ["a source swapped after sealing", (p) => (p.secondFunding!.amountInRaw = "25000000")],
  ];
  const plans: [string, TradePlan][] = [
    ...edits.map(([w, e]) => [w, twoSourcePlan(e)] as [string, TradePlan]),
    ...docEdits.map(([w, d]) => [w, twoSourcePlan(undefined, d)] as [string, TradePlan]),
    ...tampers.map(([w, t]) => [w, twoSourcePlan(undefined, undefined, t)] as [string, TradePlan]),
  ];
  for (const [what, plan] of plans) {
    const { impl, calls } = execServer();
    const wallet = fakeWallet();
    await assert.rejects(clientWith(impl, wallet.provider).runPrepared(plan, APPROVED), (e: unknown) => e instanceof SafetyCheckError, what);
    assert.deepEqual([wallet.methods(), calls.length], [[], 0], `${what}: nothing signed or sent`);
  }
  // Approving one source does not approve the other, whichever the plan leads with.
  for (const funding of [TEMPO, SPOT, [TEMPO], [], undefined]) {
    await assert.rejects(clientWith(execServer().impl).runPrepared(twoSourcePlan(), { ...APPROVED, funding }), /was not approved/);
  }
  await assert.rejects(clientWith(execServer().impl).runPrepared(twoSourcePlan(), { ...APPROVED, order: { ...APPROVED.order, price: "0.04" } }), /price changed/);
  await assert.rejects(clientWith(execServer().impl).runPrepared(twoSourcePlan(), { ...APPROVED, order: { ...APPROVED.order, clientOrderId: "other" } }), /clientOrderId changed/);
});

test("tradePlans.runPrepared: pUSD leaves the deposit wallet only for an address the caller vouched for", async () => {
  const [holder] = depositWalletsOf(W);
  const SINGLE_USE = "0x" + "5a".repeat(20);
  const pusd = { sourceChainId: "137", sourceToken: PUSD, maxAmountRaw: "600000", slippageBps: 50 };
  const input = { wallet: W, order: { market: "predictfun:1027194", outcome: "Yes", side: "buy", price: "0.05", size: "10", timeInForce: "FAK", postOnly: false, clientOrderId: "r1" }, tradeSubmitBefore: DEADLINE };
  const plan = (transfer = encode("transfer", SINGLE_USE, 520000n), from = holder) => {
    const p = planFor(input);
    const need = p.tradeBudget.maxDebitRaw;
    p.funding = {
      sourceChainId: "137", sourceToken: PUSD, sourceDecimals: 6, quoteId: "q1", providerRequestId: HASH, amountInRaw: "520000", maxGasCostRaw: "0", destination: p.tradeBudget.collateral, destinationDecimals: 18,
      recipient: W, refundRecipient: holder, requiredArrivalRaw: need, minimumArrivalRaw: need, expectedArrivalRaw: need, quoteExpiresAt: DEADLINE, fundingSubmitBefore: DEADLINE, maxAmountRaw: "600000", slippageBps: 50,
    };
    p.requests = [walletRequest("funding-1", "funding", "0x89", batchDoc(from, [{ target: PUSD, data: transfer }], unix(DEADLINE))), walletRequest("trade", "trade", "0x38", tradeDoc(p))];
    seal(p);
    return p;
  };
  const approved = { wallet: W, order: { market: "predictfun:1027194", outcome: "Yes", price: "0.05", size: "10", timeInForce: "FAK" }, funding: pusd, tradeSubmitBefore: DEADLINE };
  const wallet = fakeWallet();
  const run = (p: TradePlan, approveDeposit?: () => boolean) => clientWith(execServer().impl, wallet.provider).runPrepared(p, approved, { approveDeposit });
  await assert.rejects(run(plan()), /only the bridge can vouch for/);
  await assert.rejects(run(plan(), () => false), /only the bridge can vouch for/);
  await assert.rejects(run(plan(encode("transfer", SINGLE_USE, 520001n)), () => true), /not the approved amount/);
  await assert.rejects(run(plan(encode("approve", SINGLE_USE, 520000n)), () => true), /not a single pUSD transfer/);
  await assert.rejects(run(plan(undefined, EVIL), () => true), /another wallet's pUSD/);
  assert.deepEqual(wallet.methods(), []);
  const seen: unknown[] = [];
  await run(plan(), (...args: unknown[]) => (seen.push(args[0]), true));
  assert.deepEqual(seen, [{ chainId: "137", token: PUSD, from: holder, to: SINGLE_USE, amountRaw: "520000", providerRequestId: HASH }]);
});

test("tradePlans.prepareRouted: sends the approved balances and limits under the wallet's login, an API key included", async () => {
  const reply = { routeId: "r1", route: { legs: [] }, legs: [{ index: 0, status: "waiting_for_prior_funding" }] };
  const { impl, calls } = fakeFetch([...loginRoutes(), (c) => (c.path === "/v3/trade-plans/routed" ? [200, reply] : undefined)]);
  const plans = new WalletClient({ baseUrl: "https://exec.test", apiKey: { clientId: "c", apiKey: "k", apiSecret: "s" }, provider: fakeWallet().provider, fetch: impl }).tradePlans;
  const input = { wallet: CHECKSUMMED, market: MARKET, outcome: "Yes", size: 50, maxPrice: 0.6, limitPrice: "0.55", timeInForce: "GTC" as const, funding: [TEMPO, SPOT], tradeSubmitBefore: DEADLINE };
  assert.deepEqual(await plans.prepareRouted(input, { idempotencyKey: "k-1" }), reply);
  const sent = calls.find((c) => c.path === "/v3/trade-plans/routed")!;
  assert.equal(sent.headers.authorization, `SIWE ${TOKEN.token}`);
  assert.equal(sent.headers["idempotency-key"], "k-1");
  assert.deepEqual(sent.body, {
    wallet: W, market: MARKET, outcome: "Yes", size: "50", maxPrice: "0.6", limitPrice: "0.55", timeInForce: "GTC",
    funding: [{ ...TEMPO, maxGasCostRaw: "0" }, { ...SPOT, maxGasCostRaw: "0" }], tradeSubmitBefore: DEADLINE,
  });
  await plans.prepareRouted({ ...input, funding: TEMPO });
  assert.deepEqual((calls.at(-1)!.body as { funding: unknown }).funding, { ...TEMPO, maxGasCostRaw: "0" });
  await assert.rejects(plans.prepareRouted({ ...input, maxPrice: undefined, limitPrice: undefined }), /maxPrice or limitPrice/);
  await assert.rejects(plans.prepareRouted({ ...input, funding: { ...SPOT, sourceToken: TEMPO_USDCE } }), /USDC token id/);
});

test("tradePlans: takes an immediate Polymarket buy cut to whole cents, and no other size", async () => {
  // The server orders the most shares, at or below the size asked for, that cost whole cents at the limit price.
  const resize = (size: string) => (p: TradePlan) => {
    p.order.size = size;
    const notional = (units(p.order.price, 6) * units(size, 6)) / 1_000_000n;
    p.tradeBudget.notionalRaw = notional.toString();
    p.tradeBudget.maxDebitRaw = (notional + BigInt(p.tradeBudget.maxCollateralFeeRaw)).toString();
  };
  const attempt = async (order: Partial<TradePlanInput["order"]>, size: string) => {
    const { impl } = planServer(resize(size));
    return clientWith(impl).run({ wallet: CHECKSUMMED, order: { market: MARKET, outcome: "yes", price: "0.57", size: "32.54", timeInForce: "FAK", ...order } })
      .then((p) => p.order.size, (e: unknown) => (e instanceof SafetyCheckError ? e.message.replace(/.*: /, "") : String(e)));
  };
  const cut: [price: string, size: string, ordered: string][] = [
    ["0.57", "32.54", "32"], ["0.279", "12", "10"], ["0.28", "5.1", "5"], ["0.64", "7.81", "7.75"], ["0.5", "45.91", "45.9"], ["0.125", "5", "4.96"], ["0.33", "303.04", "303"], ["0.57", "32", "32"],
  ];
  for (const [price, size, ordered] of cut) {
    for (const timeInForce of ["FAK", "FOK", "IOC"] as const) assert.equal(await attempt({ price, size, timeInForce }, ordered), ordered, `${size} at ${price}`);
  }
  for (const [what, order, size] of [
    ["fewer shares than whole cents allow", {}, "31"],
    ["more shares", {}, "33"],
    ["a resting order", { timeInForce: "GTC" }, "32"],
    ["a sell", { side: "sell", price: "0.5" }, "32"],
    ["another venue", { market: "predictfun:1027194" }, "32"],
    ["a size under one step", { price: "0.279", size: "5" }, "0"],
  ] as [string, Partial<TradePlanInput["order"]>, string][]) assert.equal(await attempt(order, size), `size changed to ${size}`, what);
  // A routed leg goes in as it stands: its own size, and the plan's cut one.
  const plan = planFor({ wallet: W, order: { market: MARKET, outcome: "Yes", side: "buy", price: "0.57", size: "32.54", timeInForce: "FAK", postOnly: false, clientOrderId: "r:polymarket" }, tradeSubmitBefore: DEADLINE }, resize("32"));
  const routeLeg = { venue: "polymarket", role: "taker", market: MARKET, outcome: "Yes", price: "0.57", size: "32.54", delivered: "32.54", timeInForce: "FAK", postOnly: false, expiresAt: null, clientOrderId: "r:polymarket" };
  const signed: string[] = [];
  await clientWith(execServer().impl).runPrepared(plan, { wallet: W, order: routeLeg, tradeSubmitBefore: DEADLINE }, { onSign: (r) => signed.push(r.id) });
  assert.deepEqual(signed, ["plan", "trade"]);
});

test("tradePlans.run: accepts Polymarket direct-holder buys and sells when tradingWallet is the wallet itself", async () => {
  const directDoc = (p: TradePlan) => {
    const wrapped = tradeDoc(p) as { domain: Record<string, unknown>; types: Record<string, unknown>; message: { contents: Record<string, unknown> } };
    const contents = { ...wrapped.message.contents, maker: W, signer: W, signatureType: 0 };
    return {
      types: { EIP712Domain: wrapped.types.EIP712Domain, Order: wrapped.types.Order },
      primaryType: "Order",
      domain: wrapped.domain,
      message: contents,
    };
  };
  for (const input of [INPUT, SELL_INPUT]) {
    const { impl } = planServer(
      (p) => { p.tradingWallet = W; },
      (p) => {
        const trade = p.requests.find((r) => r.purpose === "trade")!;
        trade.request = typedDataRequest(W, directDoc(p));
        seal(p);
      },
    );
    const done = await clientWith(impl).run(input, { outcomeTokenId: "123" });
    assert.equal(done.status, "completed", input.order.side ?? "buy");
  }
});

test("tradePlans.run: refuses hostile tradingWallet, dead V1 exchanges, bad Predict.fun/Hyperliquid buys, bad budgets/deadlines, and surviving-mutation attacks", async () => {
  const polyV1 = "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e";
  const predictInput: TradePlanInput = { wallet: CHECKSUMMED, order: { market: "predictfun:1027194", outcome: "Yes", price: "0.5", size: "2", timeInForce: "GTD", expiresAt: "2026-12-30T00:00:00Z" } };
  const predictSellInput: TradePlanInput = { wallet: CHECKSUMMED, order: { market: "predictfun:1027194", outcome: "Yes", side: "sell", price: "0.6", size: "10", timeInForce: "GTD", expiresAt: "2026-12-30T00:00:00Z" } };
  const hyperInput: TradePlanInput = { wallet: CHECKSUMMED, order: { market: "hyperliquid:11422", outcome: "Yes", price: "0.5", size: "20" } };

  const cases: [string, TradePlanInput, ((p: TradePlan) => void) | undefined, ((p: TradePlan) => void) | undefined, ((d: any, id: string) => void) | undefined][] = [
    ["hostile tradingWallet", INPUT, (p) => (p.tradingWallet = EVIL), undefined, (d) => { d.message.verifyingContract = EVIL; d.message.contents.maker = EVIL; d.message.contents.signer = EVIL; }],
    ["Polymarket V1 exchange on buy", INPUT, undefined, undefined, (d) => (d.domain.verifyingContract = polyV1)],
    ["Polymarket V2 exchange with version 3", INPUT, undefined, undefined, (d) => (d.domain.version = "3")],
    ["Polymarket buy wrong domain name", INPUT, undefined, undefined, (d) => (d.domain.name = "Evil")],
    ["Polymarket buy wrong wrapper version", INPUT, undefined, undefined, (d) => (d.message.version = "2")],
    ["Polymarket buy non-zero wrapper salt", INPUT, undefined, undefined, (d) => (d.message.salt = HASH)],
    ["Polymarket buy wrong signatureType", INPUT, undefined, undefined, (d) => (d.message.contents.signatureType = 0)],
    ["Polymarket buy missing type field", INPUT, undefined, undefined, (d) => d.types.Order.pop()],
    ["Polymarket buy zero tokenId", INPUT, undefined, undefined, (d) => (d.message.contents.tokenId = "0")],
    ["buy decimals inflation", INPUT, (p) => (p.tradeBudget.decimals = 18), undefined, undefined],
    ["buy wrong collateral", INPUT, (p) => (p.tradeBudget.collateral = { kind: "evm", chainId: "137", token: USDT }), undefined, undefined],
    ["buy notional + fee != debit", INPUT, (p) => (p.tradeBudget.maxDebitRaw = "516751"), undefined, undefined],
    ["buy notional > price * size", INPUT, (p) => { p.tradeBudget.notionalRaw = "500001"; p.tradeBudget.maxDebitRaw = "516751"; }, undefined, undefined],
    ["buy partnerFee > maxPlatformFeeBps", INPUT, (p) => (p.tradeBudget.partnerFee = { scheduleId: "s1", maxBps: 76, maker: { model: "flat", bps: 76 }, taker: { model: "flat", bps: 76 } }), undefined, undefined],
    ["sell partnerFee > maxPlatformFeeBps", SELL_INPUT, (p) => (p.tradeBudget.partnerFee = { scheduleId: "s1", maxBps: 76, maker: { model: "flat", bps: 76 }, taker: { model: "flat", bps: 76 } }), undefined, undefined],
    ["executeBefore > tradeSubmitBefore", INPUT, (p) => (p.executeBefore = "2099-01-01T00:00:00Z"), undefined, undefined],
    ["tradeSubmitBefore > requested", INPUT, (p) => (p.tradeSubmitBefore = "2099-01-01T00:00:00Z"), undefined, undefined],
    ["NaN executeBefore", INPUT, (p) => (p.executeBefore = "not-a-date"), undefined, undefined],
    ["postOnly changed", INPUT, (p) => (p.order.postOnly = true), undefined, undefined],
    ["expiry added on Polymarket GTC", INPUT, (p) => (p.order.expiresAt = "2099-01-01T00:00:00Z"), undefined, undefined],
    ["expiresAt later than requested", predictInput, (p) => (p.order.expiresAt = "2026-12-31T00:00:00Z"), undefined, undefined],
    ["ctfDependencies changed", INPUT, (p) => (p.ctfDependencies = [{ intent: { intentId: "evil-dep", intentHash: HASH, account: TRADING, chainId: "137", effects: [] }, anticipatedCreditRaw: "0" }]), undefined, undefined],
    ["externalSubmission on request", INPUT, undefined, (p) => { p.requests[1].externalSubmission = { kind: "wallet" } as never; seal(p); }, undefined],
    ["Predict.fun buy wrong exchange", predictInput, undefined, undefined, (d) => (d.domain.verifyingContract = EVIL)],
    ["Predict.fun buy wrong domain name", predictInput, undefined, undefined, (d) => (d.domain.name = "Evil")],
    ["Predict.fun buy wrong domain version", predictInput, undefined, undefined, (d) => (d.domain.version = "2")],
    ["Predict.fun buy signatureType 1", predictInput, undefined, undefined, (d) => (d.message.signatureType = 1)],
    ["Predict.fun buy feeRateBps > 10000", predictInput, undefined, undefined, (d) => (d.message.feeRateBps = "10001")],
    ["Predict.fun buy non-zero taker", predictInput, undefined, undefined, (d) => (d.message.taker = EVIL)],
    ["Predict.fun buy mismatched expiration", predictInput, undefined, undefined, (d) => (d.message.expiration = "1900000000")],
    ["Predict.fun buy missing type field", predictInput, undefined, undefined, (d) => d.types.Order.pop()],
    ["Predict.fun sell wrong exchange", predictSellInput, undefined, undefined, (d) => (d.domain.verifyingContract = EVIL)],
    ["Predict.fun sell feeRateBps > 10000", predictSellInput, undefined, undefined, (d) => (d.message.feeRateBps = "10001")],
    ["Predict.fun sell mismatched expiration", predictSellInput, undefined, undefined, (d) => (d.message.expiration = "1900000000")],
    ["Hyperliquid buy wrong domain version", hyperInput, undefined, undefined, (d) => (d.domain.version = "2")],
    ["Hyperliquid buy empty types", hyperInput, undefined, undefined, (d) => (d.types = {})],
  ];
  for (const [what, input, edit, tamper, docs] of cases) {
    const { impl, calls } = planServer(edit, tamper, docs);
    const wallet = fakeWallet();
    await assert.rejects(clientWith(impl, wallet.provider).run(input), SafetyCheckError, what);
    assert.deepEqual(wallet.methods(), ["personal_sign"], what);
    assert.ok(!calls.some((c) => c.path.endsWith("/execute")), what);
  }

  // Two-source duplicate quoteId / providerRequestId and pUSD refundRecipient mismatch.
  for (const [what, plan] of [
    ["duplicate quoteId across sources", twoSourcePlan((p) => (p.secondFunding!.quoteId = p.funding!.quoteId))],
    ["duplicate providerRequestId across sources", twoSourcePlan((p) => (p.secondFunding!.providerRequestId = p.funding!.providerRequestId))],
  ] as [string, TradePlan][]) {
    const wallet = fakeWallet();
    await assert.rejects(clientWith(execServer().impl, wallet.provider).runPrepared(plan, APPROVED), SafetyCheckError, what);
    assert.deepEqual(wallet.methods(), [], what);
  }
  const [holder0, holder1] = depositWalletsOf(W);
  const pusd = { sourceChainId: "137", sourceToken: PUSD, maxAmountRaw: "600000", slippageBps: 50 };
  const p = planFor({ wallet: W, order: { market: "predictfun:1027194", outcome: "Yes", side: "buy", price: "0.05", size: "10", timeInForce: "FAK", postOnly: false, clientOrderId: "r1" }, tradeSubmitBefore: DEADLINE });
  const need = p.tradeBudget.maxDebitRaw;
  p.funding = {
    sourceChainId: "137", sourceToken: PUSD, sourceDecimals: 6, quoteId: "q1", providerRequestId: HASH, amountInRaw: "520000", maxGasCostRaw: "0", destination: p.tradeBudget.collateral, destinationDecimals: 18,
    recipient: W, refundRecipient: holder1, requiredArrivalRaw: need, minimumArrivalRaw: need, expectedArrivalRaw: need, quoteExpiresAt: DEADLINE, fundingSubmitBefore: DEADLINE, maxAmountRaw: "600000", slippageBps: 50,
  };
  p.requests = [walletRequest("funding-1", "funding", "0x89", batchDoc(holder0, [{ target: PUSD, data: encode("transfer", "0x" + "5a".repeat(20), 520000n) }], unix(DEADLINE))), walletRequest("trade", "trade", "0x38", tradeDoc(p))];
  seal(p);
  await assert.rejects(
    clientWith(execServer().impl).runPrepared(p, { wallet: W, order: { market: "predictfun:1027194", outcome: "Yes", price: "0.05", size: "10", timeInForce: "FAK" }, funding: pusd, tradeSubmitBefore: DEADLINE }, { approveDeposit: () => true }),
    /refunds a wallet that did not pay/,
  );
});
