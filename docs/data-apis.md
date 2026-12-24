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
- **Combos**: `comboQuote`, `comboBuy`, `comboPositions`, `comboCashOutQuote`, `comboCashOut`, `comboRedeem`
- **Collateral moves (`sdk.execution.collateral`)**: `rails()`, `quote(input)`, `open(input, { idempotencyKey })`, `list(query?)`, `get(intentId)`
  - Generate one key per move with `newCollateralIdempotencyKey()` and pass it to `open()`. If `open()` throws with `err.outcomeUnknown === true` (or a network error), retry only with that exact same `idempotencyKey` (a replay returns `created: false`) or reconcile with `list()` and `matchesCollateralIdempotencyKey(move, key)`. Check terminal states (`completed`, `refunded`, `failed`) with `isCollateralMoveFinal(state)`.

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

Sports subscriptions use `provider: "sports"` with topics `"sports"`, `"sports.events"`, `"sports.stats"`, `"sports.lineups"`, `"sports.injuries"`, `"sports.identity"`, `"sports.season_stats"`, `"sports.resources"`, or `"sports.*"`, delivering `SportsGameUpdate` (`0x23`), `SportsSnapshot` (`0x24`, including `resources`), `SportsEventUpdate` (`0x25`), and `SportsResourceUpdate` (`0x26`).

To authenticate a stream with an API key in Node.js, pass a custom `WebSocket` factory that supports request headers.
