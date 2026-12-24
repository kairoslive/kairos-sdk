// Kairos SDK: one package for market data, trader stats, wallet trading (/v3) and external signing (/v2).
// No runtime dependencies.

import { MarketStream, type MarketStreamOptions } from "./stream.ts";
import { DataClient } from "./data.ts";
import { ExecutionClient, type ExecutionOptions } from "./execution.ts";
import type { RestOptions } from "./rest.ts";
import { MarketDataClient, type MarketDataOptions } from "./markets.ts";
import { TraderClient } from "./traders.ts";
import { WalletClient, type WalletClientOptions } from "./wallets.ts";
import type { FetchLike } from "./http.ts";
import { PerpsClient, type PerpsOptions } from "./perps.ts";

export interface KairosOptions {
  /** Market data base URL. Default `https://md.kairos.trade`. */
  marketDataUrl?: string;
  /** Data API base URL (Discover, search and trader stats). Default `https://data.kairos.trade`. */
  dataUrl?: string;
  /** Credentials for optional enhanced Market Data access. */
  marketDataAuth?: RestOptions["auth"];
  /** Data API credentials and optional override for dataUrl. */
  data?: Omit<RestOptions, "fetch">;
  /** Trading API credentials and base URL. Use API key secrets on a server. */
  execution?: Omit<ExecutionOptions, "fetch">;
  /** Wallet API: your Kairos base URL, partner id (or API key, server-side) and the wallet's EIP-1193 provider. */
  wallet?: Omit<WalletClientOptions, "fetch">;
  /** Perps: API key and hosts. Defaults to production (see `PERPS_HOSTS`). */
  perps?: Omit<PerpsOptions, "fetch">;
  fetch?: FetchLike;
}

export interface Kairos {
  markets: MarketDataClient;
  data: DataClient;
  execution: ExecutionClient;
  stream(options?: MarketStreamOptions): MarketStream;
  /** Public trader stats: positions with realized P&L, open and closed. */
  traders: TraderClient;
  /** Present when `wallet` options were passed. Also `wallet.fees`, `wallet.tradePlans`, `wallet.onchain` and `wallet.grants`. */
  wallet: WalletClient;
  /** Hyperliquid perps, Polymarket Perps and Kalshi Margin. `perps.markets` is public; the rest needs `perps.auth`. */
  perps: PerpsClient;
}

/** Build a client. `markets` and `traders` always work; `wallet` needs `wallet` options. */
export function createKairos(opts: KairosOptions = {}): Kairos {
  const markets = new MarketDataClient({ baseUrl: opts.marketDataUrl, auth: opts.marketDataAuth, fetch: opts.fetch } satisfies MarketDataOptions);
  const dataUrl = opts.data?.baseUrl ?? opts.dataUrl;
  const data = new DataClient({ ...opts.data, baseUrl: dataUrl, fetch: opts.fetch });
  const execution = new ExecutionClient({ ...opts.execution, fetch: opts.fetch });
  const traders = new TraderClient({ baseUrl: dataUrl, fetch: opts.fetch });
  const wallet = opts.wallet ? new WalletClient({ ...opts.wallet, fetch: opts.fetch }) : undefined;
  const perps = new PerpsClient({ ...opts.perps, fetch: opts.fetch });
  return {
    markets,
    data,
    execution,
    stream: (options) => new MarketStream(options),
    traders,
    perps,
    get wallet(): WalletClient {
      if (!wallet) throw new Error("pass `wallet: { baseUrl, partnerId, provider }` (or `apiKey` instead of `partnerId`) to createKairos to use the wallet API");
      return wallet;
    },
  };
}

export { Http, KairosError, FeeSettlementRequiredError, TempoApprovalRequiredError, type FetchLike, type HttpOptions, type Query, type RequestOptions } from "./http.ts";

export { CHAINS, SafetyCheckError, WaitTimeoutError, type CallOptions } from "./common.ts";

export {
  WalletClient,
  ActionFailedError,
  type Action,
  type ActionAnswer,
  type RunActionOptions,
  type ActionErrorCode,
  type ApiKeyCredentials,
  type NextStep,
  type OrdersPage,
  type OrdersQuery,
  type OrderStatus,
  type PositionsPage,
  type VenueReadErrors,
  type VenueStatusDetail,
  type WalletContext,
  type CancelResult,
  type Eip1193Provider,
  type SponsoredTransaction,
  type SponsorTransaction,
  type OrderInput,
  type OrderResult,
  type SetupResult,
  type Side,
  type RoutedLegResult,
  type RoutedOrderInput,
  type ComboInput,
  type ComboResult,
  type WalletCombo,
  type RoutedOrderResult,
  type RoutePlan,
  type RoutePlanLeg,
  type Step,
  type StepStatus,
  type StepType,
  type TimeInForce,
  type WalletClientOptions,
  type KalshiSignRequest,
  type WalletOrder,
  type WalletPosition,
  type WalletPositions,
  type WalletCredentials,
  type WalletStatus,
  type Venue,
  type VenueSetup,
  type VenueStatus,
  type OrderRecovery,
  type OrderRecoveryPage,
  type OrderRecoveryRecord,
  type PerpPriceQuote,
  type RouteQuote,
  type RouteQuoteInput,
  type TradePreview,
  type TradePreviewInput,
  type MarketRef,
  type Eip1193Request,
  marketRef,
} from "./wallets.ts";

export type { ApproveDeposit, BridgeDeposit } from "./bridge-checks.ts";
export { GrantsClient, type ExpectedGrant, type GrantChallenge, type GrantRequest, type GrantScope, type WalletGrant } from "./grants.ts";
export type { MoveEndpoint, MoveOptions, MoveOutcome, MoveProgress, MoveQuote, MoveQuoteInput, MoveResult } from "./moves.ts";
export type { FundingSource, TempoTransaction } from "./tempo.ts";

export {
  FeesClient,
  KAIROS_FEE_TREASURY,
  type FeeAnswer,
  type FeeRail,
  type FeeTarget,
  type FeeSettlement,
  type FeeSettlementStatus,
  type FeeSummary,
  type FeeVenue,
  type FeeWalletRequest,
  type SettleOptions,
  type VenueFees,
} from "./fees.ts";

export {
  TradePlansClient,
  isTradePlanFinal,
  type ApprovedTradePlan,
  type Collateral,
  type CtfDependency,
  type FeeShape,
  type FundingPlan,
  type PartnerFeeTerms,
  type RoutedTradePlanInput,
  type RoutedTradePlanLeg,
  type RoutedTradePlans,
  type RunTradePlanOptions,
  type SignTradePlanOptions,
  type TradeBudget,
  type TradePlan,
  type TradePlanAnswer,
  type TradePlanError,
  type TradePlanErrorCode,
  type TradePlanExecution,
  type TradePlanFundingInput,
  type TradePlanInput,
  type TradePlanOrder,
  type TradePlanReport,
  type TradePlanStatus,
  type TradePlanWaitOptions,
  type TradePlanWalletRequest,
} from "./trade-plans.ts";

export {
  OnchainIntentsClient,
  isOnchainIntentFinal,
  type OnchainCall,
  type OnchainEffect,
  type OnchainExecuteInput,
  type OnchainIntentInput,
  type OnchainIntentStatus,
  type OnchainIntentTerms,
  type OnchainIntentView,
  type OnchainOperation,
  type OnchainRunOptions,
  type OnchainToken,
  type OnchainWaitOptions,
} from "./onchain-intents.ts";

export {
  MarketDataClient,
  MARKET_DATA_URL,
  type CandlesQuery,
  type MarketBatchPage,
  type MarkPair,
  type MarketContract,
  type MarketIdentifier,
  type PerpetualVenue,
  type TickGridProvider,
  type TickGridQuery,
  type TradeMetricsQuery,
  type TradeTapeQuery,
  type Market,
  type MarketDataOptions,
  type MarketOutcome,
  type MarketPage,
  type Provider,
  type Timeframe,
  type TradesQuery,
} from "./markets.ts";

export {
  TraderClient,
  DATA_URL,
  type TraderClientOptions,
  type TraderPerformance,
  type TraderPosition,
  type TraderPositions,
  type TraderPositionsQuery,
} from "./traders.ts";

export * as signing from "./signing/index.ts";

export {
  MARKET_STREAM_PUBLIC_PROTOCOL,
  MARKET_STREAM_URL,
  MarketStream,
  decodeMarketStreamFrame,
  encodeMarketStreamRequest,
  type MarketStreamAuth,
  type MarketStreamContract,
  type MarketStreamFrame,
  type MarketStreamMessage,
  type MarketStreamOptions,
  type MarketStreamRequest,
  type MarketStreamSocket,
  type MarketStreamSocketEvents,
  type MarketStreamSocketFactory,
  type MarketStreamSocketOptions,
  type MarketStreamSubscription,
  type MarketStreamTopic,
} from "./stream.ts";

export {
  PerpsClient,
  PerpsMarketsClient,
  PerpHistoryIncompleteError,
  PERPS_CELL_ORIGINS,
  PERPS_HOSTS,
  exactDecimal,
  extractPerpCellUrl,
  extractCellUrl,
  isPerpError,
  newClientOrderId,
  resolveTrustedCellOrigins,
  type PerpAccount,
  type PerpAccountQuery,
  type PerpCandle,
  type PerpCandleRange,
  type PerpCurrentFunding,
  type PerpErrorBody,
  type PerpExactDecimal,
  type PerpFill,
  type PerpFillPage,
  type PerpFundingPayment,
  type PerpFundingPaymentsPage,
  type PerpFundingPaymentsQuery,
  type PerpFundingRate,
  type PerpHistoryPage,
  type PerpHistoryRange,
  type PerpInstrument,
  type PerpInstrumentMatch,
  type PerpInstrumentRules,
  type PerpLeverage,
  type PerpLiquidation,
  type PerpMarginMode,
  type PerpMarketState,
  type PerpMarketVenue,
  type PerpOrder,
  type PerpOrderInput,
  type PerpOrderKind,
  type PerpOrderPage,
  type PerpOrderStatus,
  type PerpPageQuery,
  type PerpPosition,
  type PerpRouteQuote,
  type PerpRouteQuoteExclusion,
  type PerpRouteQuoteInput,
  type PerpRouteQuoteLeg,
  type PerpRouteQuoteQuery,
  type PerpSide,
  type PerpSnapshot,
  type PerpStateUpdate,
  type PerpTimeInForce,
  type PerpTrade,
  type PerpTrigger,
  type PerpVenue,
  type PerpVenueInfo,
  type PerpsDataPaths,
  type PerpsEnvironment,
  type PerpsExecutionPaths,
  type PerpsMarketDataPaths,
  type PerpsOptions,
} from "./perps.ts";

export {
  DataClient,
  type DiscoverQuery,
  type SportsResourceItem,
  type SportsResourcesQuery,
  type SportsResourcesResponse,
} from "./data.ts";
export {
  ExecutionClient,
  EXECUTION_URL,
  type ExecutionOptions,
  type RouteBuyInput,
  type RouteBuyResult,
  type RouteCancelResult,
  type RouteCloseInput,
  type RouteCloseResult,
  type RouteLinkInput,
  type RouteQuoteLeg,
  type RouteQuoteQuery,
  type RouteQuoteResult,
  type RouteView,
  type SorFeeEstimate,
} from "./execution.ts";
export {
  CollateralClient,
  isCollateralMoveFinal,
  matchesCollateralIdempotencyKey,
  newCollateralIdempotencyKey,
  type CollateralLedgerRef,
  type CollateralMoveInput,
  type CollateralMoveOpenOptions,
  type CollateralMoveOpened,
  type CollateralMoveState,
  type CollateralMoveStatus,
  type CollateralMovesQuery,
  type CollateralQuote,
  type CollateralQuoteInput,
  type CollateralRail,
} from "./collateral.ts";
export { RestClient, type RestAuth, type RestOptions, type DataPaths, type ExecutionPaths, type MarketDataPaths } from "./rest.ts";
export {
  EventsClient, type EventsPage, type EventsQuery, type EventStatus, type MatchedEvent, type MatchedEventRef,
  type MatchedMarket, type MatchedMarketDetail, type MatchedMarketLookup, type MatchedSide, type MatchedVenue,
} from "./events.ts";
export { readWebhook, verifyWebhookSignature, type WebhookEvent, type WebhookType, type WebhookVerifyOptions } from "./webhooks.ts";
