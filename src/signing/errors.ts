// Refusals from Kairos, REST and WebSocket alike.

export interface KairosOrderErrorContext {
  clientOrderId?: string;
  payloadId?: string;
  outcomeUnknown?: boolean;
}

/** A failed Kairos request with its wire error and any order recovery identifiers. */
export class KairosApiError extends Error {
  readonly status: number | undefined;
  /** e.g. `POLYMARKET_V2_TRADING_DISABLED` (409: V2 trading is paused; retry later). */
  readonly code: string | undefined;
  readonly body: unknown;
  readonly clientOrderId: string | undefined;
  readonly payloadId: string | undefined;
  readonly outcomeUnknown: boolean;

  constructor(message: string, status: number | undefined, body: unknown, order?: KairosOrderErrorContext) {
    super(message);
    this.name = "KairosApiError";
    this.status = status;
    this.code = errorCode(body);
    this.body = body;
    this.clientOrderId = order?.clientOrderId;
    this.payloadId = order?.payloadId;
    this.outcomeUnknown = order?.outcomeUnknown ?? false;
  }
}

export function mayHaveSubmitted(status: number | undefined, body?: unknown): boolean {
  const refusal = body as { rejected?: unknown } | null | undefined;
  return refusal?.rejected !== true && (status === undefined || status === 408 || status >= 500);
}

function errorCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const top = (body as { code?: unknown }).code;
  if (typeof top === "string" && top) return top;
  const details = (body as { error_details?: { code?: unknown } }).error_details;
  if (details && typeof details.code === "string" && details.code) return details.code;
  return undefined;
}
