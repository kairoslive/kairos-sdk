import { test } from "node:test";
import assert from "node:assert/strict";

import { ActionFailedError, KairosError, WalletClient, createKairos, type Eip1193Provider } from "../src/index.ts";

type Call = { method: string; url: string; headers: Record<string, string>; body: unknown };

/** A fake server: each handler gets the call and returns [status, body]. */
function fakeFetch(routes: Array<(c: Call) => [number, unknown] | undefined>) {
  const calls: Call[] = [];
  const impl = async (url: string, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    for (const route of routes) {
      const hit = route(call);
      if (hit) return new Response(JSON.stringify(hit[1]), { status: hit[0] });
    }
    return new Response(JSON.stringify({ error: `no route for ${call.method} ${url}` }), { status: 404 });
  };
  return { impl, calls };
}

function fakeWallet(signature = "0x" + "11".repeat(65)) {
  const requests: unknown[] = [];
  const provider: Eip1193Provider = {
    async request(args) {
      requests.push(args);
      return signature;
    },
  };
  return { provider, requests };
}

const WALLET = "0x00000000000000000000000000000000000000aa";
const signRequest = { method: "eth_signTypedData_v4", params: [WALLET, "{}"] };

test("order: signs the step, posts the signature back, returns the result", async () => {
  const { impl, calls } = fakeFetch([
    (c) => (c.method === "POST" && c.url.endsWith("/v3/actions") ? [200, { id: "a1", type: "order", status: "needs_signature", request: signRequest, description: "Confirm this order", result: null, error: null }] : undefined),
    (c) => (c.method === "POST" && c.url.endsWith("/v3/actions/a1") ? [200, { id: "a1", type: "order", status: "done", request: null, description: null, result: { orderId: "o1", status: "open", venueOrderId: "v1" }, error: null }] : undefined),
  ]);
  const { provider, requests } = fakeWallet();
  const seen: string[] = [];
  const client = new WalletClient({ baseUrl: "https://exec.test/", partnerId: "acme", provider, fetch: impl, onStep: (s) => seen.push(s.description ?? "") });

  const result = await client.order(WALLET, { market: "0xabc", outcome: "Yes", side: "buy", price: 0.42, size: 10, postOnly: true });

  assert.deepEqual(result, { orderId: "o1", status: "open", venueOrderId: "v1" });
  assert.equal(calls[0].url, "https://exec.test/v3/actions");
  assert.equal(calls[0].headers["x-kairos-partner-id"], "acme");
  assert.deepEqual(calls[0].body, { wallet: WALLET, action: { type: "order", market: "0xabc", outcome: "Yes", side: "buy", price: "0.42", size: "10", postOnly: true } });
  assert.deepEqual(requests, [signRequest]);
  assert.deepEqual(calls[1].body, { signature: "0x" + "11".repeat(65) });
  assert.deepEqual(seen, ["Confirm this order"]);
});

test("setup: polls while working and signs every step", async () => {
  let polls = 0;
  const { impl, calls } = fakeFetch([
    (c) => (c.method === "POST" && c.url.endsWith("/v3/actions") ? [200, { id: "s1", type: "setup", status: "needs_signature", request: signRequest, description: "Sign in", result: null, error: null }] : undefined),
    (c) => {
      if (!(c.method === "POST" && c.url.endsWith("/v3/actions/s1"))) return undefined;
      const n = calls.filter((x) => x.method === "POST" && x.url.endsWith("/v3/actions/s1")).length;
      return n === 1
        ? [200, { id: "s1", type: "setup", status: "working", request: null, description: null, result: null, error: null }]
        : [200, { id: "s1", type: "setup", status: "done", request: null, description: null, result: { ready: true, tradingWallet: "0xdw" }, error: null }];
    },
    (c) => {
      if (!(c.method === "GET" && c.url.endsWith("/v3/actions/s1"))) return undefined;
      polls += 1;
      return polls < 2
        ? [200, { id: "s1", type: "setup", status: "working", request: null, description: null, result: null, error: null }]
        : [200, { id: "s1", type: "setup", status: "needs_signature", request: signRequest, description: "Approve trading", result: null, error: null }];
    },
  ]);
  const { provider, requests } = fakeWallet();
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl, pollIntervalMs: 1 });

  assert.deepEqual(await client.setup(WALLET), { ready: true, tradingWallet: "0xdw" });
  assert.equal(requests.length, 2);
  assert.equal(polls, 2);
});

test("a failed action throws ActionFailedError with the server's reason", async () => {
  const { impl } = fakeFetch([
    () => [200, { id: "c1", type: "cancel", status: "failed", request: null, description: null, result: null, error: "order not found" }],
  ]);
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: fakeWallet().provider, fetch: impl });
  await assert.rejects(client.cancel(WALLET, ["o1"]), (e: unknown) => e instanceof ActionFailedError && e.message === "order not found");
});

test("HTTP errors surface as KairosError; 5xx flags an unknown outcome", async () => {
  const { impl } = fakeFetch([
    (c) => (c.url.includes("/orders") ? [409, { error: "the wallet isn't set up" }] : undefined),
    () => [502, { error: "venue unavailable" }],
  ]);
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: fakeWallet().provider, fetch: impl });
  client.useCredentials(WALLET, { token: "t", expiresAt: "2999-01-01T00:00:00Z" });
  await assert.rejects(client.orders(WALLET), (e: unknown) => e instanceof KairosError && e.status === 409 && !e.outcomeUnknown && e.message === "the wallet isn't set up");
  await assert.rejects(client.order(WALLET, { market: "m", outcome: "Yes", side: "buy", price: "0.1", size: "5" }), (e: unknown) => e instanceof KairosError && e.outcomeUnknown);
});

test("a stalled action poll preserves the last order state at the deadline", { timeout: 2000 }, async () => {
  const step = { id: "order-action", type: "order", status: "working" } as const;
  let pollSignal: AbortSignal | null | undefined;
  const fetch = async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json(step);
    pollSignal = init?.signal;
    return new Promise<Response>(() => {});
  };
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: fakeWallet().provider, fetch, timeoutMs: 150, pollIntervalMs: 1 });
  await assert.rejects(client.order(WALLET, { market: "m", outcome: "Yes", side: "buy", price: "0.1", size: "5" }), (e: unknown) =>
    e instanceof ActionFailedError && e.outcomeUnknown && e.step.id === step.id && e.step.status === "working");
  assert.equal(pollSignal?.aborted, true);
});

test("a 500 after answering a signature reads the original action", async () => {
  const { impl, calls } = fakeFetch([
    (c) => c.url.endsWith("/v3/actions") ? [200, { id: "a1", type: "order", status: "needs_signature", request: signRequest }] : undefined,
    (c) => c.method === "POST" ? [500, { error: "reply lost" }] : undefined,
    () => [200, { id: "a1", type: "order", status: "done", result: { orderId: "o1", status: "filled" } }],
  ]);
  const { provider, requests } = fakeWallet();
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl, pollIntervalMs: 1 });
  const result = await client.order(WALLET, { market: "m", outcome: "Yes", side: "buy", price: "0.1", size: "5" });
  assert.equal(result.orderId, "o1");
  assert.equal(requests.length, 1);
  assert.deepEqual(calls.map(({ method }) => method), ["POST", "POST", "GET"]);
});

test("an unavailable recovery read retains an unknown order outcome", async () => {
  const { impl, calls } = fakeFetch([
    (c) => c.url.endsWith("/v3/actions") ? [200, { id: "a1", type: "order", status: "needs_signature", request: signRequest }] : undefined,
    (c) => c.method === "POST" ? [500, { error: "reply lost" }] : undefined,
    () => [404, { error: "unknown or expired action" }],
  ]);
  const { provider, requests } = fakeWallet();
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl, pollIntervalMs: 1 });
  await assert.rejects(client.order(WALLET, { market: "m", outcome: "Yes", side: "buy", price: "0.1", size: "5" }), (e: unknown) =>
    e instanceof ActionFailedError && e.outcomeUnknown && e.step.id === "a1" && e.cause instanceof KairosError && e.cause.status === 404);
  assert.equal(requests.length, 1);
  assert.deepEqual(calls.map(({ method }) => method), ["POST", "POST", "GET"]);
});

test("an acknowledgement for another action is ignored and the original action is read", async () => {
  const { impl, calls } = fakeFetch([
    (c) => c.url.endsWith("/v3/actions") ? [200, { id: "a1", type: "order", status: "needs_signature", request: signRequest }] : undefined,
    (c) => c.method === "POST" ? [200, { id: "a2", type: "order", status: "done", result: { orderId: "wrong" } }] : undefined,
    () => [200, { id: "a1", type: "order", status: "done", result: { orderId: "o1" } }],
  ]);
  const { provider, requests } = fakeWallet();
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl, pollIntervalMs: 1 });
  const result = await client.order(WALLET, { market: "m", outcome: "Yes", side: "buy", price: "0.1", size: "5" });
  assert.equal(result.orderId, "o1");
  assert.equal(requests.length, 1);
  assert.deepEqual(calls.map(({ method }) => method), ["POST", "POST", "GET"]);
});

const TOKEN = { token: "tok1", expiresAt: "2999-01-01T00:00:00Z" };
const loginRequest = { method: "personal_sign", params: ["0x6869", WALLET] };
/** The login action: one personal_sign step, then the token. */
const loginRoutes = (tokens = [TOKEN]) => {
  let n = 0;
  return [
    (c: Call): [number, unknown] | undefined =>
      c.method === "POST" && c.url.endsWith("/v3/actions") && (c.body as { action: { type: string } }).action.type === "login"
        ? [200, { id: `l${n}`, type: "login", status: "needs_signature", request: loginRequest, description: "Sign in", result: null, error: null }]
        : undefined,
    (c: Call): [number, unknown] | undefined =>
      c.method === "POST" && /\/v3\/actions\/l\d+$/.test(c.url)
        ? [200, { id: "l", type: "login", status: "done", request: null, description: null, result: tokens[Math.min(n++, tokens.length - 1)], error: null }]
        : undefined,
  ];
};
const POSITIONS = { positions: [{ token_id: "t", market_id: "m", outcome: "Yes", net_size: "5" }], resolved: [], closed: [], as_of: "2026-10-15T00:00:00Z" };

test("reads: status, open orders with query, positions, cancelAll payload", async () => {
  const { impl, calls } = fakeFetch([
    ...loginRoutes(),
    (c) => (c.url.endsWith(`/v3/wallets/${WALLET}`) ? [200, { wallet: WALLET, tradingWallet: "0xdw", ready: true, balance: "25", next: null }] : undefined),
    (c) => (c.url.includes("/orders") ? [200, { orders: [{ id: "o1", status: "open" }] }] : undefined),
    (c) => (c.url.includes("/positions") ? [200, { positions: POSITIONS }] : undefined),
    (c) => (c.method === "POST" ? [200, { id: "x", type: "cancel", status: "done", request: null, description: null, result: { cancelled: ["o1"], failed: 0 }, error: null }] : undefined),
  ]);
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: fakeWallet().provider, fetch: impl });
  assert.equal((await client.status(WALLET)).next, null);
  assert.deepEqual(await client.orders(WALLET, { open: true, limit: 10 }), [{ id: "o1", status: "open" }]);
  assert.ok(calls.find((c) => c.url.includes("/orders"))!.url.endsWith(`/orders?open=true&limit=10`));
  assert.deepEqual(await client.positions(WALLET), POSITIONS);
  assert.deepEqual(await client.cancelAll(WALLET), { cancelled: ["o1"], failed: 0 });
  const cancel = calls.at(-1)!;
  assert.deepEqual(cancel.body, { wallet: WALLET, action: { type: "cancel", all: true } });
  assert.equal(cancel.headers.authorization, undefined, "actions never carry the token");
});

test("status exposes the balance retry cue without signing or retrying automatically", async () => {
  for (const venue of ["polymarket", "kalshi"] as const) {
    const result = {
      wallet: WALLET,
      ready: true,
      next: null,
      balanceUnavailable: true,
      venues: { [venue]: { ready: true, next: null, balance: null, balanceUnavailable: true } },
    };
    const { impl, calls } = fakeFetch([
      (call) => call.url === `https://exec.test/v3/wallets/${WALLET}?venue=${venue}` ? [200, result] : undefined,
    ]);
    const { provider, requests } = fakeWallet();
    const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });

    const status = await client.status(WALLET, { venue });

    assert.equal(status.balanceUnavailable, true);
    assert.equal(status.venues?.[venue]?.balanceUnavailable, true);
    assert.equal(status.next, null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
    assert.deepEqual(requests, []);
  }
});

test("login: one personal_sign via the login action, token sent only on reads, reused until it expires", async () => {
  const { impl, calls } = fakeFetch([...loginRoutes(), (c) => (c.url.includes("/orders") ? [200, { orders: [] }] : undefined)]);
  const { provider, requests } = fakeWallet("0xsig");
  const saved: unknown[] = [];
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl, onLogin: (w, k) => saved.push([w, k]) });

  await client.orders(WALLET);
  await client.orders(WALLET);

  assert.deepEqual(requests, [loginRequest]);
  assert.deepEqual(calls[0].body, { wallet: WALLET, action: { type: "login" } });
  assert.deepEqual(calls[1].body, { signature: "0xsig" });
  const reads = calls.filter((c) => c.url.includes("/orders"));
  assert.equal(reads.length, 2);
  for (const r of reads) assert.equal(r.headers.authorization, "SIWE tok1");
  for (const c of calls.filter((c) => !c.url.includes("/orders"))) assert.equal(c.headers.authorization, undefined);
  assert.deepEqual(saved, [[WALLET, TOKEN]]);
});

test("login: a restored key is used without signing; a 401 logs in once and retries; a 429 is not retried", async () => {
  const { impl, calls } = fakeFetch([
    ...loginRoutes([{ ...TOKEN, token: "tok2" }]),
    (c) => (c.url.includes("/positions") && c.headers.authorization === "SIWE old" ? [401, { error: "sign-in token has expired; run a login action" }] : undefined),
    (c) => (c.url.includes("/positions") && c.headers.authorization === "SIWE throttled" ? [429, { error: "rate limit exceeded for this endpoint; retry later" }] : undefined),
    (c) => (c.url.includes("/positions") ? [200, { positions: POSITIONS }] : undefined),
  ]);
  const { provider, requests } = fakeWallet();
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });

  client.useCredentials(WALLET.toUpperCase().replace("0X", "0x"), { token: "old", expiresAt: TOKEN.expiresAt });
  assert.deepEqual(await client.positions(WALLET), POSITIONS);
  assert.equal(requests.length, 1, "re-logged in once after the 401");
  assert.equal(calls.filter((c) => c.url.includes("/positions")).at(-1)!.headers.authorization, "SIWE tok2");

  client.useCredentials(WALLET, { token: "throttled", expiresAt: TOKEN.expiresAt });
  await assert.rejects(client.positions(WALLET), (e: unknown) => e instanceof KairosError && e.status === 429);
  assert.equal(requests.length, 1);
});

test("login: concurrent reads share one sign-in", async () => {
  const { impl, calls } = fakeFetch([
    ...loginRoutes(),
    (c) => (c.url.includes("/orders") ? [200, { orders: [] }] : undefined),
    (c) => (c.url.includes("/positions") ? [200, { positions: POSITIONS }] : undefined),
  ]);
  const { provider, requests } = fakeWallet();
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
  await Promise.all([client.orders(WALLET), client.positions(WALLET)]);
  assert.equal(requests.length, 1);
  assert.equal(calls.filter((c) => /\/v3\/actions\/l\d+$/.test(c.url)).length, 1);
});

test("login: an expired key is replaced before the read", async () => {
  const { impl } = fakeFetch([...loginRoutes(), (c) => (c.url.includes("/orders") && c.headers.authorization === "SIWE tok1" ? [200, { orders: [] }] : undefined)]);
  const { provider, requests } = fakeWallet();
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
  client.useCredentials(WALLET, { token: "stale", expiresAt: "2000-01-01T00:00:00Z" });
  assert.deepEqual(await client.orders(WALLET), []);
  assert.equal(requests.length, 1);
});

test("createKairos: markets works without wallet options; wallet explains what it needs", () => {
  const kairos = createKairos();
  assert.ok(kairos.markets);
  assert.throws(() => kairos.wallet, /baseUrl, partnerId, provider/);
  assert.throws(() => new WalletClient({ baseUrl: "x", partnerId: "", provider: fakeWallet().provider }), /partnerId/);
});

test("multi-venue: opts in with the version header and sends a market object as venue:market_id", async () => {
  const { impl, calls } = fakeFetch([
    (c) => (c.method === "POST" && c.url.endsWith("/v3/actions") ? [200, { id: "o9", type: "order", status: "done", request: null, description: null, result: { orderId: "o1", status: "open", venueOrderId: null, venue: "predictfun", market: "predictfun:1027194" }, error: null }] : undefined),
  ]);
  const { provider } = fakeWallet();
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
  const result = await client.order(WALLET, { market: { exchange_id: "predictfun", market_id: "1027194", condition_id: "0xe65f" }, outcome: "Yes", side: "buy", price: "0.5", size: 2 });
  assert.equal(result.venue, "predictfun");
  assert.equal(calls[0].headers["x-kairos-wallet-api"], "2");
  assert.equal((calls[0].body as { action: { market: string } }).action.market, "predictfun:1027194");
});

test("multi-venue: switches chain, sends approvals with wallet_sendCalls, falls back to one transaction each", async () => {
  const sendCalls = { method: "wallet_sendCalls", params: [{ chainId: "0x38", calls: [{}, {}] }] };
  const fallback = [
    { method: "eth_sendTransaction", params: [{ to: "0x1" }] },
    { method: "eth_sendTransaction", params: [{ to: "0x2" }] },
  ];
  const { impl, calls } = fakeFetch([
    (c) => (c.method === "POST" && c.url.endsWith("/v3/actions") ? [200, { id: "s1", type: "setup", status: "needs_signature", request: sendCalls, chainId: "0x38", fallbackRequests: fallback, venue: "predictfun", description: "Approve", result: null, error: null }] : undefined),
    (c) => (c.method === "POST" && c.url.endsWith("/v3/actions/s1") ? [200, { id: "s1", type: "setup", status: "done", request: null, description: null, result: { ready: true, venues: { predictfun: { ready: true } } }, error: null }] : undefined),
  ]);
  const seen: string[] = [];
  const provider: Eip1193Provider = {
    async request(args) {
      seen.push(args.method);
      if (args.method === "eth_chainId") return "0x89";
      if (args.method === "wallet_sendCalls") throw Object.assign(new Error("unsupported"), { code: 4200 });
      if (args.method === "eth_sendTransaction") return "0xhash" + seen.length;
      return null;
    },
  };
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
  const result = await client.setup(WALLET, { venues: ["predictfun"] });
  assert.equal(result.ready, true);
  assert.deepEqual(seen, ["eth_chainId", "wallet_switchEthereumChain", "wallet_sendCalls", "eth_sendTransaction", "eth_sendTransaction"]);
  assert.deepEqual((calls[0].body as { action: unknown }).action, { type: "setup", venues: ["predictfun"] });
  assert.deepEqual(calls[1].body, { result: ["0xhash4", "0xhash5"] });
});

test("multi-venue: a wallet that does not know the chain adds it", async () => {
  const seen: string[] = [];
  const { impl } = fakeFetch([
    (c) => (c.method === "POST" && c.url.endsWith("/v3/actions") ? [200, { id: "o1", type: "order", status: "needs_signature", request: signRequest, chainId: "0x38", description: "Confirm", result: null, error: null }] : undefined),
    (c) => (c.method === "POST" && c.url.endsWith("/v3/actions/o1") ? [200, { id: "o1", type: "order", status: "done", request: null, description: null, result: { orderId: "x", status: "open", venueOrderId: null }, error: null }] : undefined),
  ]);
  const provider: Eip1193Provider = {
    async request(args) {
      seen.push(args.method);
      if (args.method === "eth_chainId") return "0x1";
      if (args.method === "wallet_switchEthereumChain" && !seen.includes("wallet_addEthereumChain")) throw Object.assign(new Error("unknown chain"), { code: 4902 });
      return "0x" + "11".repeat(65);
    },
  };
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider, fetch: impl });
  await client.order(WALLET, { market: "predictfun:7", outcome: "Yes", side: "buy", price: "0.5", size: "1" });
  assert.deepEqual(seen, ["eth_chainId", "wallet_switchEthereumChain", "wallet_addEthereumChain", "eth_signTypedData_v4"]);
});
