# Perpetuals & Regional Routing

`sdk.perps` targets production (`https://execution.kairos.trade`, `https://md.kairos.trade`, `https://data.kairos.trade`) by default and supports three venues:
- `hyperliquid_perps`
- `polymarket_perps`
- `kalshi_margin`

## Public Market Data (`sdk.perps.markets`)

No API key is required for:
- `venues()`, `instruments({ venue })`, `instrumentMatches()`
- `snapshot(venue, instrument, { depth })`, `currentFunding(venue, instrument)`
- `trades`, `allTrades`, `candles`, `funding`, `state`, `liquidations`

## Authenticated Execution (`sdk.perps`)

Requires an API key (`{ apiKey: { clientId, apiKey, apiSecret } }`):
- Reads (`trade:read` scope): `account`, `positions`, `orders`, `order`, `fills`, `fillHistory`, `orderHistory`, `allFills`, `allOrders`, `fundingPayments`, `kalshiAccounts`, `routeQuote`, `instrumentRules`, `leverage`
- Writes (`trade:execute` scope): `placeOrder`, `cancelOrder`, `cancelAll`, `reconcile`

Always generate a unique `client_order_id` with `newClientOrderId()` so retries are idempotent.

## Regional Cell Routing

Venues such as `hyperliquid_perps` and `polymarket_perps` are served by regional execution cells. When you send a request to the central execution host, it responds with:

- HTTP `503`
- `code: "PERP_UNAVAILABLE"`
- `error_details.details` containing `cell_url=<base URL>`

`PerpsClient` automatically extracts `cell_url` (using `extractPerpCellUrl`) and retries the request against that regional cell only if its exact HTTPS origin is in the environment's allowlist (`PERPS_CELL_ORIGINS` for standard Kairos hosts, or explicit `trustedCellOrigins` for custom `executionUrl` values; since 0.7.0). Otherwise, it rethrows the original `503` error. You can also call `extractPerpCellUrl(err)` and `resolveTrustedCellOrigins(baseUrl)` directly if you inspect errors yourself.

### V3 wallet reads

The wallet client's `perpOrders`, `perpPortfolio`, and `perpTransfer` methods can follow a wallet API `503` with a top-level `cell_url` once, using the same environment allowlist. Set `wallet.trustedCellOrigins` for a custom base URL. In partner mode, the regional executor needs its own wallet sign-in. The SDK keeps that token separate from the base URL credentials. To recover a perp order after a lost response, call `perpOrders` with the original `venue` and `clientOrderId` and leave `open` unset so terminal orders are included. Action creation and signature submission stay on the configured base URL.
