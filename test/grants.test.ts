import { mock, test } from "node:test";
import assert from "node:assert/strict";

import { KairosError, SafetyCheckError, WalletClient, type GrantChallenge, type GrantRequest, type WalletGrant } from "../src/index.ts";
import { typedDataDigest } from "../src/typed-data.ts";
import { fields } from "./bridge-docs.ts";
import { CHECKSUMMED, SIG, TOKEN, fakeFetch, fakeWallet, loginRoutes, type Call } from "./helpers.ts";

const W = CHECKSUMMED.toLowerCase();
const KEY = { clientId: "cid", apiKey: "key", apiSecret: "secret" };
const GRANT_ID = "1637c691-f4cb-4b29-90ed-b3a19fa920cc";
const CHALLENGE_ID = "0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
const EXPIRES = "2999-01-01T00:00:00.000Z";
const ASK: GrantRequest = { scopes: ["trade:read", "position:read"], expiresAt: EXPIRES };
const GRANT: WalletGrant = {
  id: GRANT_ID, partnerId: "acme", partnerName: "Acme", wallet: W, scopes: ["position:read", "trade:read"], createdAt: "2026-12-24T00:00:00Z", expiresAt: EXPIRES, lastUsedAt: null, revokedAt: null,
};

function challenge(edit: (c: any) => void = () => {}): GrantChallenge {
  const c = {
    challengeId: CHALLENGE_ID,
    signBy: "2998-01-01T00:05:00.123456Z",
    typedData: {
      domain: { name: "Kairos Wallet Grants", version: "1", chainId: 137 },
      primaryType: "WalletGrant",
      types: {
        EIP712Domain: fields("name:string version:string chainId:uint256"),
        WalletGrant: fields("wallet:address environment:string partnerId:string partnerName:string credentialId:string scopes:string notice:string expiresAt:string challengeId:string signBy:string"),
      },
      message: {
        wallet: W, environment: "exec.test", partnerId: "acme", partnerName: "Acme", credentialId: "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d", scopes: "position:read,trade:read",
        notice: "This grant cannot place orders or move funds.", expiresAt: EXPIRES, challengeId: CHALLENGE_ID, signBy: "2998-01-01T00:05:00.123Z",
      },
    },
  };
  edit(c);
  return c;
}

const server = (c = challenge()) =>
  fakeFetch([
    ...loginRoutes(),
    (r) => (r.path === "/v3/grants/challenge" ? [200, c] : undefined),
    (r) => (r.path === "/v3/grants" ? [200, GRANT] : undefined),
    (r) => (r.path === "/v3/grants/manage" ? ((r.body as { operation: string }).operation === "revoke" ? [204, undefined] : (r.body as { operation: string }).operation === "list" ? [200, { grants: [GRANT] }] : [200, GRANT]) : undefined),
    (r) => (r.path.endsWith("/trade-preview") ? [200, { previewOnly: true, orders: [] }] : r.path.startsWith("/v3/wallets/") ? [200, { orders: [], positions: [], records: [], nextCursor: null }] : undefined),
  ]);
const keyClient = (impl: typeof fetch | ((url: string, init?: RequestInit) => Promise<Response>), provider = fakeWallet().provider) => new WalletClient({ baseUrl: "https://exec.test", apiKey: KEY, provider, fetch: impl });
const last = (calls: Call[]) => calls[calls.length - 1];

test("grants.request: asks with the API key, has the wallet sign exactly that grant, and confirms it", async () => {
  const { impl, calls } = server();
  const wallet = fakeWallet();
  assert.deepEqual(await keyClient(impl, wallet.provider).grants.request(CHECKSUMMED, ASK), GRANT);
  assert.deepEqual(calls.map((c) => c.path), ["/v3/grants/challenge", "/v3/grants"]);
  assert.deepEqual(calls[0].body, { wallet: W, scopes: ["position:read", "trade:read"], expiresAt: EXPIRES });
  assert.deepEqual(calls[1].body, { challengeId: CHALLENGE_ID, signature: SIG });
  for (const c of calls) assert.deepEqual([c.headers["x-api-key"], c.headers.authorization], ["key", undefined]);
  const signed = wallet.requests.find((r) => r.method === "eth_signTypedData_v4")!;
  assert.equal(signed.params![0], W);
  assert.deepEqual(JSON.parse(signed.params![1] as string), challenge().typedData);
});

test("grants.sign: refuses a challenge that differs from what was asked, before the wallet is prompted", async () => {
  const cases: [string, (c: any) => void][] = [
    ["wider scopes", (c) => (c.typedData.message.scopes = "position:read,trade:prepare,trade:read")],
    ["no expiry", (c) => (c.typedData.message.expiresAt = "never")],
    ["another wallet", (c) => (c.typedData.message.wallet = "0x" + "66".repeat(20))],
    ["another environment", (c) => (c.typedData.message.environment = "other.test")],
    ["another partner", (c) => (c.typedData.message.partnerId = "mallory")],
    ["another challenge", (c) => (c.typedData.message.challengeId = GRANT_ID)],
    ["another deadline", (c) => (c.typedData.message.signBy = "2998-01-02T00:00:00.000Z")],
    ["a passed deadline", (c) => (c.signBy = "2020-01-01T00:00:00Z")],
    ["another message type", (c) => (c.typedData.primaryType = "ManageGrant")],
    ["another domain", (c) => (c.typedData.domain.name = "USD Coin")],
    ["a contract in the domain", (c) => (c.typedData.domain.verifyingContract = "0x" + "66".repeat(20))],
    ["a field left out of the signed types", (c) => c.typedData.types.WalletGrant.splice(5, 1)],
    ["an extra field", (c) => (c.typedData.message.amount = "1")],
  ];
  for (const [what, edit] of cases) {
    const wallet = fakeWallet();
    // The browser half: a partner id, no API key.
    const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "Acme", provider: wallet.provider, fetch: fakeFetch([]).impl });
    await assert.rejects(client.grants.sign(CHECKSUMMED, challenge(edit), ASK), (e: unknown) => e instanceof SafetyCheckError, what);
    assert.deepEqual(wallet.methods(), [], what);
    assert.equal(await client.grants.sign(CHECKSUMMED, challenge(), ASK), SIG);
  }
});

test("grants: access until revoked must be asked for, and the API key half refuses a partner id", async () => {
  const { impl, calls } = server(challenge((c) => (c.typedData.message.expiresAt = "never")));
  const grants = keyClient(impl).grants;
  await grants.request(CHECKSUMMED, { ...ASK, expiresAt: null });
  assert.equal((calls[0].body as { expiresAt: unknown }).expiresAt, null);
  await assert.rejects(grants.challenge(CHECKSUMMED, { scopes: ASK.scopes } as GrantRequest), /expiresAt must be a date, or null/);
  await assert.rejects(grants.challenge(CHECKSUMMED, { scopes: ["trade:read", "trade:read"], expiresAt: null }), /each permission once/);
  const partner = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: fakeWallet().provider, fetch: impl });
  await assert.rejects(partner.grants.challenge(CHECKSUMMED, ASK), /with your API key/);
  assert.throws(() => partner.useGrant(CHECKSUMMED, GRANT), /only with the API key/);
});

test("grants.list, reduce and revoke: the wallet's signature is the only credential sent", async () => {
  const { impl, calls } = server();
  const wallet = fakeWallet();
  const client = keyClient(impl, wallet.provider);
  client.useCredentials(CHECKSUMMED, TOKEN);
  assert.deepEqual(await client.grants.list(CHECKSUMMED), [GRANT]);
  await client.grants.reduce(CHECKSUMMED, GRANT_ID.toUpperCase(), { scopes: ["position:read"], expiresAt: new Date(EXPIRES) });
  assert.equal(await client.grants.revoke(CHECKSUMMED, GRANT_ID), undefined);
  const bodies = calls.map((c) => c.body as Record<string, any>);
  assert.deepEqual(bodies.map(({ issuedAt, ...b }) => b), [
    { wallet: W, operation: "list", signature: SIG },
    { wallet: W, operation: "reduce", grantId: GRANT_ID, scopes: ["position:read"], expiresAt: EXPIRES, signature: SIG },
    { wallet: W, operation: "revoke", grantId: GRANT_ID, signature: SIG },
  ]);
  for (const c of calls) assert.deepEqual(Object.keys(c.headers).sort(), ["accept", "content-type"]);
  const signed = wallet.requests.filter((r) => r.method === "eth_signTypedData_v4").map((r) => JSON.parse(r.params![1] as string).message);
  assert.deepEqual(signed.map((m) => [m.operation, m.grantId, m.scopes, m.expiresAt]), [["list", "", "", ""], ["reduce", GRANT_ID, "position:read", EXPIRES], ["revoke", GRANT_ID, "", ""]]);
  signed.forEach((m, i) => assert.equal(m.issuedAt, bodies[i].issuedAt));
  await assert.rejects(client.grants.revoke(CHECKSUMMED, "not-an-id"), /grant's id/);
});

test("grants.reduce signs the digest the server verifies", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_005_000 });
  try {
    const wallet = fakeWallet();
    const { impl } = server();
    const client = new WalletClient({ baseUrl: "https://execution.example", apiKey: KEY, provider: wallet.provider, fetch: impl });
    await client.grants.reduce("0x1234567890123456789012345678901234567890", GRANT_ID, { scopes: ["trade:read", "position:read"], expiresAt: "2030-01-01T00:00:00Z" });
    const doc = JSON.parse(wallet.requests.find((r) => r.method === "eth_signTypedData_v4")!.params![1] as string);
    assert.equal(typedDataDigest(doc), "0x9a8db4fc74fbbc433029ef86201950ce099653f73cb7c1c39ba1da8a44218275");
  } finally {
    mock.timers.reset();
  }
});

test("useGrant: covered reads carry the grant beside the API key, with no login and no wallet; the rest are unchanged", async () => {
  const { impl, calls } = server();
  const client = new WalletClient({ baseUrl: "https://exec.test", apiKey: KEY, fetch: impl });
  client.useCredentials(W, TOKEN);
  client.useGrant(CHECKSUMMED, { id: GRANT_ID, scopes: ["balance:read", "position:read", "trade:read", "quote:read", "trade:prepare"] });
  const route = { market: "predictfun:42", outcome: "Yes", size: 5, maxPrice: "0.5" };
  const covered: (() => Promise<unknown>)[] = [
    () => client.status(W), () => client.orders(W), () => client.positions(W), () => client.perpOrders(W), () => client.perpPortfolio(W),
    () => client.routeQuote(W, route), () => client.bridgeQuote(W, { sourceVenue: "polymarket", destinationVenue: "predictfun", amount: "5" }), () => client.tradePreview(W, route),
  ];
  for (const read of covered) {
    await read();
    const { headers, path } = last(calls);
    assert.deepEqual([headers["x-kairos-grant-id"], headers["x-api-key"], headers["x-kairos-wallet-api"], headers.authorization, headers["x-kairos-partner-id"]], [GRANT_ID, "key", "2", undefined, undefined], path);
  }
  assert.deepEqual(last(calls).body, { market: "predictfun:42", outcome: "Yes", size: "5", maxPrice: "0.5" });
  await client.orderRecoveryPage(W, { cursor: "c" });
  assert.deepEqual([last(calls).headers["x-kairos-grant-id"], last(calls).headers.authorization], [undefined, `SIWE ${TOKEN.token}`]);

  client.useGrant(W, { id: GRANT_ID, scopes: ["position:read"] });
  await client.orders(W);
  assert.equal(last(calls).headers["x-kairos-grant-id"], undefined, "a scope the grant lacks reads as before");
  await assert.rejects(client.tradePreview(W, route), /trade:prepare/);
  client.useGrant(W, undefined);
  await client.positions(W);
  assert.equal(last(calls).headers["x-kairos-grant-id"], undefined);
});

test("useGrant: a refused grant is not retried with a login or at another executor", async () => {
  const refused = fakeFetch([() => [403, { error: "wallet grant unavailable or permission denied" }]]);
  const client = new WalletClient({ baseUrl: "https://staging-execution.kairos.trade", apiKey: KEY, fetch: refused.impl });
  client.useGrant(W, GRANT);
  await assert.rejects(client.orders(W), (e: unknown) => e instanceof KairosError && e.status === 403);
  assert.equal(refused.calls.length, 1);
  const hinted = fakeFetch([() => [503, { error: "elsewhere", cell_url: "https://staging-eu-west-1-polymarket.executor.kairos.trade" }]]);
  const other = new WalletClient({ baseUrl: "https://staging-execution.kairos.trade", apiKey: KEY, fetch: hinted.impl });
  other.useGrant(W, GRANT);
  await assert.rejects(other.perpOrders(W), (e: unknown) => e instanceof KairosError && e.status === 503);
  assert.equal(hinted.calls.length, 1);
});

test("grants.sign and useGrant: refuse malformed/empty challenge fields as SafetyCheckError and canonicalize grant ids", async () => {
  const client = new WalletClient({ baseUrl: "https://exec.test", partnerId: "acme", provider: fakeWallet().provider, fetch: fakeFetch([]).impl });
  for (const [what, bad] of [
    ["null typedData", { ...challenge(), typedData: null } as unknown as GrantChallenge],
    ["missing message", challenge((c) => delete c.typedData.message)],
    ["missing challengeId", challenge((c) => (c.challengeId = ""))],
    ["non-string partnerName", challenge((c) => (c.typedData.message.partnerName = 42))],
    ["blank notice", challenge((c) => (c.typedData.message.notice = "   "))],
    ["blank credentialId", challenge((c) => (c.typedData.message.credentialId = ""))],
  ] as [string, GrantChallenge][]) {
    await assert.rejects(client.grants.sign(CHECKSUMMED, bad, ASK), SafetyCheckError, what);
  }
  const { impl, calls } = server();
  const key = new WalletClient({ baseUrl: "https://exec.test", apiKey: KEY, fetch: impl });
  assert.throws(() => key.useGrant(W, { id: "not-a-uuid", scopes: ["trade:read"] }), /grant's id/);
  key.useGrant(W, { id: GRANT_ID.toUpperCase(), scopes: ["trade:read"] });
  await key.orders(W);
  assert.equal(last(calls).headers["x-kairos-grant-id"], GRANT_ID);
});
