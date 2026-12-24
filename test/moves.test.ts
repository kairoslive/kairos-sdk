import { test } from "node:test";
import assert from "node:assert/strict";

import { ActionFailedError, SafetyCheckError, WalletClient, type MoveOptions, type MoveQuote, type MoveQuoteInput } from "../src/index.ts";
import { depositWalletsOf } from "../src/bridge-checks.ts";
import { ACROSS, DEPOSITORY, EVIL, ORDER_ID, PERPS, PUSD, TEMPO_USDCE, USDT, batchDoc, encode, hyperDocs, permit2Doc, perpWithdrawDoc, sweepCall, type Doc } from "./bridge-docs.ts";
import { CHECKSUMMED, SIG, TOKEN, fakeFetch, fakeWallet, step, type Route } from "./helpers.ts";

const W = CHECKSUMMED.toLowerCase();
const [HOLDER] = depositWalletsOf(W);
const SINGLE_USE = "0x" + "5a".repeat(20);
const TX = "0x" + "ab".repeat(32);
const QUOTE_ID = "3e11e320-83ad-4d3e-b002-85d38a0b211b";
const EXPIRES_MS = 1_900_000_000_000;
const usdt = (n: string) => BigInt(n) * 10n ** 18n;

const at = (name: string) => ({ venue: name.split("/")[0], asset: name.split("/")[1] });
const input = (from: string, to: string, fields: Partial<MoveQuoteInput> = {}): MoveQuoteInput => ({ from: at(from), to: at(to), amount: "25", ...fields });
const quoteFor = (request: MoveQuoteInput, fields: Partial<MoveQuote> = {}) => ({
  quoteId: QUOTE_ID, asOf: "2026-12-24T00:00:00Z", expiresAtMs: EXPIRES_MS, wallet: W, from: request.from, to: request.to, rail: "relay", amountIn: request.amount, estimatedReceived: "24.9", minimumReceived: "24.8",
  feeUsd: "0.1", floorUsd: "1", etaSeconds: 20, gasless: true, submissionOwner: "kairos", ...fields,
});

const sign = (doc: Doc) => ({ method: "eth_signTypedData_v4", params: [W, JSON.stringify(doc)] });
const send = (to: string, data: string, fields: object = {}, chainId = "0x38") => ({ method: "eth_sendTransaction", params: [{ from: W, to, data, value: "0x0", chainId, nonce: "0x7", gas: "0x186a0", maxFeePerGas: "0x3b9aca00", maxPriorityFeePerGas: "0x1", ...fields }] });
type Request = { method: string; params: unknown[] };

/** A server that prices `request`, then asks for each of `requests` in turn. */
function moveServer(request: MoveQuoteInput, requests: Request[], type = "move", quote: Partial<MoveQuote> = {}) {
  let n = 0;
  const next = () => (n < requests.length ? step({ type, status: "needs_signature", request: requests[n++], move: { providerRequestId: ORDER_ID } }) : step({ type, status: "done", result: { state: "completed", id: "t1" } }));
  const routes: Route[] = [
    (c) => (c.path.endsWith("/moves/quote") ? [200, quoteFor(request, quote)] : undefined),
    (c) => (c.method === "POST" && c.path.startsWith("/v3/actions") ? [200, next()] : undefined),
  ];
  return fakeFetch(routes);
}

async function runMove(request: MoveQuoteInput, requests: Request[], opts: { type?: string; quote?: Partial<MoveQuote>; move?: MoveOptions } = {}) {
  const { impl, calls } = moveServer(request, requests, opts.type, opts.quote);
  const wallet = fakeWallet({ eth_sendTransaction: () => TX });
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: wallet.provider, fetch: impl, pollIntervalMs: 1 });
  client.useCredentials(W, TOKEN);
  const quote = await client.quoteMove(CHECKSUMMED, request);
  const result = client.move(CHECKSUMMED, quote, opts.move);
  return { result, calls, wallet, asked: () => wallet.methods().filter((m) => m === "eth_signTypedData_v4" || m === "eth_sendTransaction").length };
}

const TEMPO_IN = input("tempo/USDC.e", "polymarket/pUSD");
const HYPER_IN = input("hyperliquid/USDC", "predictfun/USDT");
const BNB_IN = input("predictfun/USDT", "hyperliquid/USDC", { maxGasCostRaw: "300000000000000" });
const OUT = input("polymarket/pUSD", "hyperliquid/USDC");
const tempo = () => permit2Doc(W, "25000000", "1900000100");
const approve = (n = usdt("25"), spender = DEPOSITORY) => send(USDT, encode("approve", spender, n));
const deposit = (n = usdt("25"), owner = W) => send(DEPOSITORY, encode("depositErc20", owner, USDT, n, ORDER_ID));
const pusdOut = (n = 25000000n, from = HOLDER) => sign(batchDoc(from, [{ target: PUSD, data: encode("transfer", SINGLE_USE, n) }]));
const perpDeposit = (n = 25000000n, owner = W, holder = HOLDER) =>
  sign(batchDoc(holder, [{ target: PUSD, data: encode("approve", PERPS, n) }, { target: PERPS, data: encode("deposit", PUSD, n, owner) }]));
const payOut = (to = W, n = 25000000n) => sign(batchDoc(HOLDER, [{ target: PUSD, data: encode("transfer", to, n) }]));

test("quoteMove: prices under the wallet's login and keeps what was asked for with the quote", async () => {
  const request = input("tempo/USDC.e", "polymarket/pUSD", { slippageBps: 50 });
  const { impl, calls } = moveServer(request, []);
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: fakeWallet().provider, fetch: impl });
  client.useCredentials(W, TOKEN);
  assert.deepEqual(await client.quoteMove(W, request), { ...quoteFor(request), request });
  assert.equal(calls[0].path, `/v3/wallets/${W}/moves/quote`);
  assert.deepEqual(calls[0].body, request);
  assert.deepEqual([calls[0].headers.authorization, calls[0].headers["x-kairos-wallet-api"]], [`SIWE ${TOKEN.token}`, "2"]);
});

test("move: each route's own requests are signed or sent, in order, and the outcome names what it ran as", async () => {
  const allow = { approveDeposit: () => true };
  const usdce = "0x2791bca1f2de4661ed88a30c99a7a9449aa84174";
  const offramp = "0x2957922eb93258b93368531d39facca3b4dc5854";
  const routes: [string, MoveQuoteInput, Request[], { type?: string; quote?: Partial<MoveQuote>; move?: MoveOptions }][] = [
    ["Tempo to Polymarket", TEMPO_IN, [sign(tempo())], {}],
    ["Hyperliquid to Predict.fun", HYPER_IN, hyperDocs(W, "25").map(sign), {}],
    ["BNB through Relay", BNB_IN, [approve(), deposit()], {}],
    ["BNB with a standing approval", BNB_IN, [deposit()], {}],
    ["BNB within 25% of the quoted gas", { ...BNB_IN, maxGasCostRaw: undefined }, [deposit()], { quote: { maxOriginGasRaw: "80000000000000" } }],
    ["BNB with no gas quoted", { ...BNB_IN, maxGasCostRaw: undefined }, [deposit()], { quote: { maxOriginGasRaw: "0" } }],
    ["BNB through Across", BNB_IN, [approve(0n, ACROSS), approve(usdt("25"), ACROSS), send(ACROSS, encode("store", ORDER_ID, USDT, usdt("25")))], { quote: { rail: "across" } }],
    ["Polymarket out", OUT, [pusdOut()], { move: allow }],
    ["into Perps", input("polymarket/pUSD", "polymarket_perps/pUSD"), [perpDeposit()], { type: "perpDeposit" }],
    ["out of Perps", input("polymarket_perps/pUSD", "polymarket/pUSD"), [sign(perpWithdrawDoc(W, HOLDER, "25000000"))], { type: "perpWithdraw" }],
    ["to the wallet as pUSD", input("polymarket/pUSD", "wallet/pUSD"), [payOut()], { type: "withdraw", quote: { to: at("polygon/pUSD") } }],
    ["to the wallet as USDC.e", input("polymarket/pUSD", "polygon/USDC.e"), [sign(batchDoc(HOLDER, [{ target: PUSD, data: encode("approve", offramp, 25000000n) }, { target: offramp, data: encode("unwrap", usdce, W, 25000000n) }]))], { type: "withdraw" }],
    ["Hyperliquid into Perps, depositing what arrived", input("hyperliquid/USDC", "polymarket_perps/pUSD"), [...hyperDocs(W, "25").map(sign), perpDeposit(24870000n)], {}],
    ["Perps out to Predict.fun", input("polymarket_perps/pUSD", "predictfun/USDT"), [sign(perpWithdrawDoc(W, HOLDER, "25000000")), pusdOut()], { move: allow }],
    ["exact arrival, spending up to 2% more than quoted", { ...HYPER_IN, deliverExactly: true }, hyperDocs(W, "25.602").map(sign), { quote: { amountIn: "25.1" } }],
    ["the same request asked for twice", TEMPO_IN, [sign(tempo()), sign(tempo())], {}],
  ];
  for (const [what, request, requests, opts] of routes) {
    const { result, asked, calls } = await runMove(request, requests, opts);
    assert.deepEqual(await result, { id: "a1", type: opts.type ?? "move", result: { state: "completed", id: "t1" } }, what);
    assert.equal(asked(), requests.length, what);
    assert.deepEqual(calls.find((c) => c.path === "/v3/actions")!.body, { wallet: CHECKSUMMED, action: { type: "move", quoteId: QUOTE_ID } });
    assert.deepEqual(calls.at(-1)!.body, requests.at(-1)!.method === "eth_sendTransaction" ? { result: TX } : { signature: SIG }, what);
  }
});

test("move: refuses a request that takes more, pays anyone else, repeats, or belongs to another route", async () => {
  const edited = (doc: Doc, edit: (d: Doc) => void) => (edit(doc), sign(doc));
  const [mapping, transfer] = hyperDocs(W, "25");
  const allow = { approveDeposit: () => true };
  const perpsIn = input("polymarket/pUSD", "polymarket_perps/pUSD");
  const perpsOut = input("polymarket_perps/pUSD", "polymarket/pUSD");
  const cashOut = input("polymarket/pUSD", "polygon/pUSD");
  const cases: [string, MoveQuoteInput, Request[], { type?: string; quote?: Partial<MoveQuote>; move?: MoveOptions }][] = [
    ["Tempo amount", TEMPO_IN, [edited(tempo(), (d) => (d.message.permitted[0].amount = "25000001"))], {}],
    ["Tempo depositor", TEMPO_IN, [edited(tempo(), (d) => (d.message.witness.call3Values = [sweepCall(EVIL, TEMPO_USDCE)]))], {}],
    ["Tempo lifetime", TEMPO_IN, [edited(tempo(), (d) => (d.message.deadline = "1900009999"))], {}],
    ["Tempo permit twice", TEMPO_IN, [sign(tempo()), edited(tempo(), (d) => (d.message.nonce = "6"))], {}],
    ["Hyperliquid amount", HYPER_IN, [sign(mapping), edited(hyperDocs(W, "25.01")[1], () => {})], {}],
    ["Hyperliquid payee", HYPER_IN, [sign(mapping), edited(structuredClone(transfer), (d) => (d.message.destination = EVIL))], {}],
    ["Hyperliquid transfer with no mapping", HYPER_IN, [sign(transfer)], {}],
    ["exact arrival past its headroom", { ...HYPER_IN, deliverExactly: true }, [sign(mapping), sign(hyperDocs(W, "25.61")[1])], { quote: { amountIn: "25.1" } }],
    ["exact arrival past maxAmount", { ...HYPER_IN, deliverExactly: true, maxAmount: "25.2" }, [sign(mapping), sign(hyperDocs(W, "25.3")[1])], { quote: { amountIn: "25.1" } }],
    ["BNB approval amount", BNB_IN, [approve(usdt("26"))], {}],
    ["BNB spender", BNB_IN, [approve(usdt("25"), EVIL)], {}],
    ["BNB depositor", BNB_IN, [approve(), deposit(usdt("25"), EVIL)], {}],
    ["BNB deposit differing from its approval", BNB_IN, [approve(), deposit(usdt("24"))], {}],
    ["BNB deposit twice", BNB_IN, [deposit(), send(DEPOSITORY, encode("depositErc20", W, USDT, usdt("25"), "0x" + "0b".repeat(32)))], {}],
    ["the same BNB deposit asked for again", BNB_IN, [deposit(), deposit()], {}],
    ["the same BNB approval asked for again", BNB_IN, [approve(), approve()], {}],
    ["a BNB approval after its deposit", BNB_IN, [deposit(), approve()], {}],
    ["BNB plain transfer", BNB_IN, [send(USDT, encode("transfer", EVIL, usdt("25")))], {}],
    ["BNB native coin", BNB_IN, [send(USDT, encode("approve", DEPOSITORY, usdt("25")), { value: "0x1" })], {}],
    ["BNB gas", BNB_IN, [send(USDT, encode("approve", DEPOSITORY, usdt("25")), { gas: "0x493e1" })], {}],
    ["BNB gas over the quote", { ...BNB_IN, maxGasCostRaw: undefined }, [deposit()], { quote: { maxOriginGasRaw: "79999999999999" } }],
    ["BNB with a delegation riding along", BNB_IN, [send(USDT, encode("approve", DEPOSITORY, usdt("25")), { authorizationList: [] })], {}],
    ["BNB on another chain", BNB_IN, [send(USDT, encode("approve", DEPOSITORY, usdt("25")), {}, "0x1")], {}],
    ["pUSD with nobody to vouch for its address", OUT, [pusdOut()], {}],
    ["pUSD the caller turned down", OUT, [pusdOut()], { move: { approveDeposit: async () => false } }],
    ["pUSD amount", OUT, [pusdOut(25000001n)], { move: allow }],
    ["pUSD of another wallet", OUT, [pusdOut(25000000n, EVIL)], { move: allow }],
    ["pUSD approval", OUT, [sign(batchDoc(HOLDER, [{ target: PUSD, data: encode("approve", EVIL, 25000000n) }]))], { move: allow }],
    ["Perps deposit for another account", perpsIn, [perpDeposit(25000000n, EVIL)], { type: "perpDeposit" }],
    ["Perps deposit amount", perpsIn, [perpDeposit(26000000n)], { type: "perpDeposit" }],
    ["Perps withdrawal payee", perpsOut, [sign(perpWithdrawDoc(W, EVIL, "25000000"))], { type: "perpWithdraw" }],
    ["Perps withdrawal amount", perpsOut, [sign(perpWithdrawDoc(W, HOLDER, "25000001"))], { type: "perpWithdraw" }],
    ["Perps withdrawal fee", perpsOut, [edited(perpWithdrawDoc(W, HOLDER, "25000000"), (d) => (d.message.fee = "1"))], { type: "perpWithdraw" }],
    ["withdrawal payee", cashOut, [payOut(EVIL)], { type: "withdraw" }],
    ["withdrawal amount", cashOut, [payOut(W, 26000000n)], { type: "withdraw" }],
    ["a withdrawal on a bridge route", OUT, [sign(perpWithdrawDoc(W, HOLDER, "25000000"))], { move: allow }],
    ["another action type", cashOut, [payOut()], { type: "move" }],
    ["a personal message", TEMPO_IN, [{ method: "personal_sign", params: ["0x68", W] }], {}],
    ["a transaction on a signature route", TEMPO_IN, [send(TEMPO_USDCE, encode("transfer", EVIL, 1n), {}, "0x1079")], {}],
  ];
  for (const [what, request, requests, opts] of cases) {
    const { result, asked } = await runMove(request, requests, opts);
    await assert.rejects(result, (e: unknown) => e instanceof SafetyCheckError && /refusing to sign move/.test(e.message), what);
    assert.equal(asked(), requests.length - 1, `${what}: the bad request never reached the wallet`);
  }
});

test("move: refuses a quote for another route, wallet or amount before starting it", async () => {
  for (const quote of [{ amountIn: "26" }, { wallet: EVIL }, { to: at("hyperliquid/USDC") }, { from: at("polymarket/pUSD") }]) {
    const { result, calls } = await runMove(TEMPO_IN, [sign(tempo())], { quote });
    await assert.rejects(result, SafetyCheckError, JSON.stringify(quote));
    assert.ok(!calls.some((c) => c.path === "/v3/actions"));
  }
});

test("move: a pUSD deposit shows the caller the address, amount and bridge id it has to vouch for", async () => {
  const seen: unknown[] = [];
  const { result } = await runMove(OUT, [pusdOut()], { move: { approveDeposit: (d) => (seen.push(d), true) } });
  await result;
  assert.deepEqual(seen, [{ chainId: "137", token: PUSD, from: HOLDER, to: SINGLE_USE, amountRaw: "25000000", providerRequestId: ORDER_ID }]);
});

test("move: a move step is never signed through run, and one still working at the deadline is outcome-unknown", async () => {
  const { impl } = moveServer(TEMPO_IN, [sign(tempo())]);
  const wallet = fakeWallet();
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: wallet.provider, fetch: impl });
  await assert.rejects(client.run(W, { type: "move", quoteId: QUOTE_ID }), /run a move with `move`/);
  assert.deepEqual(wallet.methods(), []);
  const slow = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: wallet.provider, fetch: fakeFetch([() => [200, step({ type: "move" })]]).impl, pollIntervalMs: 1, timeoutMs: 20 });
  await assert.rejects(slow.move(W, { ...quoteFor(TEMPO_IN), request: TEMPO_IN } as MoveQuote), (e: unknown) => e instanceof ActionFailedError && e.outcomeUnknown);
});

test("a move through Polymarket Perps is priced and run at the trusted regional executor", async () => {
  const base = "https://staging-execution.kairos.trade";
  const node = "https://staging-eu-west-1-polymarket.executor.kairos.trade";
  const request = input("polymarket/pUSD", "polymarket_perps/pUSD");
  const regional = moveServer(request, [perpDeposit()], "perpDeposit");
  const seen: string[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    seen.push(`${init?.method} ${url.replace(W, "w")}`);
    return url.startsWith(base) ? Response.json({ error: "elsewhere", cell_url: node }, { status: 503 }) : regional.impl(url, init);
  };
  const client = new WalletClient({ baseUrl: base, apiKey: { clientId: "c", apiKey: "k", apiSecret: "s" }, provider: fakeWallet().provider, fetch });
  const quote = await client.quoteMove(W, request);
  assert.equal(quote.node, node);
  // The quote is plain JSON, so it can be shown elsewhere and come back.
  assert.equal((await client.move(W, JSON.parse(JSON.stringify(quote)))).type, "perpDeposit");
  assert.deepEqual(seen, [`POST ${base}/v3/wallets/w/moves/quote`, `POST ${node}/v3/wallets/w/moves/quote`, `POST ${node}/v3/actions`, `POST ${node}/v3/actions/a1`]);
  await assert.rejects(client.move(W, { ...quote, node: "https://evil.test" }), /not trusted/);
  assert.equal(seen.length, 4);
});

test("move: enforces gas caps on zero/unquoted gas, bounds hop-2 deposits, caps deadlines, and rejects repeats", async () => {
  const edited = (doc: Doc, edit: (d: Doc) => void) => (edit(doc), sign(doc));
  const perpsIn = input("polymarket/pUSD", "polymarket_perps/pUSD");
  const perpsOut = input("polymarket_perps/pUSD", "polymarket/pUSD");
  const cashOut = input("polymarket/pUSD", "polygon/pUSD");
  const twoHop = input("hyperliquid/USDC", "polymarket_perps/pUSD");
  const b2 = (doc: Doc) => {
    const copy = structuredClone(doc);
    copy.message.nonce = "5";
    return sign(copy);
  };
  const perpDepDoc = batchDoc(HOLDER, [{ target: PUSD, data: encode("approve", PERPS, 25000000n) }, { target: PERPS, data: encode("deposit", PUSD, 25000000n, W) }]);
  const payOutDoc = batchDoc(HOLDER, [{ target: PUSD, data: encode("transfer", W, 25000000n) }]);

  const cases: [string, MoveQuoteInput, Request[], { type?: string; quote?: Partial<MoveQuote>; move?: MoveOptions }][] = [
    ["maxGasCostRaw 0 still enforced", { ...BNB_IN, maxGasCostRaw: "0" }, [deposit()], {}],
    ["unquoted gas over 0.05 BNB fallback cap", { ...BNB_IN, maxGasCostRaw: undefined }, [send(DEPOSITORY, encode("depositErc20", W, USDT, usdt("25"), ORDER_ID), { maxFeePerGas: "0x8bb2c97000" })], { quote: { maxOriginGasRaw: "0" } }],
    ["hop-2 perpDeposit sweeping pre-existing balance", twoHop, [...hyperDocs(W, "25").map(sign), perpDeposit(30000000n)], {}],
    ["perpDeposit eternal deadline", perpsIn, [sign(batchDoc(HOLDER, [{ target: PUSD, data: encode("approve", PERPS, 25000000n) }, { target: PERPS, data: encode("deposit", PUSD, 25000000n, W) }], "1900002401"))], { type: "perpDeposit" }],
    ["withdraw eternal deadline", cashOut, [sign(batchDoc(HOLDER, [{ target: PUSD, data: encode("transfer", W, 25000000n) }], "1900002401"))], { type: "withdraw" }],
    ["perpDeposit twice", perpsIn, [sign(perpDepDoc), b2(perpDepDoc)], { type: "perpDeposit" }],
    ["withdraw twice", cashOut, [sign(payOutDoc), b2(payOutDoc)], { type: "withdraw" }],
    ["perpWithdraw twice", perpsOut, [sign(perpWithdrawDoc(W, HOLDER, "25000000")), edited(perpWithdrawDoc(W, HOLDER, "25000000"), (d) => (d.message.salt = 8))], { type: "perpWithdraw" }],
    ["perpWithdraw wrong primaryType", perpsOut, [edited(perpWithdrawDoc(W, HOLDER, "25000000"), (d) => (d.primaryType = "Other"))], { type: "perpWithdraw" }],
    ["perpWithdraw wrong domain name", perpsOut, [edited(perpWithdrawDoc(W, HOLDER, "25000000"), (d) => (d.domain.name = "Evil"))], { type: "perpWithdraw" }],
    ["perpWithdraw wrong domain version", perpsOut, [edited(perpWithdrawDoc(W, HOLDER, "25000000"), (d) => (d.domain.version = "2"))], { type: "perpWithdraw" }],
    ["perpWithdraw wrong verifyingContract", perpsOut, [edited(perpWithdrawDoc(W, HOLDER, "25000000"), (d) => (d.domain.verifyingContract = EVIL))], { type: "perpWithdraw" }],
    ["perpWithdraw wrong account", perpsOut, [edited(perpWithdrawDoc(W, HOLDER, "25000000"), (d) => (d.message.account = EVIL))], { type: "perpWithdraw" }],
    ["perpWithdraw wrong token", perpsOut, [edited(perpWithdrawDoc(W, HOLDER, "25000000"), (d) => (d.message.token = EVIL))], { type: "perpWithdraw" }],
    ["perpWithdraw missing type field", perpsOut, [edited(perpWithdrawDoc(W, HOLDER, "25000000"), (d) => d.types.Withdraw.pop())], { type: "perpWithdraw" }],
    ["perpWithdraw salt >= 2^64", perpsOut, [edited(perpWithdrawDoc(W, HOLDER, "25000000"), (d) => (d.message.salt = (1n << 64n).toString()))], { type: "perpWithdraw" }],
    ["perpWithdraw ts >= 2^64", perpsOut, [edited(perpWithdrawDoc(W, HOLDER, "25000000"), (d) => (d.message.ts = (1n << 64n).toString()))], { type: "perpWithdraw" }],
  ];
  for (const [what, request, requests, opts] of cases) {
    const { result, asked } = await runMove(request, requests, opts);
    await assert.rejects(result, SafetyCheckError, what);
    assert.equal(asked(), requests.length - 1, what);
  }
  // Quote-level validation before starting any action.
  for (const [what, request, quote] of [
    ["non-exact over maxAmount", input("tempo/USDC.e", "polymarket/pUSD", { deliverExactly: true, maxAmount: "20" }), { amountIn: "25" }],
    ["malformed expiresAtMs", TEMPO_IN, { expiresAtMs: Number.NaN }],
    ["malformed maxOriginGasRaw", { ...BNB_IN, maxGasCostRaw: undefined }, { maxOriginGasRaw: "-1" }],
  ] as [string, MoveQuoteInput, Partial<MoveQuote>][]) {
    const { result, calls } = await runMove(request, [sign(tempo())], { quote });
    await assert.rejects(result, SafetyCheckError, what);
    assert.ok(!calls.some((c) => c.path === "/v3/actions"), what);
  }
});

test("move: a second hop may be prepared long after the quote, with a deadline of its own", async () => {
  const now = Math.floor(Date.now() / 1000);
  const quote = { expiresAtMs: (now - 3600) * 1000 };
  const intoPerps = input("hyperliquid/USDC", "polymarket_perps/pUSD");
  const outOfPerps = input("polymarket_perps/pUSD", "predictfun/USDT");
  const perps = (deadline: number) => sign(batchDoc(HOLDER, [{ target: PUSD, data: encode("approve", PERPS, 24870000n) }, { target: PERPS, data: encode("deposit", PUSD, 24870000n, W) }], String(deadline)));
  const bridge = (deadline: number) => sign(batchDoc(HOLDER, [{ target: PUSD, data: encode("transfer", SINGLE_USE, 25000000n) }], String(deadline)));
  const firstIn = hyperDocs(W, "25").map(sign);
  const firstOut = [sign(perpWithdrawDoc(W, HOLDER, "25000000"))];
  const move = { approveDeposit: () => true };
  // The server's own windows from the moment hop 2 opens: 20 minutes for the deposit, 2 + 9 for the bridge.
  for (const [request, requests] of [[intoPerps, [...firstIn, perps(now + 1200)]], [outOfPerps, [...firstOut, bridge(now + 660)]]] as [MoveQuoteInput, Request[]][]) {
    const { result, asked } = await runMove(request, requests, { quote, move });
    assert.equal((await result).type, "move");
    assert.equal(asked(), requests.length);
  }
  for (const [what, request, requests, type] of [
    ["an endless Perps deposit", intoPerps, [...firstIn, perps(4102444800)], "move"],
    ["an endless bridge batch", outOfPerps, [...firstOut, bridge(4102444800)], "move"],
    ["a one-hop deposit past its quote", input("polymarket/pUSD", "polymarket_perps/pUSD", { amount: "24.87" }), [perps(now + 1200)], "perpDeposit"],
  ] as [string, MoveQuoteInput, Request[], string][]) {
    const { result, asked } = await runMove(request, requests, { quote, move, type });
    await assert.rejects(result, SafetyCheckError, what);
    assert.equal(asked(), requests.length - 1, what);
  }
});
