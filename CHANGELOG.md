# Changelog

## Unreleased

### Added

- `sponsorTransaction` on the wallet client: you, or your wallet provider, pay the wallet's gas. Every transaction a step asks for goes through it as `{ chainId, from, to, data, value }`. That covers Predict.fun and Polymarket approvals, BNB funding and Predict.fun fee payments. Signatures still come from the wallet. Requests carry `X-Kairos-Gas: sponsored`, so Kairos never asks the wallet to hold gas. Exports `SponsoredTransaction` and `SponsorTransaction`.

### Fixed

- Sponsored gas with Privy: the README example passed `value` as a hex string, which Privy's `sendTransaction` reads as text (`"0x0"` became `0x307830` wei), so every sponsored call reverted. The example now passes a bigint. In an approvals batch, a call the sponsor refuses for arriving too fast (HTTP `429`, `too_many_requests`) is asked again after a wait instead of failing the step, so Predict.fun's 12 approvals get through Privy's rate limit. A single transaction is never repeated.
- Embedded wallets such as Privy's: a wallet that refuses to switch to a chain its app has not configured (EIP-1193 `4901`) still answers signature-only steps, since each signature names its own chain. The SDK then switches the wallet back to the chain it was on. Transactions still need the switch, and a user who declines the switch is never asked to sign.
- `wallet_sendCalls` falls back to `fallbackRequests` on any error except the user declining (`4001`, WalletConnect's `5000`, EIP-5792's `5750`, or a "user rejected" message). Privy's embedded wallet passes the method to the chain's RPC node, so the error code depends on the node. An abort stops the fallback before its next transaction. A failed `eth_sendTransaction` request still falls back only when the wallet lacks the method.

## 0.7.0

### Added

- `kairos.markets.orderbook(provider, marketId, opts?)`, `kairos.markets.catalogSnapshot(provider, opts?)`, and `kairos.markets.catalogChanges(provider, cursor, opts?)` for point-in-time orderbooks and incremental catalog sync.
- `kairos.wallet.perpOrders`, `kairos.wallet.perpPortfolio`, `kairos.wallet.perpTransfer`, `kairos.wallet.withdrawal`, and `kairos.wallet.bridgeQuote` (fully typed from generated OpenAPI schemas) for v3 partner wallet perps, withdrawals, and bridge quotes.
- Automatic regional cell routing in `PerpsClient` (plus exported `PERPS_CELL_ORIGINS`, `resolveTrustedCellOrigins`, and `extractPerpCellUrl(error)`) when the central execution host returns `503 PERP_UNAVAILABLE` with `cell_url=<base URL>` matching the environment's exact HTTPS cell allowlist (or explicit `trustedCellOrigins` for custom hosts).
- Live conformance test bench (`test/live/bench.test.ts` + `test/live/coverage-manifest.ts`, `pnpm test:live`) with explicit per-operation classification, unit-test existence verification, runtime coverage enforcement in `after()`, and staging write tests gated behind `KAIROS_LIVE_WRITES=1`.
- Scrubbed staging response fixtures (`test/fixtures/staging/*.json`) and contract tests (`test/contracts.test.ts`).
- Restructured `README.md` and focused guides under `docs/` (`v3-partner-guide.md`, `data-apis.md`, `perps.md`, `errors.md`, `live-testing.md`).

### Breaking

Regenerating the OpenAPI types removed four deprecated/decommissioned paths from `DataPaths` and `ExecutionPaths`:

- `DataPaths`:
  - `/sports/matching-markets` — removed; use `/v1/matched-markets` on `MarketDataPaths` (`sdk.markets`).
  - `/sports/trending-matched` — removed; use `/v1/matched-markets` on `MarketDataPaths` (`sdk.markets`).
- `ExecutionPaths`:
  - `/exchanges/opinion/enable-trading` — removed (Opinion venue decommissioned; no replacement).
  - `/exchanges/polymarket/enable-imported-trading` — removed; use `/v3/actions` `setup` (`sdk.wallet.setup`) or standard Polymarket enablement.

### Changed

- Regenerated OpenAPI TypeScript definitions (`src/openapi/{data,execution,market-data,perps-execution,perps-market-data}.ts`) from the current Kairos API specifications.

## 0.6.0

### Added

- `kairos.perps` (`PerpsClient`): Hyperliquid perps, Polymarket Perps and Kalshi Margin over the Order Execution API with an API key. Reads: `account` (margin and balance), `positions`, `orders`, `order` (by client order id), `fills`, `fillHistory`, `orderHistory`, `fundingPayments`, `instrumentRules`, `leverage` and `kalshiAccounts`; `allFills`, `allOrders` and `allFundingPayments` follow the cursor. Writes: `placeOrder`, `cancelOrder`, `cancelAll` and `reconcile`. Hosts default to staging (`PERPS_HOSTS`); pass `environment: 'production'` or individual URLs.
- `kairos.perps.markets` (`PerpsMarketsClient`), public: `venues`, `instruments`, `snapshot`, `currentFunding`, and stored `funding`, `trades`, `candles`, `state` and `liquidations` with `all*` iterators that pin the range across pages.
- `newClientOrderId()`, `exactDecimal()`, `isPerpError()`, `PerpHistoryIncompleteError`, and the `Perp*` types. They are generated from the perps paths of Kairos' OpenAPI specs by `scripts/generate-perps-openapi.mjs`. Where a handler differs from the spec, the type follows the handler: order flags and `account` are optional, positions carry `leverage`, `margin_mode` and `isolated_margin`, and `/perps/instruments` and `/perps/leverage` are typed by hand.
- `pnpm test:live:perps`: an opt-in live suite (`KAIROS_SDK_LIVE=1`), read-only unless `KAIROS_SDK_LIVE_ORDERS=1` is also set.
- `kairos.wallet.comboQuote`, `kairos.wallet.combo` and `kairos.wallet.combos`: quote, buy and cash out Polymarket combos (parlays) with the wallet's own signature, and list the trading wallet's combos. A quote that lapses before the signature is refreshed under the same limits and signed again. Redeem a won combo with `kairos.wallet.onchain.redeem(wallet, combo.market, sharesRaw, { outcome: 0 })`. Adds `ComboInput`, `ComboResult`, `WalletCombo`, the `combo` and `comboQuote` actions, and the error codes `NO_QUOTES`, `SIZE_TOO_LARGE` and `PRICE_LIMIT`.

### Changed

- `KairosError.code` also reads the Market Data API's nested `error.code` (for example `rate_limited`).
- `KairosError.outcomeUnknown` is also true for `PERP_OUTCOME_UNKNOWN`.

## 0.5.0

### Added

- `apiKey: { clientId, apiKey, apiSecret }` as an alternative to `partnerId` (server-side only). Pass exactly one.
- `kairos.wallet.routedOrder` (preview, staging only): one buy split across every venue the market is linked on, with `RoutedOrderInput`, `RoutedOrderResult`, `RoutePlan` and `Step.route`/`Step.leg` types. `Action` takes `routedOrder`, and `Step.type` is `StepType` (a routed order's steps are `routed_order`).
- `kairos.wallet.fees` (preview, staging only): `summary`, `createSettlement`, `getSettlement`, `answerSettlement`, `settle`, `settleAll`, `wait`.
- `kairos.wallet.tradePlans` (preview, staging only): `prepare`, `get`, `answer`, `execute`, `report`, `wait`, and `run`, which checks the prepared plan against your request before anything is signed.
- `kairos.wallet.onchain` (preview, staging only): `prepare`, `get`, `execute`, `report`, `wait`, and `split`, `merge`, `redeem`.
- `FeeSettlementRequiredError` (code `FEE_SETTLEMENT_REQUIRED`), `SafetyCheckError`, `WaitTimeoutError`.
- `ordersPage` and `positionsPage`: the same reads plus `venueDetail`, which names any venue that could not be read.
- `signal` (an `AbortSignal`) on the client and on each call.
- `KairosError.code`, `ActionFailedError.errorCode` and `ActionFailedError.outcomeUnknown`.
- Arbitrum One and Arbitrum Sepolia in the chains the SDK can add, so Hyperliquid steps work on wallets that don't know Arbitrum.
- Types for every field the API returns: `Step.expiresAtMs`, `holdUntilMs` and `errorCode`; the full order result (`filledSize`, `avgPrice`, `final`, `success` and the rest); status `asOf` and `venueDetail` keys; setup, order and position fields.

### Changed

- Polling waits until `holdUntilMs` for a held order (at least 250 ms), otherwise `pollIntervalMs`.
- The default `timeoutMs` is now 15 minutes, the life of an action.
- When the server answers `409` "this action is busy", the SDK reads the action and sends the same answer again, without asking the wallet a second time.
- `KairosError.outcomeUnknown` is now true only for `500`, `502`, `504` and `408`, or for a body coded `ORDER_OUTCOME_UNKNOWN` or `CANCEL_OUTCOME_UNKNOWN`. A `503` means the request was refused before it reached a venue.
- Error bodies that are plain text keep the text as the message.
- `fees.settle` throws `SafetyCheckError` before the wallet is asked when the settlement's request is anything but one transfer of the owed amount to the treasury.
- Wallet prompts on one provider run one at a time, so a concurrent call cannot switch chain between another call's switch and its signature. An aborted call waiting its turn never prompts.
- Reads while waiting retry network drops, `408`, `429`, `502`, `503` and `504` until the timeout. An action answer or a plan or intent `execute` that gets no clean reply is read back or sent again (both are idempotent) instead of failing.
- An order or cancel still working when `timeoutMs` runs out throws `ActionFailedError` with `outcomeUnknown` true.
- `Step.chainId` and `Step.venue` are always present (nullable).
