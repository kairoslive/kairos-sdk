# Changelog

## 0.8.0

### Breaking

- `sdk.perps`, `PerpsClient` and `PerpsMarketsClient` use the production hosts by default. They used staging before. Orders placed with the default options are now live and use real funds.
- `fees.settle` pays only Kairos's fee treasury (`KAIROS_FEE_TREASURY`) and throws `SafetyCheckError` for any other payee.
- `wallet.routedOrder` checks every request against the approved plan before the wallet signs, and throws `SafetyCheckError` for anything else. That includes a venue setup step in the middle of a route, which 0.7.0 signed unchecked: run `wallet.setup` first, then order again.
- `FeeSettlementRequiredError.assetKey`, `owedRaw` and `thresholdRaw` can be undefined: some partners are billed one USD total, reported as `unifiedOwedMicroUsd` and `thresholdMicroUsd`.
- `FeeSettlement.venue` can be null, and `refunded` is a new final status.
- The exported `WalletContext` type has a new `loginRequest` member.
- The exported `Venue` union includes `"kalshi"`. Callers using exhaustive `Record<Venue, ...>` maps or switches on `Venue` must handle `"kalshi"`, and `Step.request.params` for `kalshi_sign_request` is an object rather than an array.
- `DataPaths` no longer has four sports fixture paths that are not part of the published API. Use `sdk.data.sportsResources` or the `sports.*` stream topics.

### Added

- Wallet grants: `wallet.grants.{challenge, sign, create, request, list, reduce, revoke}` and `wallet.useGrant`. The user signs once, and your API key can keep reading the wallet within the approved scopes. `provider` is now optional for servers that only read.
- `wallet.tradePreview`: the unsigned orders a routed buy would place, for a grant with `trade:prepare`.
- `wallet.quoteMove` and `wallet.move`: move collateral between a wallet's own venue accounts. Every request is checked against the quote before the wallet signs.
- Tempo USDC.e as a funding source: `wallet.status(wallet, { include: "tempo" })`, `wallet.approveTempo` and `TempoApprovalRequiredError`.
- `wallet.routedOrder` sells as well as buys, and takes `limitPrice`, `postOnly`, `expiresAt`, `GTC` and `GTD`. `wallet.routeQuote` prices the same input without placing anything.
- `wallet.tradePlans.prepareRouted` and `runPrepared`: a routed buy whose plans can each bridge from up to two sources.
- Kalshi on `/v3`: `kalshiSigner` signs orders, cancels and routed legs with your own Kalshi trading key; `wallet.setup` takes `kalshi: { tradingKeyId, publicKeyPem }`; `wallet.cancel` accepts `venue` and `venueOrderIds`; and `wallet.cancelAll` accepts `{ venue: "kalshi" }`. Adds `KalshiSignRequest`, and `Venue` includes `"kalshi"`.
- `onchain.redeem` works on Polymarket V1 markets. It redeems the whole position, and checks that only this market's tokens move.
- `wallet.orderRecovery` and `orderRecoveryPage`: every Polymarket order and fill recorded in a past window.
- `fees.settle` pays a USD fee total on a chosen rail (`{ rail }`), with an optional `maxUsd`.
- `sdk.execution.collateral` (`CollateralClient`): `rails`, `quote`, `open`, `list` and `get` for moves between your account's venues. `open` needs an idempotency key that you keep. Adds `newCollateralIdempotencyKey`, `isCollateralMoveFinal` and `matchesCollateralIdempotencyKey`.
- `sdk.execution.routeCancel`, and exported types for routed quotes, buys, closes and views.
- `sdk.perps.routeQuote` and `sdk.perps.markets.instrumentMatches`.
- `sdk.data.sportsResources`, `SportsResourceUpdate` stream frames, and the `sports.stats`, `sports.lineups`, `sports.injuries`, `sports.identity`, `sports.season_stats`, `sports.resources` and `sports.*` topics.
- Webhook types `position.updated`, `balance.updated`, `transfer.*`, `move.*` and `sor_fee.*`, and the envelope's timestamps and `attempt`.
- `sponsorTransaction` on the wallet client: you, or your wallet provider, pay the wallet's gas. Every transaction a step asks for goes through it as `{ chainId, from, to, data, value }`. That covers Predict.fun and Polymarket approvals, BNB funding and Predict.fun fee payments. Signatures still come from the wallet. Requests carry `X-Kairos-Gas: sponsored`, so Kairos never asks the wallet to hold gas. Exports `SponsoredTransaction` and `SponsorTransaction`.

### Changed

- OpenAPI types are regenerated from the production specs, and the generators read `https://app.kairos.trade/openapi/` by default.
- `RouteBuyInput`, `RouteCloseInput` and perp actions no longer require fields the server defaults.
- `fees.settleAll` also pays a USD fee total.
- `ActionFailedError.outcomeUnknown` is true when an action was still running at the timeout.
- Fees, trade plans and on-chain intents are no longer marked as staging previews.

### Fixed

- `fees.settle` works for wallets that hold their own pUSD.
- Trade plan funding permits are refused unless they are tied to a deposit credited to the wallet.
- Trade plans, moves, fee payments and on-chain intents check more of what the wallet signs: exact typed data, the wallet's own deposit address, venue contracts, deadlines and gas.
- `tradePlans.run` accepts an immediate Polymarket buy whose size the server cut to whole cents.
- `onchain.split` works when the wallet has already approved pUSD, and on neg-risk and V2 markets, where the first split sets an unlimited approval. It is accepted only for the two Polymarket contracts that trading needs it for.
- `KairosError.outcomeUnknown` is true for `MOVE_OUTCOME_UNKNOWN`, `SUBMISSION_OUTCOME_UNKNOWN` and `OUTCOME_UNKNOWN`.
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
