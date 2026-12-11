import { test } from "node:test";
import assert from "node:assert/strict";

import { ActionFailedError, KairosError, WalletClient, type Action, type FetchLike } from "../src/index.ts";
import { WALLET, TOKEN, fakeWallet, loginRoutes, fakeFetch, step, type Call } from "./helpers.ts";

const BASE = "https://staging-execution.kairos.trade";
const OWNER = "https://staging-eu-west-1-polymarket.executor.kairos.trade";
const ID = "a".repeat(32);
const KEY = { clientId: "cid", apiKey: "key", apiSecret: "secret" };
const hint = (cell_url: string) => ({ error: "this node does not serve perps", cell_url });

test("wallet perp recovery keeps the client order ID and key on a single trusted hop", async () => {
  const called: { url: string; init?: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    called.push({ url, init });
    if (new URL(url).origin === BASE) return Response.json(hint(OWNER), { status: 503 });
    return Response.json({ venue: "polymarket_perps", orders: [{ clientOrderId: ID, status: "filled" }] });
  };
  const wallet = fakeWallet();
  const client = new WalletClient({ baseUrl: BASE, apiKey: KEY, provider: wallet.provider, fetch });
  client.useCredentials(WALLET, TOKEN);
  const signal = new AbortController().signal;
  const result = await client.perpOrders(WALLET, { venue: "polymarket_perps", clientOrderId: ID, signal });
  assert.equal(result.orders.length, 1);
  assert.equal(called.length, 2);
  assert.equal(called[1].url, called[0].url.replace(BASE, OWNER));
  assert.equal(new URL(called[1].url).searchParams.get("clientOrderId"), ID);
  assert.equal(called[1].init?.method, "GET");
  assert.equal(called[1].init?.redirect, "error");
  assert.equal(called[1].init?.signal, signal);
  const headers = new Headers(called[1].init?.headers);
  assert.equal(headers.get("x-api-secret"), KEY.apiSecret);
  assert.equal(headers.get("authorization"), null);
  assert.equal(new Headers(called[0].init?.headers).get("authorization"), "SIWE tok1");
  assert.equal(headers.get("x-kairos-wallet-api"), "2");
  assert.deepEqual(wallet.methods(), []);
});

test("partner uses a separate SIWE session at the owner and never follows a second owner hint", async () => {
  const wallet = fakeWallet();
  const regionalToken = { ...TOKEN, token: "regional-token" };
  const loginCallbacks: string[] = [];
  const { impl, calls } = fakeFetch([
    ...loginRoutes(regionalToken).map((route) => (call: Call) => new URL(call.url).origin === OWNER ? route(call) : undefined),
    ...loginRoutes(),
    (call) => {
      if (new URL(call.url).origin === BASE) {
        assert.equal(call.headers.authorization, "SIWE tok1");
        return [503, hint(OWNER)];
      }
      assert.equal(call.headers.authorization, "SIWE regional-token");
      assert.equal(call.headers["x-kairos-partner-id"], "acme");
      if (call.path.endsWith("perp-portfolio")) return [200, { venue: "polymarket_perps" }];
      return [503, hint(BASE)];
    },
  ]);
  const client = new WalletClient({
    baseUrl: BASE, partnerId: "acme", provider: wallet.provider, fetch: impl,
    onLogin: (_wallet, credentials) => loginCallbacks.push(credentials.token),
  });
  const portfolio = await client.perpPortfolio(WALLET);
  assert.equal(portfolio.venue, "polymarket_perps");
  await assert.rejects(client.perpOrders(WALLET), (e) => e instanceof KairosError && e.status === 503);
  assert.deepEqual(calls.map((call) => new URL(call.url).origin), [BASE, BASE, BASE, OWNER, OWNER, OWNER, BASE, OWNER]);
  assert.deepEqual(wallet.methods(), ["personal_sign", "personal_sign"]);
  assert.deepEqual(loginCallbacks, [TOKEN.token]);
});

test("untrusted hints, admission outages and ambiguous action results stay on the base", async () => {
  for (const body of [
    hint("https://untrusted.test"),
    hint(OWNER + "/other-path"),
    hint(BASE),
    { error: "identity admission unavailable", code: "CELL_UNAVAILABLE" },
    { ...hint(OWNER), code: "ORDER_OUTCOME_UNKNOWN" },
  ]) {
    const { impl, calls } = fakeFetch([() => [503, body]]);
    const client = new WalletClient({ baseUrl: BASE, apiKey: KEY, provider: fakeWallet().provider, fetch: impl });
    await assert.rejects(client.perpOrders(WALLET), (e) => e instanceof KairosError && e.status === 503);
    assert.equal(calls.length, 1);
  }
  const { impl, calls } = fakeFetch([() => [503, hint(OWNER)]]);
  const client = new WalletClient({ baseUrl: BASE, apiKey: KEY, provider: fakeWallet().provider, fetch: impl });
  await assert.rejects(client.answerAction("cancel-action", { signature: "0x01" }), (e) => e instanceof KairosError && e.status === 503);
  assert.deepEqual(calls.map((call) => [new URL(call.url).origin, call.method]), [[BASE, "POST"]]);
});

test("custom base can opt in to a trusted owner for a margin transfer read", async () => {
  const custom = "https://custom.test";
  const { impl, calls } = fakeFetch([
    (call) => new URL(call.url).origin === custom ? [503, hint(OWNER)] : [200, { id: "transfer1" }],
  ]);
  const options = { baseUrl: custom, apiKey: KEY, provider: fakeWallet().provider, fetch: impl };
  await assert.rejects(new WalletClient(options).perpTransfer(WALLET, "transfer1"), (e) => e instanceof KairosError && e.status === 503);
  const result = await new WalletClient({ ...options, trustedCellOrigins: [OWNER] }).perpTransfer(WALLET, "transfer1");
  assert.equal(result.id, "transfer1");
  assert.equal(new URL(calls[2].url).origin, OWNER);
});

const perpOrder = {
  type: "perpOrder", venue: "polymarket_perps", clientOrderId: ID, instrument: "1",
  orderType: "limit", side: "sell", reduceOnly: true, postOnly: false, price: "10", quantity: "1",
} satisfies Action;
const perpCancel = { type: "perpCancel", venue: "polymarket_perps", clientOrderId: ID } satisfies Action;

for (const action of [perpOrder, perpCancel]) {
  test(`lost ${action.type} acknowledgement is reconciled without another submission`, async () => {
    const errorCode = action.type === "perpOrder" ? "ORDER_OUTCOME_UNKNOWN" : "CANCEL_OUTCOME_UNKNOWN";
    const status = action.type === "perpOrder" ? "filled" : "cancelled";
    const { impl, calls } = fakeFetch([
      (call) => call.method === "POST" && call.path === "/v3/actions"
        ? [200, step({ status: "needs_signature", type: action.type, request: { method: "eth_signTypedData_v4", params: [WALLET, "{}"] } })]
        : undefined,
      (call) => call.method === "POST" ? [502, { error: "reply lost" }] : undefined,
      (call) => call.path === "/v3/actions/a1" ? [200, step({ status: "failed", type: action.type, errorCode })] : undefined,
      (call) => new URL(call.url).origin === BASE ? [503, hint(OWNER)] : [200, { orders: [{ clientOrderId: ID, status }] }],
    ]);
    const wallet = fakeWallet();
    const client = new WalletClient({ baseUrl: BASE, apiKey: KEY, provider: wallet.provider, fetch: impl, pollIntervalMs: 1 });
    await assert.rejects(client.run(WALLET, action), (e) => e instanceof ActionFailedError && e.step.errorCode === errorCode);
    const result = await client.perpOrders(WALLET, { venue: action.venue, clientOrderId: ID });
    assert.deepEqual(result.orders, [{ clientOrderId: ID, status }]);
    assert.deepEqual(wallet.methods(), ["eth_signTypedData_v4"]);
    assert.deepEqual(calls.map((call) => [call.method, new URL(call.url).origin]), [
      ["POST", BASE], ["POST", BASE], ["GET", BASE], ["GET", BASE], ["GET", OWNER],
    ]);
  });
}
