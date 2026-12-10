# Perpetuals & Regional Routing

`sdk.perps` supports three venues:
- `hyperliquid_perps`
- `polymarket_perps`
- `kalshi_margin`

## Public Market Data (`sdk.perps.markets`)

No API key is required for:
- `venues()`, `instruments({ venue })`
- `snapshot(venue, instrument, { depth })`, `currentFunding(venue, instrument)`
- `trades`, `allTrades`, `candles`, `funding`, `state`, `liquidations`

## Authenticated Execution (`sdk.perps`)

Requires an API key (`{ apiKey: { clientId, apiKey, apiSecret } }`):
- Reads: `account`, `positions`, `orders`, `order`, `fills`, `fillHistory`, `orderHistory`, `allFills`, `allOrders`, `fundingPayments`, `kalshiAccounts`, `instrumentRules`, `leverage`
- Writes (`trade:execute` scope): `placeOrder`, `cancelOrder`, `cancelAll`, `reconcile`

Always generate a unique `client_order_id` with `newClientOrderId()` so retries are idempotent.

## Regional Cell Routing

Venues such as `hyperliquid_perps` and `polymarket_perps` are served by regional execution cells. When you send a request to the central execution host, it responds with:

- HTTP `503`
- `code: "PERP_UNAVAILABLE"`
- `error_details.details` containing `cell_url=<base URL>`

`PerpsClient` automatically extracts `cell_url` (using `extractPerpCellUrl`) and retries the request against that regional cell only if its exact HTTPS origin is in the environment's allowlist (`PERPS_CELL_ORIGINS` for standard Kairos hosts, or explicit `trustedCellOrigins` for custom `executionUrl` values; since 0.7.0). Otherwise, it rethrows the original `503` error. You can also call `extractPerpCellUrl(err)` and `resolveTrustedCellOrigins(baseUrl)` directly if you inspect errors yourself.
