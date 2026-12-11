# Errors & Retries

## Error Classes

| Class | When Thrown | Key Fields |
| --- | --- | --- |
| `KairosError` | Any non-2xx HTTP response | `status`, `code`, `body`, `outcomeUnknown` |
| `ActionFailedError` | A `/v3` wallet action reaches `failed` | `actionId`, `errorCode`, `outcomeUnknown` |
| `FeeSettlementRequiredError` | Server requires unpaid fees to be settled first (`FEE_SETTLEMENT_REQUIRED`) | `status`, `body` |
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
  - If `err.outcomeUnknown === false` (e.g. `400`, `403`, `409`, `422`), the write did **not** execute. Fix the input before retrying.
  - If `err.outcomeUnknown === true` (e.g. `502`/`503`/`504` or network drop), the write **may have executed**. Look up the order by `clientOrderId` (`perps.order` or `wallet.orderByClientId`) before placing again. See [order recovery](v3-partner-guide.md#recover-a-single-venue-order) for wallet and external signing.
