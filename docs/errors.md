# Errors & Retries

## Error Classes

| Class | When Thrown | Key Fields |
| --- | --- | --- |
| `KairosError` | Any non-2xx HTTP response | `status`, `code`, `body`, `outcomeUnknown` |
| `ActionFailedError` | A `/v3` wallet action reaches `failed`, or is still working when the client gives up | `step` (with its `id`), `errorCode`, `outcomeUnknown` |
| `SafetyCheckError` | What Kairos prepared differs from what you asked for. Nothing was signed for that request | `prepared` |
| `FeeSettlementRequiredError` | Unpaid fees must be settled first (`FEE_SETTLEMENT_REQUIRED`) | Per venue: `assetKey`, `owedRaw`, `thresholdRaw`. As a USD total: `unifiedOwedMicroUsd`, `thresholdMicroUsd` |
| `TempoApprovalRequiredError` | The wallet has not approved Permit2 for its Tempo USDC.e (`TEMPO_APPROVAL_REQUIRED`) | `approvals`, for `wallet.approveTempo` |
| `WaitTimeoutError` | A wait gave up while the work goes on. Read it again, never repeat it | `last` |
| `PerpHistoryIncompleteError` | A paged perps history response returned `complete: false` | `cursor` |

## Checking Perps Errors

Use `isPerpError(err, code)` to match either the top-level `code` or `error_details.code`:

```ts
import { isPerpError } from "@kairos.trade/sdk";

try {
  await sdk.perps.placeOrder(order);
} catch (err) {
  if (isPerpError(err, "PERP_PRICE_OFF_GRID")) {
    // Re-fetch sdk.perps.instrumentRules(venue) and re-quantize price
  }
}
```

## Safe Retry Rules

- **Reads (`GET`)**: Safe to retry on `429` and `5xx`. When the server sends a retry delay, `KairosError.retryAfterSeconds` tells you how long to wait. SDK workflows with built-in retries also honor it.
- **Writes (`POST`/`DELETE`)**:
  - If `err.outcomeUnknown === false` (e.g. `400`, `403`, `409`, `422`), the write did **not** execute. Fix the input before retrying. A plain `503` belongs here too: the request was refused before it reached a venue, so retry it later.
  - If `err.outcomeUnknown === true` (`408`, `500`, `502`, `504`, or a code such as `ORDER_OUTCOME_UNKNOWN`), or the connection dropped, the write **may have executed**. Look up the order by `clientOrderId` (`perps.order` or `wallet.orders`) before placing again.
  - Collateral moves (`execution.collateral.open`) also set `outcomeUnknown` on some `400` and `503` answers, because the move may still be pending. Retry with the same idempotency key, never a new one.
