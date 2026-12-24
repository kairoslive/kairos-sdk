# Data APIs, Streaming & API-Key Execution

## Market Data (`sdk.markets`)

Base URL: `https://md.kairos.trade`.

- **Markets**: `list`, `all`, `get`, `batch`, `resolveIdentifiers`
- **Orderbooks & Marks**: `orderbook(provider, marketId, { depth })`, `marks(provider, items)`
- **Tick grids**: `tickSize`, `tickSizes`
- **Candles**: `candles`, `candlesBatch`, `candlesBinary`
- **Trades**: `trades`, `tradeTape`, `tradeMetrics`
- **Resolutions**: `resolutions`, `resolutionStatus`, `resolutionStatuses`, `resolutionEvents`
- **Incremental Catalog Sync** (requires API key): `catalogSnapshot(provider, { limit })` → `catalogChanges(provider, cursor)`
- **Matched Events** (`sdk.markets.events`): `list`, `all`, `get`, `market`, `lookup`

## Discovery & Trader Stats (`sdk.data`, `sdk.traders`)

Base URL: `https://data.kairos.trade`.

- `sdk.data.discover`, `discoverTicker`, `discoverPulse`, `discoverExpiring`, `discoverSubcategories`, `discoverSearchIndex`, `sportsComboMarkets`, `sportsResources(query)`
- `sdk.traders.positions(wallet)` and `sdk.traders.closedPositions(wallet)` (async iterator)
- Any other generated Data API route is accessible via typed `sdk.data.request(method, path, opts)`.

## API-Key Execution (`sdk.execution`)

Base URL: `https://execution.kairos.trade`. Requires `{ apiKey: { clientId, apiKey, apiSecret } }` (keep secrets on a server).

- **Routed orders**: `routeFees`, `routeQuote`, `routeBuy`, `routeClose`, `routes`, `routeCancel(id)`, `routeLink`
  - `routeQuote`, `routeBuy`, and `routeClose` support resting limit orders via `price`, `time_in_force` (`GTC`, `GTD`, `FAK`, `IOC`), `post_only`, `expiration_minutes`, `max_effective_price`, and `quantity` (with `action` on `routeQuote`).
  - Quote responses include `sor_fee_estimate`, `unallocated`, `sweep_quantity`, and per-leg `role` (`taker` / `maker`), `time_in_force`, `post_only`, and `expiration_minutes`. `routes()` includes `can_cancel`, `has_resting_legs`, and per-leg `role` / `time_in_force`. Call `routeCancel(id)` to cancel a route with resting legs.
  - Pass a `client_route_id` (8–64 letters, digits, `_` or `-`) to `routeBuy` and `routeClose`: a retry with the same id returns the stored route (`replayed: true`) instead of trading again.
- **Combos**: `comboQuote`, `comboBuy`, `comboPositions`, `comboCashOutQuote`, `comboCashOut`, `comboRedeem`
- **Collateral moves (`sdk.execution.collateral`)**: `rails()`, `quote(input)`, `open(input, { idempotencyKey })`, `list(query?)`, `get(intentId)`
  - Generate one key per intended move with `newCollateralIdempotencyKey()`, store it, and pass it to `open()` with the quote's own `source`, `destination`, `amount_usdc` and `quote_id`.
  - If `open()` throws with `err.outcomeUnknown === true`, a network error or an abort, the move may still run. Retry with the same key: a used key returns its first move (`created: false`) and never opens a second one. If the quote expired, send a fresh one under the same key; it is refused while the first move is pending.
  - `list()` with `matchesCollateralIdempotencyKey(move, key)` finds a move, but finding none does not prove it was never opened. Take a new key only for another move, or once `isCollateralMoveFinal(state)` is true (`completed`, `refunded`, `failed`).
  - Branch on `err.body.error_details.code` (for example `BRIDGE_RATE_LIMITED`); the top-level `err.code` is spelled differently on these routes.

## Streaming

`sdk.stream(options)` connects to `wss://stream.kairos.trade`:

```ts
const stream = sdk.stream({
  onOpen: () => {
    stream.subscribe({ provider: "polymarket", contractId });
  },
  onFrame: (frame) => {
    // Typed orderbook, trade, candle, resolution, or sports frame
  },
  onError: (err) => console.error(err),
});
```

Sports subscriptions need an API key or a session, not the default public connection. They use `provider: "sports"`, a `contractId` of `"all"`, `"family:<sport family>"`, `"league:<league>"` or `"game:<game id>"`, and topics `"sports"`, `"sports.events"`, `"sports.stats"`, `"sports.lineups"`, `"sports.injuries"`, `"sports.identity"`, `"sports.season_stats"`, `"sports.resources"`, or `"sports.*"`, delivering `SportsGameUpdate` (`0x23`), `SportsSnapshot` (`0x24`, including `resources`), `SportsEventUpdate` (`0x25`), and `SportsResourceUpdate` (`0x26`).

To authenticate a stream with an API key in Node.js, pass a custom `WebSocket` factory that supports request headers.
