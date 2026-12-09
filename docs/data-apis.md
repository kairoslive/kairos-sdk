# Data APIs & Streaming

## Market Data (`sdk.markets`)

Base URL: `https://md.kairos.trade` (staging: `https://staging-md.kairos.trade`).

- **Markets**: `list`, `all`, `get`, `batch`, `resolveIdentifiers`
- **Orderbooks & Marks**: `orderbook(provider, marketId, { depth })`, `marks(provider, items)`
- **Tick grids**: `tickSize`, `tickSizes`
- **Candles**: `candles`, `candlesBatch`, `candlesBinary`
- **Trades**: `trades`, `tradeTape`, `tradeMetrics`
- **Resolutions**: `resolutions`, `resolutionStatus`, `resolutionStatuses`, `resolutionEvents`
- **Incremental Catalog Sync** (requires API key): `catalogSnapshot(provider, { limit })` → `catalogChanges(provider, cursor)`
- **Matched Events** (`sdk.markets.events`): `list`, `all`, `get`, `market`, `lookup`

## Discovery & Trader Stats (`sdk.data`, `sdk.traders`)

Base URL: `https://data.kairos.trade` (staging: `https://staging-data.kairos.trade`).

- `sdk.data.discover`, `discoverTicker`, `discoverPulse`, `discoverExpiring`, `discoverSubcategories`, `discoverSearchIndex`, `sportsComboMarkets`
- `sdk.traders.positions(wallet)` and `sdk.traders.closedPositions(wallet)` (async iterator)
- Any other generated Data API route is accessible via typed `sdk.data.request(method, path, opts)`.

## Streaming

`sdk.stream(options)` connects to `wss://stream.kairos.trade` (staging: `wss://staging-stream.kairos.trade`):

```ts
const stream = sdk.stream({
  onOpen: () => {
    stream.subscribe({ provider: "polymarket", contractId });
  },
  onFrame: (frame) => {
    // Typed orderbook/trade frame
  },
  onError: (err) => console.error(err),
});
```

To authenticate a stream with an API key in Node.js, pass a custom `WebSocket` factory that supports request headers.
