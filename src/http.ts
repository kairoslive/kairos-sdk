// Shared HTTP transport: JSON in, JSON out, one error type.

export type HttpMethod = "GET" | "POST" | "DELETE" | "PATCH" | "PUT";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Server codes meaning a request may have taken effect even though it did not answer cleanly. */
const UNKNOWN_CODES = new Set(["ORDER_OUTCOME_UNKNOWN", "CANCEL_OUTCOME_UNKNOWN", "PERP_OUTCOME_UNKNOWN"]);

/** A non-2xx response. `status` is the HTTP status; `body` is the parsed JSON, or the raw text when it is not JSON. */
export class KairosError extends Error {
  readonly status: number;
  readonly body: unknown;
  /** The machine-readable code from the body (`code`, `errorCode` or `error.code`), when the server sent one. */
  readonly code: string | undefined;

  /** The server's Retry-After delay in whole seconds, when provided. */
  readonly retryAfterSeconds?: number;

  constructor(status: number, message: string, body: unknown, retryAfterSeconds?: number) {
    super(message);
    this.name = "KairosError";
    this.status = status;
    this.body = body;
    this.code = bodyCode(body);
    this.retryAfterSeconds = retryAfterSeconds;
  }

  /**
   * True when the request may still have taken effect, so an order or cancel may be live: check open orders before retrying.
   * That is a `500`, `502`, `504` or `408` (the server stopped answering mid-request), or a body coded `ORDER_OUTCOME_UNKNOWN`,
   * `CANCEL_OUTCOME_UNKNOWN` or `PERP_OUTCOME_UNKNOWN`. A `503` is false: it means the request was refused before reaching a venue.
   */
  get outcomeUnknown(): boolean {
    if (this.code && UNKNOWN_CODES.has(this.code)) return true;
    return this.status === 500 || this.status === 502 || this.status === 504 || this.status === 408;
  }
}

/**
 * `409` with code `FEE_SETTLEMENT_REQUIRED`: the wallet owes at least the settlement threshold in trading fees.
 * Pay with `wallet.fees.settle(wallet, venue)`, then retry. Amounts are integer strings in the asset's base units.
 */
export class FeeSettlementRequiredError extends KairosError {
  /** `evm:<chainId>:<token>`: the collateral the fees are owed in. */
  readonly assetKey: string;
  readonly owedRaw: string;
  readonly thresholdRaw: string;

  constructor(status: number, message: string, body: Record<string, unknown>) {
    super(status, message, body);
    this.name = "FeeSettlementRequiredError";
    this.assetKey = String(body.assetKey ?? "");
    this.owedRaw = String(body.owedRaw ?? "");
    this.thresholdRaw = String(body.thresholdRaw ?? "");
  }
}

export interface HttpOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  fetch?: FetchLike;
}

export interface RequestOptions {
  query?: Query;
  body?: unknown;
  headers?: Record<string, string>;
  /** Aborts the request. */
  signal?: AbortSignal;
  redirect?: RequestRedirect;
}

export class Http {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: FetchLike;

  constructor(opts: HttpOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.headers = opts.headers ?? {};
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  async request<T>(method: HttpMethod, path: string, opts: RequestOptions = {}): Promise<T> {
    return await readBody(await this.requestResponse(method, path, opts)) as T;
  }

  /** For binary responses and response headers. Non-2xx responses still throw KairosError. */
  async requestResponse(method: HttpMethod, path: string, opts: RequestOptions = {}): Promise<Response> {
    opts.signal?.throwIfAborted();
    const url = this.baseUrl + path + queryString(opts.query);
    const headers: Record<string, string> = { accept: "application/json", ...this.headers, ...opts.headers };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: opts.signal,
      redirect: opts.redirect,
    });
    if (!res.ok) {
      const body = await readBody(res);
      const retryAfter = res.headers.get("retry-after")?.trim();
      const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined;
      const retryAfterSeconds = Number.isSafeInteger(seconds) ? seconds : undefined;
      throw httpError(res.status, errorMessage(body) ?? `${method} ${path} failed with ${res.status}`, body, retryAfterSeconds);
    }
    return res;
  }

  get<T>(path: string, query?: Query, headers?: Record<string, string>, signal?: AbortSignal): Promise<T> {
    return this.request<T>("GET", path, { query, headers, signal });
  }

  post<T>(path: string, body?: unknown, query?: Query, signal?: AbortSignal): Promise<T> {
    return this.request<T>("POST", path, { body, query, signal });
  }
}

type QueryValue = string | number | boolean;
export type Query = Record<string, QueryValue | readonly QueryValue[] | undefined | null>;

function httpError(status: number, message: string, body: unknown, retryAfterSeconds?: number): KairosError {
  if (bodyCode(body) === "FEE_SETTLEMENT_REQUIRED") return new FeeSettlementRequiredError(status, message, body as Record<string, unknown>);
  return new KairosError(status, message, body, retryAfterSeconds);
}

function queryString(query?: Query): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item));
    } else if (value !== undefined && value !== null) {
      params.set(key, String(value));
    }
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

function bodyCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as Record<string, unknown>;
  if (typeof b.code === "string") return b.code;
  if (typeof b.errorCode === "string") return b.errorCode;
  // Market Data API: {"error": {"code": "rate_limited", "message": "…"}}.
  if (b.error && typeof b.error === "object" && typeof (b.error as Record<string, unknown>).code === "string") {
    return (b.error as Record<string, unknown>).code as string;
  }
  return undefined;
}

function errorMessage(body: unknown): string | undefined {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    if (typeof b.error === "string") return b.error;
    if (b.error && typeof b.error === "object" && typeof (b.error as Record<string, unknown>).message === "string") {
      return (b.error as Record<string, unknown>).message as string;
    }
    if (typeof b.detail === "string") return b.detail;
    if (typeof b.message === "string") return b.message;
  }
  // Request-shape rejections come back as plain text.
  if (typeof body === "string" && body.trim()) return body.trim().slice(0, 500);
  return undefined;
}

async function readBody(response: Response): Promise<unknown> {
  const body = await response.text();
  if (!body) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}
