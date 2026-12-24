# @kairos.trade/sdk

Official TypeScript SDK for Kairos prediction markets, perpetuals, market data, and `/v3` non-custodial partner trading. Zero runtime dependencies. Requires Node.js 20+.

## Install

```bash
pnpm add @kairos.trade/sdk
```

See the [changelog](CHANGELOG.md) for what each version added.

## Choose Your Integration

| Integration | Client | Auth | Guide |
| --- | --- | --- | --- |
| Non-custodial partner trading (`/v3`) | `sdk.wallet` | `partnerId` + EIP-1193 signer (SIWE for reads) | [Partner v3 Guide](docs/v3-partner-guide.md) |
| Market data, orderbooks, candles, events | `sdk.markets`, `sdk.markets.events` | Public (API key for catalog sync) | [Data APIs Guide](docs/data-apis.md) |
| Discovery, sports combos, trader stats | `sdk.data`, `sdk.traders` | Public | [Data APIs Guide](docs/data-apis.md) |
| Real-time orderbook & trade WebSocket | `sdk.stream()` | Public (or API key with custom WS factory) | [Data APIs Guide](docs/data-apis.md#streaming) |
| Perpetuals (Hyperliquid, Polymarket Perps, Kalshi Margin) | `sdk.perps` | Public market data; API key for execution | [Perps Guide](docs/perps.md) |
| Direct execution & routing (`/orders`, `/combo`) | `sdk.execution` | API key | [Data APIs Guide](docs/data-apis.md#api-key-execution-sdkexecution) |
| Collateral moves between your account's venues | `sdk.execution.collateral` | API key | [Data APIs Guide](docs/data-apis.md#api-key-execution-sdkexecution) |

## Auth Models

1. **API Key (`clientId`, `apiKey`, `apiSecret`)**: Server-to-server authentication for `sdk.execution`, `sdk.perps`, and `sdk.markets.catalogSnapshot` / `catalogChanges`.
2. **Partner Delegation (`partnerId`)**: Used by `sdk.wallet` on `/v3` routes. Kairos builds the EIP-712 / personal_sign payloads; your user's EIP-1193 wallet signs them.
3. **SIWE Session (`wallet.login`)**: One `personal_sign` signature returns a short-lived token used automatically on authenticated wallet reads (`orders`, `positions`, `combos`, `perpOrders`, `perpPortfolio`, `fees.summary`).
4. **Wallet grant (`wallet.grants`)**: The user signs once, and your server's API key can keep reading that wallet within the scopes they approved. A grant never trades or moves funds. See [Partner v3 Guide](docs/v3-partner-guide.md#keep-reading-a-wallet-between-visits).

## Quickstart: `/v3` Partner Trading

```ts
import { createKairos } from "@kairos.trade/sdk";

const sdk = createKairos({
  wallet: {
    partnerId: "your-partner-id",
    provider: window.ethereum, // any EIP-1193 provider
  },
});

const [wallet] = (await window.ethereum.request({ method: "eth_requestAccounts" })) as string[];

// 1. Check onboarding status
const status = await sdk.wallet.status(wallet);

// 2. Sign in (SIWE) for authenticated reads
await sdk.wallet.login(wallet);

// 3. Pick a Polymarket market (use condition_id for Polymarket orders)
const { markets } = await sdk.markets.list("polymarket", { limit: 1 });
const market = markets[0];

// 4. Place a resting post-only GTC limit order (price is 0–1)
const placed = await sdk.wallet.order(wallet, {
  market: market.condition_id!,
  outcome: "Yes",
  side: "buy",
  price: "0.01",
  size: "5",
  timeInForce: "GTC",
  postOnly: true,
});

// 5. Read open orders and cancel
const open = await sdk.wallet.orders(wallet, { open: true });
await sdk.wallet.cancel(wallet, [placed.orderId]);
```

## Data APIs & Streaming

```ts
import { createKairos } from "@kairos.trade/sdk";

const sdk = createKairos();

// Paginated market list and point-in-time orderbook
const { markets } = await sdk.markets.list("polymarket", { limit: 10 });
const book = await sdk.markets.orderbook("polymarket", markets[0].market_id, { depth: 5 });

// Discovery feed and trader positions
const discover = await sdk.data.discover({ limit: 10 });
const positions = await sdk.traders.positions("0x0000000000000000000000000000000000000001");

// Real-time WebSocket stream
const stream = sdk.stream({
  onOpen: () => stream.subscribe({ provider: "polymarket", contractId: markets[0].condition_id! }),
  onFrame: (frame) => console.log(frame),
});
```

## Perpetuals & Regional Cell Routing

`sdk.perps` covers Hyperliquid Perps (`hyperliquid_perps`), Polymarket Perps (`polymarket_perps`), and Kalshi Margin (`kalshi_margin`). It uses the production hosts by default since 0.8.0, so orders are live and use real funds.

When a central execution host does not serve a venue directly, it returns `503 PERP_UNAVAILABLE` with `cell_url=<base URL>` in `error_details.details`. `PerpsClient` automatically extracts `cell_url` and routes the request to that regional cell only when its exact HTTPS origin matches the environment's allowlist (`PERPS_CELL_ORIGINS`, or explicit `trustedCellOrigins` for custom hosts). See [docs/perps.md](docs/perps.md) for details.

The Polymarket combo calls on `ExecutionClient` (`comboQuote`, `comboBuy`, `comboPositions`, `comboCashOutQuote`, `comboCashOut`, `comboRedeem`) do the same for `503 CELL_UNAVAILABLE`: a host that does not serve Polymarket names its cell, and the call is sent there once, under the same exact-origin allowlist (`trustedCellOrigins` on the execution options for custom hosts). A `CELL_UNAVAILABLE` answer means nothing ran on the first host.

## Errors, Retries & `outcomeUnknown`

All HTTP errors throw `KairosError` (`status`, `code`, `body`, `outcomeUnknown`). Failed `/v3` actions throw `ActionFailedError`, and unpaid protocol fees throw `FeeSettlementRequiredError`.

When `err.outcomeUnknown === true` (e.g., 5xx or network timeout on a write), **never blindly retry** — inspect the order via `wallet.orders()` or `perps.order(venue, clientOrderId)` first. See [docs/errors.md](docs/errors.md).

## Pagination

- Cursor-based endpoints return `next_cursor` (or `nextCursor` on perps market-data history).
- Async iterators (`markets.all()`, `markets.events.all()`, `traders.closedPositions()`, `perps.allFills()`, `perps.allOrders()`, `perps.markets.allTrades()`) follow cursors automatically and guard against repeated cursors.

## Price Scales (`0–100` vs `0–1`)

- **REST Orderbooks** (`/v1/markets/{provider}/{market_id}/orderbook`): prices are **`0–1`** decimal strings (e.g. `"0.025"`).
- **Market Data Lists, Candles & Trades** (`/v1/markets`, `/v1/candles`, `/v1/trades`): prices are in **cents / percentage points (`0–100`)** unless otherwise noted by the venue.
- **Wallet `/v3` Orders** (`sdk.wallet.order`): prices are decimal probabilities in **`0–1`** (pass strings like `"0.01"` or `"0.55"` to avoid floating-point rounding).

## Documentation

- [Partner v3 Guide](docs/v3-partner-guide.md)
- [Data APIs & Streaming](docs/data-apis.md)
- [Perpetuals & Regional Routing](docs/perps.md)
- [Errors & Retries](docs/errors.md)
- [Live Conformance Testing](docs/live-testing.md)
