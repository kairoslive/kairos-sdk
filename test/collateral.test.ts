import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CollateralClient,
  createKairos,
  isCollateralMoveFinal,
  KairosError,
  matchesCollateralIdempotencyKey,
  newCollateralIdempotencyKey,
  type CollateralLedgerRef,
  type CollateralMoveInput,
  type CollateralMoveStatus,
} from "../src/index.ts";
import { fakeFetch } from "./helpers.ts";

const KEY = { clientId: "client-1", apiKey: "key-1", apiSecret: "secret-1" };
const SOURCE: CollateralLedgerRef = { venue: "polymarket", class: "spot", shard: null };
const DEST: CollateralLedgerRef = { venue: "hyperliquid", class: "spot", shard: null };

/** An executor error body: the top-level `code` is CamelCase, `error_details.code` is the documented one. */
function refusal(code: string, message: string) {
  const camel = code.toLowerCase().replace(/(?:^|_)([a-z])/g, (_, c: string) => c.toUpperCase());
  return { error: message, code: camel, error_details: { code, message } };
}

function stableCode(err: unknown): string | undefined {
  return ((err as KairosError).body as { error_details?: { code?: string } }).error_details?.code;
}

test("CollateralClient requires authentication before making requests", async () => {
  const { impl, calls } = fakeFetch([() => [200, []]]);
  const kairos = createKairos({ execution: { baseUrl: "https://exec.test" }, fetch: impl });

  assert.throws(() => kairos.execution.collateral.rails(), /need `auth`/);
  assert.throws(
    () => kairos.execution.collateral.quote({ source: SOURCE, destination: DEST, amount_usdc: "25" }),
    /need `auth`/,
  );
  assert.throws(
    () =>
      kairos.execution.collateral.open(
        { source: SOURCE, destination: DEST, amount_usdc: "25", quote_id: "q-1" },
        { idempotencyKey: newCollateralIdempotencyKey() },
      ),
    /need `auth`/,
  );
  assert.throws(() => kairos.execution.collateral.list(), /need `auth`/);
  assert.throws(() => kairos.execution.collateral.get("intent-1"), /need `auth`/);
  assert.equal(calls.length, 0);
});

test("CollateralClient lists rails and propagates execution errors", async () => {
  const rail = {
    rail_id: "poly_to_hl",
    source: SOURCE,
    destination: DEST,
    user_present: false,
    automated: true,
    route_label: "Polymarket -> Hyperliquid",
  };
  let step = 0;
  const { impl, calls } = fakeFetch([
    () => (++step === 1
      ? [200, [rail]]
      : [503, refusal("BRIDGE_EXECUTE_DISABLED", "Moving funds is not available on this deployment")]),
  ]);
  const kairos = createKairos({
    execution: { baseUrl: "https://exec.test", auth: { apiKey: KEY } },
    fetch: impl,
  });

  const rails = await kairos.execution.collateral.rails();
  assert.deepEqual(rails, [rail]);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "https://exec.test/v1/collateral/rails");
  assert.equal(calls[0].headers["x-client-id"], "client-1");
  assert.equal(calls[0].headers["x-api-key"], "key-1");
  assert.equal(calls[0].headers["x-api-secret"], "secret-1");

  await assert.rejects(
    kairos.execution.collateral.rails(),
    (err: unknown) => err instanceof KairosError && err.status === 503 && stableCode(err) === "BRIDGE_EXECUTE_DISABLED" && !err.outcomeUnknown,
  );
});

test("CollateralClient quotes moves with default deliver_exactly and surfaces unavailable reasons", async () => {
  const priced = {
    quote_id: "q_123",
    rail_id: "poly_to_hl",
    source: SOURCE,
    destination: DEST,
    amount_usdc: "100",
    bridge_fee_usdc: "0.25",
    total_debit_usdc: "100",
    receive_usdc: "99.75",
    estimated_receive_usdc: "99.80",
    bridge_eta_state: "measured",
    bridge_eta_p50_ms: 12000,
    bridge_eta_p95_ms: 25000,
    bridge_route_label: "Polymarket -> Hyperliquid",
    bridge_quote_unavailable: false,
    user_present: false,
    expires_at_ms: 1_800_000_000_000,
  };
  const unavailable = {
    ...priced,
    quote_id: "",
    bridge_fee_usdc: "0",
    total_debit_usdc: "0",
    receive_usdc: "0",
    estimated_receive_usdc: null,
    bridge_eta_state: "not_yet_measured",
    bridge_eta_p50_ms: null,
    bridge_eta_p95_ms: null,
    bridge_quote_unavailable: true,
    bridge_unavailable_reason: "amount_too_low",
  };
  let step = 0;
  const { impl, calls } = fakeFetch([
    () => {
      step += 1;
      if (step === 1) return [200, priced];
      if (step === 2) return [200, unavailable];
      return [403, refusal("BRIDGE_CAPABILITY_REQUIRED", "bridge capability is not enabled")];
    },
  ]);
  const client = new CollateralClient({ baseUrl: "https://exec.test", auth: { apiKey: KEY }, fetch: impl });

  const first = await client.quote({ source: SOURCE, destination: DEST, amount_usdc: "100" });
  assert.equal(first.quote_id, "q_123");
  assert.deepEqual(calls[0].body, {
    source: SOURCE,
    destination: DEST,
    amount_usdc: "100",
    deliver_exactly: false,
  });

  const second = await client.quote({ source: SOURCE, destination: DEST, amount_usdc: "1", deliver_exactly: true });
  assert.equal(second.bridge_quote_unavailable, true);
  assert.equal(second.bridge_unavailable_reason, "amount_too_low");
  assert.deepEqual(calls[1].body, {
    source: SOURCE,
    destination: DEST,
    amount_usdc: "1",
    deliver_exactly: true,
  });

  await assert.rejects(
    client.quote({ source: SOURCE, destination: DEST, amount_usdc: "50" }),
    (err: unknown) => err instanceof KairosError && err.status === 403 && stableCode(err) === "BRIDGE_CAPABILITY_REQUIRED",
  );
});

test("CollateralClient opens moves with required Idempotency-Key and supports safe replay after unknown outcomes", async () => {
  const input: CollateralMoveInput = {
    source: SOURCE,
    destination: DEST,
    amount_usdc: "50",
    quote_id: "q_123",
  };
  const key = newCollateralIdempotencyKey();
  assert.match(key, /^[0-9a-f-]{36}$/);
  assert.notEqual(key, newCollateralIdempotencyKey());

  let openAttempt = 0;
  const { impl, calls } = fakeFetch([
    (c) => {
      if (c.method === "POST" && c.path === "/v1/collateral/moves") {
        openAttempt += 1;
        return openAttempt === 1
          ? [504, { error: "gateway timeout" }]
          : [200, { intent_id: "intent-1", idempotency_key: key, state: "pending", created_at_ms: 1700000000000, created: false }];
      }
      if (c.method === "GET" && c.path === "/v1/collateral/moves") {
        return [200, [{
          intent_id: "intent-1",
          idempotency_key: `move:00000000-0000-4000-8000-000000000001:${key}`,
          state: "completed",
          source: SOURCE,
          destination: DEST,
          amount_usdc: "50",
          bridge_fee_usdc: "0.25",
          received_usdc: "49.75",
          refund_reason: null,
          failure_reason: null,
          tx_hashes: ["0xabc"],
          updated_at_ms: 1700000005000,
        }]];
      }
      return undefined;
    },
  ]);
  const kairos = createKairos({
    execution: { baseUrl: "https://exec.test", auth: { apiKey: KEY } },
    fetch: impl,
  });

  // Invalid idempotency keys fail locally without hitting the network.
  assert.throws(() => kairos.execution.collateral.open(input, { idempotencyKey: "" }), TypeError);
  assert.throws(() => kairos.execution.collateral.open(input, { idempotencyKey: "   " }), TypeError);
  assert.throws(() => kairos.execution.collateral.open(input, { idempotencyKey: "bad\nkey" }), TypeError);
  assert.throws(() => kairos.execution.collateral.open(input, { idempotencyKey: "perp-route-funding:123" }), TypeError);
  // The server reads a non-ASCII header value as a missing key.
  assert.throws(() => kairos.execution.collateral.open(input, { idempotencyKey: "clé-1" }), TypeError);
  assert.throws(() => kairos.execution.collateral.open(input, { idempotencyKey: "key-\u{1F511}" }), TypeError);
  assert.equal(calls.length, 0);

  // Unknown-outcome failure does not auto-retry; caller keeps the key and retries explicitly with the same key.
  await assert.rejects(
    kairos.execution.collateral.open(input, { idempotencyKey: `  ${key}  ` }),
    (err: unknown) => err instanceof KairosError && err.status === 504 && err.outcomeUnknown === true,
  );
  assert.equal(calls.length, 1, "open must never silently retry on its own");
  assert.equal(calls[0].headers["Idempotency-Key"], key);

  const replayed = await kairos.execution.collateral.open(input, { idempotencyKey: key });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers["Idempotency-Key"], key);
  assert.equal(replayed.intent_id, "intent-1");
  assert.equal(replayed.idempotency_key, key);
  assert.equal(replayed.created, false);
  assert.equal(isCollateralMoveFinal(replayed.state), false);

  // Reconciling via list() matches the account-scoped durable key (`move:<user_id>:<client_key>`).
  const history = await kairos.execution.collateral.list();
  const found = history.find((move) => matchesCollateralIdempotencyKey(move, key));
  assert.equal(found?.intent_id, "intent-1");
  assert.equal(isCollateralMoveFinal(found!.state), true);
  assert.equal(isCollateralMoveFinal("refunded"), true);
  assert.equal(isCollateralMoveFinal("failed"), true);
  assert.equal(isCollateralMoveFinal("reconciling"), false);

  const withColon: Pick<CollateralMoveStatus, "idempotency_key"> = {
    idempotency_key: "move:00000000-0000-4000-8000-000000000001:bot:run:42",
  };
  assert.equal(matchesCollateralIdempotencyKey(withColon, "bot:run:42"), true);
  assert.equal(matchesCollateralIdempotencyKey(withColon, "run:42"), false);
  assert.equal(matchesCollateralIdempotencyKey({ idempotency_key: "plain-key" }, "plain-key"), true);
  assert.equal(matchesCollateralIdempotencyKey(withColon, "   "), false);
});

test("CollateralClient reads move status by intent id and rejects empty ids", async () => {
  const status: CollateralMoveStatus = {
    intent_id: "intent/1",
    idempotency_key: "move:00000000-0000-4000-8000-000000000001:k1",
    state: "submitted",
    source: SOURCE,
    destination: DEST,
    amount_usdc: "10",
    bridge_fee_usdc: "0",
    received_usdc: null,
    refund_reason: null,
    failure_reason: null,
    tx_hashes: [],
    updated_at_ms: 1700000001000,
  };
  const { impl, calls } = fakeFetch([
    (c) => (c.path === "/v1/collateral/moves/intent%2F1" ? [200, status] : undefined),
    (c) => (c.path === "/v1/collateral/moves/missing" ? [404, refusal("VALIDATION_MARKET_NOT_FOUND", "no such movement")] : undefined),
    (c) => (c.path === "/v1/collateral/moves" && c.url.includes("user=other-user")
      ? [403, refusal("AUTH_IDENTITY_MISMATCH", "A movement history belongs to the account that owns it")]
      : undefined),
    (c) => (c.path === "/v1/collateral/moves" ? [200, [status]] : undefined),
  ]);
  const client = new CollateralClient({ baseUrl: "https://exec.test", auth: { apiKey: KEY }, fetch: impl });

  assert.throws(() => client.get(""), TypeError);
  assert.throws(() => client.get("   "), TypeError);
  assert.equal(calls.length, 0);

  const got = await client.get("intent/1");
  assert.equal(got.state, "submitted");
  assert.equal(calls[0].path, "/v1/collateral/moves/intent%2F1");

  await client.list({ user: "00000000-0000-4000-8000-000000000001" });
  assert.equal(calls[1].url, "https://exec.test/v1/collateral/moves?user=00000000-0000-4000-8000-000000000001");

  await assert.rejects(client.get("missing"), (err: unknown) => err instanceof KairosError && err.status === 404);
  await assert.rejects(
    client.list({ user: "other-user" }),
    (err: unknown) => err instanceof KairosError && err.status === 403 && stableCode(err) === "AUTH_IDENTITY_MISMATCH",
  );
});

test("CollateralClient exposes no quote authorization helper for first-party session routes", async () => {
  const { impl, calls } = fakeFetch([
    () => [403, refusal("BRIDGE_ROUTE_UNAVAILABLE", "interactive session required")],
  ]);
  const kairos = createKairos({
    execution: { baseUrl: "https://exec.test", auth: { apiKey: KEY } },
    fetch: impl,
  });

  assert.equal("authorize" in kairos.execution.collateral, false);
  assert.equal("authorizeQuote" in kairos.execution.collateral, false);
  await assert.rejects(
    kairos.execution.request("POST", "/v1/collateral/quotes/{quote_id}/authorization", {
      path: { quote_id: "q_1" },
      body: { mapping: "0x1", transfer: "0x2" },
    }),
    (err: unknown) => err instanceof KairosError && err.status === 403,
  );
  assert.equal(calls[0].path, "/v1/collateral/quotes/q_1/authorization");
});

test("CollateralClient open reports an unknown outcome when the server may have kept the move", async () => {
  const input: CollateralMoveInput = { source: SOURCE, destination: DEST, amount_usdc: "50", quote_id: "q_123" };
  const outcome = async (status: number, body: unknown) => {
    const { impl, calls } = fakeFetch([() => [status, body]]);
    const client = new CollateralClient({ baseUrl: "https://exec.test", auth: { apiKey: KEY }, fetch: impl });
    const err = await client.open(input, { idempotencyKey: "bot run\t42~" }).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof KairosError);
    assert.equal(err.status, status);
    assert.deepEqual(err.body, body);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers["Idempotency-Key"], "bot run\t42~");
    return err.outcomeUnknown;
  };

  assert.equal(await outcome(503, refusal("BRIDGE_ROUTER_UNAVAILABLE", "the collateral router is unavailable")), true);
  assert.equal(await outcome(400, refusal("BRIDGE_ROUTE_UNAVAILABLE", "the movement was refused: signer_backpressure")), true);
  assert.equal(await outcome(400, refusal("BRIDGE_ROUTE_UNAVAILABLE", "the movement was refused: quote_replay_mismatch")), true);
  assert.equal(await outcome(500, refusal("INTERNAL_ERROR", "internal error")), true);

  // These are answered before a move exists.
  assert.equal(await outcome(503, refusal("BRIDGE_EXECUTE_DISABLED", "bridge execution is disabled")), false);
  assert.equal(await outcome(403, refusal("BRIDGE_ROUTE_UNAVAILABLE", "this rail is not available")), false);
  assert.equal(await outcome(400, refusal("VALIDATION_INVALID_ORDER", "no rail moves funds between these ledgers")), false);
  assert.equal(await outcome(429, refusal("BRIDGE_RATE_LIMITED", "Too many collateral requests")), false);
});

test("CollateralClient open passes a dropped connection or an abort through without a second attempt", async () => {
  const input: CollateralMoveInput = { source: SOURCE, destination: DEST, amount_usdc: "50", quote_id: "q_123" };
  let attempts = 0;
  const dropped = new CollateralClient({
    baseUrl: "https://exec.test",
    auth: { apiKey: KEY },
    fetch: async () => {
      attempts += 1;
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(dropped.open(input, { idempotencyKey: "k-1" }), /fetch failed/);
  assert.equal(attempts, 1);

  const abort = new AbortController();
  const hanging = new CollateralClient({
    baseUrl: "https://exec.test",
    auth: { apiKey: KEY },
    fetch: (_url, init) => {
      attempts += 1;
      return new Promise((_, reject) => {
        if (!init?.signal) return reject(new Error("no signal"));
        init.signal.addEventListener("abort", () => reject(init.signal!.reason));
      });
    },
  });
  const pending = hanging.open(input, { idempotencyKey: "k-1", signal: abort.signal });
  abort.abort(new Error("caller gave up"));
  await assert.rejects(pending, /caller gave up/);
  assert.equal(attempts, 2);
});

test("CollateralClient reads and quotes honour the caller's abort signal", async () => {
  const { impl, calls } = fakeFetch([() => [200, []]]);
  const client = new CollateralClient({ baseUrl: "https://exec.test", auth: { apiKey: KEY }, fetch: impl });
  const { signal } = new AbortController();
  await client.rails({ signal });
  await client.quote({ source: SOURCE, destination: DEST, amount_usdc: "1" }, { signal });
  await client.list(undefined, { signal });
  await client.get("intent-1", { signal });
  assert.deepEqual(calls.map((c) => c.signal), [signal, signal, signal, signal]);
});
