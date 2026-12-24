// Collateral moves over an API key (`/v1/collateral/*`).
// Moves real funds between an account's ledgers: every open requires a caller-visible Idempotency-Key so an
// unknown outcome can be retried only with that same key.

import { idempotencyKey, type CallOptions } from "./common.ts";
import { RestClient, type ExecutionPaths, type RestOptions } from "./rest.ts";
import type { components as ExecutionComponents } from "./openapi/execution.ts";

const DEFAULT_EXECUTION_URL = "https://execution.kairos.trade";
const RESERVED_IDEMPOTENCY_PREFIX = "perp-route-funding:";

type Exec = ExecutionComponents["schemas"];

export type CollateralLedgerRef = Exec["CollateralLedgerRef"];
export type CollateralRail = Exec["CollateralRail"];
export type CollateralQuote = Exec["CollateralQuoteResponse"];
export type CollateralMoveInput = Exec["CollateralMoveRequest"];
export type CollateralMoveOpened = Exec["CollateralMoveOpened"];
export type CollateralMoveStatus = Exec["CollateralMoveStatus"];
export type CollateralMovesQuery = NonNullable<ExecutionPaths["/v1/collateral/moves"]["get"]["parameters"]["query"]>;

/** `POST /v1/collateral/quote`. `deliver_exactly` defaults to `false` (quote prices spending `amount_usdc`). */
export type CollateralQuoteInput = Omit<Exec["CollateralQuoteRequest"], "deliver_exactly"> & {
  deliver_exactly?: boolean;
};

export type CollateralMoveState =
  | "pending"
  | "dispatching"
  | "submitted"
  | "dispatch_unknown"
  | "reconciling"
  | "completed"
  | "refunded"
  | "failed"
  | (string & {});

const TERMINAL_STATES = new Set(["completed", "refunded", "failed"]);

/** True when a collateral move has reached a terminal state (`completed`, `refunded`, or `failed`). */
export function isCollateralMoveFinal(state: string): boolean {
  return TERMINAL_STATES.has(state);
}

/** Generates a unique caller-owned `Idempotency-Key` for `CollateralClient.open()`. */
export function newCollateralIdempotencyKey(): string {
  return idempotencyKey();
}

/**
 * True when `move` belongs to `clientKey`.
 * `open()` echoes the raw header key, while `list()` and `get()` return the durable `move:<user_id>:<client_key>` form.
 */
export function matchesCollateralIdempotencyKey(
  move: Pick<CollateralMoveStatus, "idempotency_key">,
  clientKey: string,
): boolean {
  const trimmed = clientKey.trim();
  if (!trimmed) return false;
  if (move.idempotency_key === trimmed) return true;
  if (!move.idempotency_key.startsWith("move:")) return false;
  const separator = move.idempotency_key.indexOf(":", 5);
  return separator !== -1 && move.idempotency_key.slice(separator + 1) === trimmed;
}

export interface CollateralMoveOpenOptions extends CallOptions {
  /**
   * Caller-owned idempotency key (generate once with `newCollateralIdempotencyKey()`).
   * Required so the caller still holds the key if `open()` fails with `err.outcomeUnknown === true`
   * and can retry only with the same key or reconcile via `list()`.
   */
  idempotencyKey: string;
}

function validateIdempotencyKey(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) throw new TypeError("idempotencyKey is required");
  if (/[\r\n]/.test(trimmed)) throw new TypeError("idempotencyKey must not contain newlines");
  if (trimmed.startsWith(RESERVED_IDEMPOTENCY_PREFIX)) {
    throw new TypeError(`idempotencyKey must not start with reserved prefix "${RESERVED_IDEMPOTENCY_PREFIX}"`);
  }
  return trimmed;
}

function validateIntentId(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) throw new TypeError("intentId is required");
  return trimmed;
}

function requireAuth(authenticated: boolean): void {
  if (!authenticated) {
    throw new TypeError("collateral calls need `auth`: pass { apiKey: { clientId, apiKey, apiSecret } }");
  }
}

/** Collateral move client for authenticated accounts (`/v1/collateral/*`). Exposed as `sdk.execution.collateral`. */
export class CollateralClient {
  private readonly rest: RestClient<ExecutionPaths>;
  private readonly authenticated: boolean;

  constructor(options: RestOptions = {}) {
    this.authenticated = Boolean(options.auth);
    this.rest = new RestClient<ExecutionPaths>({
      ...options,
      baseUrl: options.baseUrl ?? DEFAULT_EXECUTION_URL,
    });
  }

  /** `GET /v1/collateral/rails`: rails available between this account's ledgers. Needs `trade:read`. */
  rails(opts: CallOptions = {}): Promise<CollateralRail[]> {
    requireAuth(this.authenticated);
    return this.rest.request("GET", "/v1/collateral/rails", { signal: opts.signal });
  }

  /** `POST /v1/collateral/quote`: prices a move between two ledgers. Needs `trade:read`. */
  quote(input: CollateralQuoteInput, opts: CallOptions = {}): Promise<CollateralQuote> {
    requireAuth(this.authenticated);
    return this.rest.request("POST", "/v1/collateral/quote", {
      body: { ...input, deliver_exactly: input.deliver_exactly ?? false },
      signal: opts.signal,
    });
  }

  /**
   * `POST /v1/collateral/moves`: opens a move under the caller's `idempotencyKey`. Needs `trade:execute`.
   * Never retries automatically; if the call fails with an unknown outcome, retry only with the same `idempotencyKey`
   * (a replay returns `created: false`) or inspect `list()` with `matchesCollateralIdempotencyKey()`.
   */
  open(input: CollateralMoveInput, opts: CollateralMoveOpenOptions): Promise<CollateralMoveOpened> {
    requireAuth(this.authenticated);
    const key = validateIdempotencyKey(opts?.idempotencyKey);
    return this.rest.request("POST", "/v1/collateral/moves", {
      headers: { "Idempotency-Key": key },
      body: input,
      signal: opts.signal,
    });
  }

  /** `GET /v1/collateral/moves`: lists the account's recent moves, newest first (up to 100). Needs `trade:read`. */
  list(query?: CollateralMovesQuery, opts: CallOptions = {}): Promise<CollateralMoveStatus[]> {
    requireAuth(this.authenticated);
    return this.rest.request("GET", "/v1/collateral/moves", { query, signal: opts.signal });
  }

  /** `GET /v1/collateral/moves/{intent_id}`: reads and refreshes one move owned by this account. Needs `trade:read`. */
  get(intentId: string, opts: CallOptions = {}): Promise<CollateralMoveStatus> {
    requireAuth(this.authenticated);
    return this.rest.request("GET", "/v1/collateral/moves/{intent_id}", {
      path: { intent_id: validateIntentId(intentId) },
      signal: opts.signal,
    });
  }
}
