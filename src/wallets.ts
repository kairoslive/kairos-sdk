// Wallet API (/v3): Kairos sends what to sign, the wallet signs it, the SDK sends it back.
// Actions need only the wallet's signature; reading orders and positions needs a one-signature `login`.
// One setup, order, cancel and read cover every venue; the venue comes from the market.

import { Http, KairosError, type FetchLike, type Query, type RequestOptions } from "./http.ts";
import { SafetyCheckError, isTransient, isUserRejection, lowerAddress, marketRef, onChain, retryTransient, sameHex, sendSponsored, signWith, signsOnly, sleep, typedDoc, uintValue, units, type CallOptions, type Eip1193Provider, type Eip1193Request, type MarketRef, type SponsorTransaction } from "./common.ts";
import { depositWalletsOf } from "./bridge-checks.ts";
import { FeesClient } from "./fees.ts";
import {
  isHyperliquidOrder,
  POLYMARKET_DEPOSIT_ORDER_TYPES,
  POLYMARKET_DIRECT_ORDER_TYPES,
  PREDICTFUN_EXCHANGES,
  PREDICTFUN_ORDER_TYPES,
  TradePlansClient,
  fundingWire,
  isKnownPolymarketExchange,
  mulDecimal,
  type TradePlanFundingInput,
} from "./trade-plans.ts";
import { OnchainIntentsClient } from "./onchain-intents.ts";
import { UNKNOWN_CODES } from "./http.ts";
import { GrantsClient, canonicalGrantId, type GrantScope, type WalletGrant } from "./grants.ts";
import { moveChecker, type MoveOptions, type MoveOutcome, type MoveProgress, type MoveQuote, type MoveQuoteInput } from "./moves.ts";
import { sendTempoApprovals, type FundingSource, type TempoTransaction } from "./tempo.ts";
import { CONTRACT_DOMAIN, sameTypes, type TypeTable } from "./typed-data.ts";
import { resolveTrustedCellOrigins } from "./perps.ts";
import type { components as ExecutionComponents, operations as ExecutionOperations } from "./openapi/execution.ts";

export { marketRef, type Eip1193Provider, type Eip1193Request, type MarketRef, type SponsoredTransaction, type SponsorTransaction } from "./common.ts";

export type Side = "buy" | "sell";
export type TimeInForce = "GTC" | "GTD" | "FOK" | "FAK" | "IOC";

export type Venue = "polymarket" | "predictfun" | "hyperliquid" | "kalshi";

type Schemas = ExecutionComponents["schemas"];
type JsonReply<Op extends keyof ExecutionOperations> = ExecutionOperations[Op] extends { responses: { 200: { content: { "application/json": infer R } } } } ? R : never;
/** The type generator marks a field with a server default as required, yet a caller may leave it out. */
type Defaulted<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

export interface OrderInput {
  /** The market: an object from `markets.list`, or `venue:market_id` such as `predictfun:1027194` or `hyperliquid:11422`. */
  market: MarketRef;
  /** Outcome name, e.g. `"Yes"`. */
  outcome: string;
  side: Side;
  /** 0–1. Strings keep decimals exact. */
  price: string | number;
  size: string | number;
  timeInForce?: TimeInForce;
  postOnly?: boolean;
  /** Your id for the order. Reusing it with the same terms returns the existing order instead of placing a second one. On Hyperliquid it must be `0x` + 32 lowercase hex. */
  clientOrderId?: string;
  /** Unix seconds; GTD only. Predict.fun orders never outlive the wallet's venue session (about a day). */
  expiresAt?: number;
}

/** A buy split across every venue the market is linked on, cheapest first, or a sell across every venue that holds the outcome, best net price first. */
export interface RoutedOrderInput {
  /** Any linked venue's market: an object from `markets.list`, or `venue:market_id`. */
  market: MarketRef;
  /** `"Yes"` or `"No"`, or any linked venue's own name for that side. */
  outcome: string;
  /** Default `buy`. */
  side?: Side;
  /** Shares in total, across all venues: to receive on a buy, to sell on a sell. */
  size: string | number;
  /** Venue fees included (0–1): the most a bought share may cost, or the least a sold share may net. */
  maxPrice?: string | number;
  /** The worst price any order may carry, before fees (0–1). Required for GTC and GTD. */
  limitPrice?: string | number;
  /** Plan only book levels within this many cents (fees included) of the best price. 1–99. */
  slippageCents?: number;
  /** Default `FAK`. With GTC or GTD, what does not fill at once rests as one more order, signed separately. */
  timeInForce?: "FAK" | "IOC" | "GTC" | "GTD";
  /** GTC or GTD only: one resting order that never crosses the book. */
  postOnly?: boolean;
  /** Unix seconds; required for GTD and only for GTD. */
  expiresAt?: number;
  /** Your id for the whole routed order, up to 100 ASCII characters. Reusing it returns the same action, or `409` once that action has expired. */
  clientOrderId?: string;
}

export interface RouteQuoteInput extends Omit<RoutedOrderInput, "clientOrderId"> {
  /** Buys: other balances the route may bridge from, with your caps, as in `tradePlans.prepareRouted`. */
  funding?: TradePlanFundingInput | readonly TradePlanFundingInput[];
}
export type RouteQuote = Extract<JsonReply<"previewWalletRoute">, { legs: unknown }>;
export type PerpPriceQuote = Extract<JsonReply<"previewWalletRoute">, { product: "perpetual" }>;

/** An unsigned preview is a buy with a price ceiling: `maxPrice`, `limitPrice` or both. */
export type TradePreviewInput = Omit<RouteQuoteInput, "side">;
export type TradePreview = JsonReply<"previewUnsignedTrade">;

/** One recorded order or fill. A fill's `fillId` matches `data.id` of its `trade.executed` webhook. */
export type OrderRecoveryPage = JsonReply<"getWalletOrderRecoverySnapshot">;
export type OrderRecoveryRecord = OrderRecoveryPage["records"][number];
/** Everything recorded in a window, as of one moment. */
export type OrderRecovery = Pick<OrderRecoveryPage, "snapshotId" | "from" | "until" | "records">;

/** A Polymarket combo (parlay): 2–10 outcome position ids, one per market, that all have to win. */
export interface ComboInput {
  /** Polymarket outcome position ids (decimal strings), from a combo-eligible market's `position_ids`. */
  legs: string[];
  /** `"sell"` cashes out the whole position. */
  side: "buy" | "sell";
  /** Buy: the most pUSD the combo may cost, Polymarket's fee included. Sell: the shares held (`sharesBalance`). */
  amount: string | number;
  /** Buys only: highest price per share the signed order may carry (0–1). */
  maxPrice?: string | number;
  /** Cash-outs only: least pUSD that may land after Polymarket's and Kairos's fees. */
  minProceeds?: string | number;
}

/** A combo quote or fill. Decimal strings: pUSD, or shares. */
export interface ComboResult {
  side: "buy" | "sell";
  /** The combo's condition id (31 bytes). */
  conditionId: string;
  /** The combo's YES position id, the token the order trades. */
  positionId: string;
  price: string;
  shares: string;
  stake?: string;
  exchangeFee: string;
  cost?: string;
  kairosFee: string;
  totalCost?: string;
  grossProceeds?: string;
  proceeds?: string;
  netProceeds?: string;
  /** Fills only. */
  rfqId?: string;
  status?: string;
  transactionHash?: string;
}

/** One of the trading wallet's combos, as Polymarket reports it. */
export interface WalletCombo {
  /** `polymarket:0x<64 hex>`: the `market` to redeem it with through `onchain.redeem`. */
  market?: string;
  comboConditionId: string;
  comboPositionId: string;
  sharesBalance: string;
  totalCostUsdc: string;
  status: string;
  /** True once every leg won and shares are left to redeem. */
  redeemable: boolean;
  legsPending: number;
  legs: { legPositionId: string; title: string; outcome: string; [key: string]: unknown }[];
  [key: string]: unknown;
}

export type Action =
  | { type: "login" }
  | { type: "setup"; venues?: Venue[]; kalshi?: { tradingKeyId?: string; publicKeyPem?: string } }
  | ({ type: "order" } & Omit<OrderInput, "price" | "size" | "market"> & { market: string; price: string; size: string })
  | { type: "cancel"; orderIds: string[]; venue?: Venue; venueOrderIds?: string[] }
  | { type: "cancel"; venueOrderIds: string[]; orderIds?: string[]; venue?: Venue }
  | { type: "cancel"; all: true; venue?: Venue }
  | ({ type: "routedOrder" } & Omit<RoutedOrderInput, "market" | "size" | "maxPrice" | "limitPrice"> & { market: string; size: string; maxPrice?: string; limitPrice?: string })
  | { type: "comboQuote"; legs: string[]; side: "buy" | "sell"; amount: string }
  | { type: "combo"; legs: string[]; side: "buy" | "sell"; amount: string; maxPrice?: string; minProceeds?: string }
  | Defaulted<Schemas["WalletPerpOrderAction"], "postOnly" | "reduceOnly">
  | Defaulted<Schemas["WalletPerpCancelAction"], "openingOnly">
  | Schemas["WalletMoveAction"];

/** A step's `type`: the action's type, except a routed order's steps (`routed_order`) and a same-venue move's (what it runs as). */
export type StepType = Exclude<Action["type"], "routedOrder"> | "routed_order" | "perpSetup" | "perpDeposit" | "perpWithdraw" | "withdraw";

export type StepStatus = "needs_signature" | "working" | "done" | "failed";

/** Why an action failed, when the server gives a code. Other codes may appear; treat unknown ones as a plain failure. */
export type ActionErrorCode =
  | Schemas["WalletErrorCode"]
  | "POLYMARKET_V2_TRADING_DISABLED"
  | "ROUTE_UNAVAILABLE"
  /** A perp order broke one of Kairos's own order rules; the code names it. */
  | `PERP_${string}`
  | (string & {});

export interface Step<R = unknown> {
  id: string;
  type: StepType;
  status: StepStatus;
  /** What the wallet runs next: a signature, or (approvals) transactions it sends itself. */
  request: Eip1193Request | null;
  description: string | null;
  /** The chain the wallet must be on for `request` (EIP-155 hex), or null for any chain. */
  chainId: string | null;
  /** The venue this step is for. */
  venue: Venue | null;
  /** For a `wallet_sendCalls` request: the same calls one transaction at a time. */
  fallbackRequests?: Eip1193Request[];
  /** Unix ms: the last moment the server accepts the answer to `request`. */
  expiresAtMs?: number;
  /** Unix ms: an order is waiting on the venue until then; `result` holds its provisional state (on a routed order, the current leg's `OrderResult`). */
  holdUntilMs?: number;
  result: R | null;
  error: string | null;
  /** Set on some failures. */
  errorCode?: ActionErrorCode;
  /** Routed order: the whole plan, on every step until it ends (then in `result`). */
  route?: RoutePlan;
  /** Routed order: which venue order this step signs, 1-based. */
  leg?: { index: number; of: number };
  /** Orders: the fee expected, shown before the wallet signs; null when there is none. */
  estimatedFee?: Schemas["WalletEstimatedFee"] | Schemas["WalletHyperliquidBuilderFee"] | null;
  /** Moves: the route, amounts and progress. */
  move?: MoveProgress;
}

/** One venue order in a routed order's plan. Prices and sizes are decimal strings. */
export interface RoutePlanLeg {
  venue: Venue;
  /** `venue:market_id`. */
  market: string;
  /** That venue's name for the side. */
  outcome: string;
  /** `maker`: the resting order for what did not fill at once. */
  role?: "taker" | "maker";
  /** The worst book price planned on this venue, or the limit price of a resting order; the order is placed at it. */
  price: string;
  size: string;
  /** Shares received after a venue that takes its fee in shares (Predict.fun). */
  delivered?: string;
  estCost?: string;
  estFee?: string;
  /** Sells: proceeds before and after the venue's fee. */
  estGrossProceeds?: string;
  estNetProceeds?: string;
  /** `price` with venue fees included. */
  effectiveLimit?: string;
  timeInForce: TimeInForce | (string & {});
  postOnly?: boolean;
  /** Unix seconds. On Predict.fun (`session_bounded`) the order ends with the venue session if that is sooner. */
  expiresAt?: number | null;
  expiryPolicy?: "session_bounded";
  /** Whether this order's trading fee is billed on its own or with the whole route. */
  feeBillingScope?: "per_leg" | "route_parent";
  /** Funded routes: collateral this order holds at the venue. */
  destinationHold?: string;
  /** This leg's own id, derived from yours. */
  clientOrderId: string | null;
}

/** A routed order's plan, fixed when the action starts. */
export interface RoutePlan {
  linkId: string;
  linkTitle: string;
  side?: Side;
  requested: string;
  planned: string;
  unfilled: string;
  /** With a `limitPrice`: the limit, shares filled at once, shares no order covers, and how many orders to sign. */
  limitPrice?: string;
  sweepQuantity?: string;
  unallocated?: string;
  signatureCount?: number;
  /** After execution: shares confirmed not placed; null while an order's outcome is uncertain. */
  unplaced?: string | null;
  /** Planned cost per share received, or net proceeds per share sold, venue fees included. */
  blendedEffective: string | null;
  /** Why planning ended. */
  stop: "filled" | "exhausted" | "effective_cap" | "below_minimum" | (string & {});
  legs: RoutePlanLeg[];
  /** Why any venue was left out. */
  notes: string[];
}

/** One venue's outcome in a routed order. */
export interface RoutedLegResult extends Omit<RoutePlanLeg, "delivered" | "estCost" | "estFee" | "effectiveLimit"> {
  /** `placed`: the venue took the order. `unknown`: it may be live, check orders first. `skipped`: never sent. */
  status: "placed" | "failed" | "unknown" | "skipped";
  orderId?: string | null;
  orderStatus?: OrderResult["status"] | null;
  venueOrderId?: string | null;
  /** The venue order's result, when placed. */
  order?: OrderResult;
  error?: string;
  errorCode?: ActionErrorCode;
  stepId?: string;
}

/** What a routed order returns: the plan, plus each leg's outcome in `legs`. */
export interface RoutedOrderResult extends Omit<RoutePlan, "legs"> {
  routed: true;
  placed: number;
  unknown: number;
  /** Legs not placed and not unknown, skipped ones included. */
  failed: number;
  legs: RoutedLegResult[];
}

export type NextStep = "setup" | "wait" | "fund" | "blocked" | null;

/** One venue's readiness after setup. */
export interface VenueSetup {
  ready: boolean;
  /** Where to send this venue's collateral. */
  tradingWallet?: string;
  next?: NextStep;
  /** Polymarket: the approvals transaction, when setup sent one. */
  transactionHash?: string | null;
  /** Predict.fun: when the venue session ends (RFC 3339). */
  sessionExpiresAt?: string;
  /** Set when this venue's setup failed; the other venues still ran. */
  error?: string;
  /** On `next: "fund"` or `"blocked"`: `reason`, and venue specifics such as `approvals` and `gasWei`. */
  venueDetail?: { reason?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface SetupResult {
  /** True when every venue is ready. */
  ready: boolean;
  /** The wallet's Polymarket deposit wallet: fund this address with pUSD. */
  tradingWallet?: string;
  /** The Polymarket approvals transaction, when setup sent one. */
  transactionHash?: string | null;
  venues?: Partial<Record<Venue, VenueSetup>>;
}

/** Order statuses on Kairos order rows. */
export type OrderStatus =
  | "pending"
  | "queued"
  | "locked"
  | "executing"
  | "live"
  | "partial"
  | "filled"
  | "cancelled"
  | "expired"
  | "failed"
  | "orphaned"
  | (string & {});

export interface OrderResult {
  orderId: string;
  /** An order status, or the venue's first answer such as `matched`, `delayed` or `unmatched`. */
  status: OrderStatus | "matched" | "delayed" | "unmatched";
  venueOrderId: string | null;
  /** The venue's first answer. */
  venueStatus?: string | null;
  /** Shares filled; null when unknown. */
  filledSize?: string | null;
  /** Collateral filled, before venue fees; null when unknown. */
  filledNotional?: string | null;
  avgPrice?: string | null;
  /** True once matching has finished. */
  final?: boolean;
  /** False when the order did nothing, failed, or is not confirmed yet. */
  success?: boolean;
  /** Why `success` is false, e.g. "No fill: the venue matched none of this order". */
  message?: string | null;
  venue?: Venue;
  /** `venue:market_id`. */
  market?: string;
}

export interface CancelResult {
  cancelled: string[];
  /** Orders that were already filled or cancelled (cancel by id only). */
  alreadyClosed?: string[];
  /** Per-order failures for a cancel by id; a count for cancel-all. */
  failed: { orderId: string; reason: string; code?: string }[] | number;
  venueDetail?: Record<string, unknown>;
}

/** Venue specifics on a status read. Keys depend on the venue. */
export interface VenueStatusDetail {
  /** The chain this venue signs on (EIP-155 hex). */
  chainId?: string;
  /** Predict.fun: BNB for gas, whole units. */
  gasBalance?: string | null;
  /** Predict.fun: approvals still to send. */
  missingApprovals?: number;
  /** Predict.fun: when the venue session ends (RFC 3339). */
  sessionExpiresAt?: string | null;
  /** Hyperliquid: `"Mainnet"` or `"Testnet"`. */
  network?: string;
  /** Hyperliquid: perps USDC the next order can move to spot. */
  transferFromPerps?: { available: string; note?: string };
  /** Hyperliquid: e.g. `HYPERLIQUID_AGENT_MISSING` when setup must run again. */
  code?: string;
  reason?: string;
  /** Hyperliquid: the account cannot be used here (`next: "blocked"`). */
  blocked?: boolean;
  accountMode?: string;
  [key: string]: unknown;
}

/** One venue's readiness and balance. */
export interface VenueStatus {
  ready: boolean;
  next: NextStep;
  tradingWallet?: string;
  /** Collateral balance in whole units (`currency`); null when it could not be read. */
  balance: string | null;
  /** True when the balance read failed. Retry status for this venue before asking the user to fund it. */
  balanceUnavailable?: true;
  currency?: string;
  /** False when this venue could not be read right now (`error` says why); it is left out of `ready` and `next`. */
  available?: boolean;
  error?: string;
  /** When this venue was read (RFC 3339). */
  asOf?: string;
  venueDetail?: VenueStatusDetail;
}

export interface WalletStatus {
  wallet: string;
  /** The wallet's Polymarket deposit wallet: fund this address with pUSD. */
  tradingWallet?: string;
  /** True when every available venue is ready. */
  ready: boolean;
  /** Polymarket pUSD balance of the trading wallet, when known. */
  balance?: string | null;
  /** True when at least one requested venue could not report a balance. */
  balanceUnavailable?: true;
  /** What the wallet needs next: `"setup"`, `"wait"` (approvals it sent are confirming; nothing to sign), `"fund"`, `"blocked"` (the venue account cannot be used here; see `venueDetail.reason`), or `null` when no next step is available. Check `balanceUnavailable` before prompting for funds. */
  next: NextStep;
  /** Venues this deployment offers; others are left out. */
  venues?: Partial<Record<ExecutionComponents["schemas"]["WalletVenue"], VenueStatus>>;
  /** With `include: "tempo"`: cash outside the venues that can fund a routed buy. When not `approved`, pass its `approvals` to `approveTempo`. */
  fundingSources?: FundingSource[];
}

/** An order, the same shape on every venue: prices 0–1 and sizes in shares, as decimal strings. */
export interface WalletOrder {
  orderId: string;
  venue: Venue;
  /** `venue:market_id`. */
  market: string;
  marketId: string;
  outcome: string | null;
  tokenId?: string | null;
  side: Side | (string & {});
  /** `limit` or `market`. */
  type?: string;
  price: string | null;
  size: string;
  filledSize: string;
  avgFillPrice?: string | null;
  timeInForce?: TimeInForce | (string & {});
  postOnly?: boolean;
  expiresAt?: string | null;
  status: OrderStatus;
  venueOrderId?: string | null;
  clientOrderId?: string | null;
  createdAt: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface WalletPosition {
  venue: Venue;
  market: string;
  marketId: string;
  outcome: string | null;
  tokenId: string;
  /** Shares held. */
  size: string;
  /** Shares not locked by open sell orders. */
  availableToSell?: string;
  avgPrice: string | null;
  realizedPnl?: string | null;
  /** The address that holds the shares. */
  holdingWallet?: string;
  lastTradeAt?: string | null;
  [key: string]: unknown;
}

/** `GET /v3/wallets/{address}/positions`: open positions plus resolved and closed ones. */
export interface WalletPositions {
  positions: WalletPosition[];
  /** Positions whose market resolved; `redeemable` is true for winners. */
  resolved: (WalletPosition & { redeemable: boolean })[];
  /** Positions closed to zero. */
  closed: { venue: Venue; tokenId: string }[];
  /** Server time of this snapshot. */
  asOf: string;
  [key: string]: unknown;
}

/** Venues whose read failed, with why. The other venues' rows are still returned. */
export type VenueReadErrors = Partial<Record<Venue, { error: string }>>;

export interface OrdersPage {
  orders: WalletOrder[];
  /** Present when some venue could not be read. */
  venueDetail?: VenueReadErrors;
}

export interface PositionsPage {
  positions: WalletPositions;
  /** Present when some venue could not be read. */
  venueDetail?: VenueReadErrors;
}

/** What a `login` returns: a read-only token for one wallet's orders and positions. */
export interface WalletCredentials {
  /** Send as `Authorization: SIWE <token>`. */
  token: string;
  /** ISO time after which the token stops working. */
  expiresAt: string;
}

/** Thrown when an action ends in `failed`. Start a new action to retry. */
export class ActionFailedError extends Error {
  readonly step: Step;

  constructor(step: Step) {
    super(step.error ?? `${step.type} failed`);
    this.name = "ActionFailedError";
    this.step = step;
  }

  /** The server's failure code, e.g. `NO_MATCH` or `SIGNATURE_EXPIRED`, when it gave one. */
  get errorCode(): ActionErrorCode | undefined {
    return this.step.errorCode;
  }

  /** True when the order or cancel may still have happened: check `orders(wallet, { open: true })` before retrying. */
  get outcomeUnknown(): boolean {
    return this.step.status === "working" || UNKNOWN_CODES.has(this.step.errorCode ?? "");
  }
}

/** An API key from your Kairos account, with the `trade:execute` scope (and `trade:read` for fee reads). */
export interface ApiKeyCredentials {
  clientId: string;
  apiKey: string;
  apiSecret: string;
}

export interface RunActionOptions extends CallOptions {
  /** Called once with the routed plan before its first signature. False stops execution. */
  approveRoute?: (route: Readonly<RoutePlan>) => boolean | Promise<boolean>;
  /** Called with each step before the wallet is asked for it. Throw to stop. */
  checkStep?: (step: Step) => void | Promise<void>;
}

export type ActionAnswer = { signature: string } | { result: unknown } | { kalshiSignature: { timestampMs: string; signature: string } };

/** One Kalshi call for your trading key to sign. */
export interface KalshiSignRequest {
  /** Sign this text's UTF-8 bytes with Ed25519, or RSA-PSS with SHA-256 and a 32-byte salt. */
  message: string;
  /** The trading key id bound in `setup`. */
  accessKey: string;
  httpMethod: "POST" | "DELETE";
  path: string;
  /** The order or cancel Kairos will send. Kalshi's signature does not cover it: it covers only the time, method and path. */
  body?: unknown;
  query?: unknown;
}

export interface WalletClientOptions {
  /** Your partner id from Kairos, sent as `X-Kairos-Partner-Id`. Pass this or `apiKey`, not both. */
  partnerId?: string;
  /**
   * Your API key, sent as `X-Client-Id`, `X-Api-Key` and `X-Api-Secret` instead of a partner id. Pass this or `partnerId`, not both.
   * Server-side only: never ship the secret to a browser or app.
   */
  apiKey?: ApiKeyCredentials;
  /** The wallet that signs each step. A server that only reads through a grant can leave it out. */
  provider?: Eip1193Provider;
  /**
   * Pay the wallet's gas: send each transaction through your wallet provider's sponsorship (Privy:
   * `sendTransaction({ ...tx, value: BigInt(tx.value) }, { sponsor: true })`) or your own relayer, and resolve to its
   * on-chain hash. An approval the sponsor throttles is asked again after a wait.
   * Kairos then never asks the wallet to hold gas. Omit it and the wallet sends and pays for its own transactions.
   */
  sponsorTransaction?: SponsorTransaction;
  /**
   * Signs Kalshi orders and cancels with your Kalshi trading key, and resolves to the signature in base64. The key stays with
   * you: Kairos and the SDK never see it. Without it, Kalshi orders and routes that use Kalshi are refused before any signature.
   */
  kalshiSigner?: (request: KalshiSignRequest) => string | Promise<string>;
  /** Your Kairos base URL. */
  baseUrl: string;
  /** Exact HTTPS origins allowed for regional perp reads. Defaults to the Kairos allowlist for standard hosts. */
  trustedCellOrigins?: readonly string[];
  /** Called before each signature, e.g. to show `description` in your UI. */
  onStep?: (step: Step) => void;
  /** Delay between polls while something is working. Default 2000 ms. */
  pollIntervalMs?: number;
  /** Give up waiting after this long. Default 15 minutes, the life of an action. */
  timeoutMs?: number;
  /** Aborts every call made by this client. A per-call `signal` takes precedence. */
  signal?: AbortSignal;
  /** Called after each login with the new token, e.g. to keep it and pass it back via `useCredentials`. */
  onLogin?: (wallet: string, credentials: WalletCredentials) => void;
  fetch?: FetchLike;
}

/** What the fee, plan and intent clients borrow from the wallet client. */
export interface WalletContext {
  provider: Eip1193Provider;
  sponsor?: SponsorTransaction;
  pollIntervalMs: number;
  timeoutMs: number;
  signal(opts?: CallOptions): AbortSignal | undefined;
  /** A request that proves the caller: `SIWE` login in partner mode, the API key in key mode. */
  request<T>(wallet: string, method: "GET" | "POST", path: string, opts?: RequestOptions): Promise<T>;
  /** The same, always with the wallet's login: some routes want it from an API key too. */
  loginRequest<T>(wallet: string, method: "GET" | "POST", path: string, opts?: RequestOptions): Promise<T>;
  status(wallet: string, opts?: CallOptions): Promise<WalletStatus>;
}

// Bounds the "action is busy" retries so a stuck lock cannot spin forever.
const MAX_BUSY_RETRIES = 5;
const MIN_HOLD_WAIT_MS = 250;
// Bounds recovery pagination so a repeating or runaway cursor cannot loop forever.
const MAX_RECOVERY_PAGES = 50;
// Bounds signing steps per action so a looping server cannot prompt forever.
const MAX_SIGNATURE_STEPS = 64;
const NO_WALLET: Eip1193Provider = {
  request: async ({ method }) => {
    throw new Error(`this client has no wallet provider to run ${method}`);
  },
};

export class WalletClient {
  /** Trading fees owed by the wallet, and paying them. */
  readonly fees: FeesClient;
  /** A buy or sell signed in one batch, optionally bridging the collateral it needs first. */
  readonly tradePlans: TradePlansClient;
  /** Split, merge and redeem Polymarket positions without gas. */
  readonly onchain: OnchainIntentsClient;
  /** Let a partner's API key keep reading a wallet between visits, and let the wallet review or end that. */
  readonly grants: GrantsClient;

  private readonly http: Http;
  private readonly regionalClients = new Map<string, WalletClient>();
  private readonly cellOptions: WalletClientOptions;
  private readonly baseOrigin: string | undefined;
  private readonly trustedCellOrigins: ReadonlySet<string>;
  private readonly provider: Eip1193Provider;
  private readonly sponsor?: SponsorTransaction;
  private readonly apiKeyMode: boolean;
  private readonly kalshiSigner?: WalletClientOptions["kalshiSigner"];
  private readonly onStep?: (step: Step) => void;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly defaultSignal?: AbortSignal;
  private readonly onLogin?: (wallet: string, credentials: WalletCredentials) => void;
  private readonly credentials = new Map<string, WalletCredentials>();
  private readonly logins = new Map<string, Promise<WalletCredentials>>();
  private readonly heldGrants = new Map<string, Pick<WalletGrant, "id" | "scopes">>();
  private readonly preparedRouteChecks = new WeakMap<object, (step: Step) => void>();
  private readonly expectedKalshi = new WeakMap<object, KalshiExpected>();

  constructor(opts: WalletClientOptions) {
    if (!opts.partnerId === !opts.apiKey) throw new Error("pass either partnerId or apiKey (not both)");
    const key = opts.apiKey;
    if (key && !(key.clientId && key.apiKey && key.apiSecret)) throw new Error("apiKey needs clientId, apiKey and apiSecret");
    const auth: Record<string, string> = key
      ? { "x-client-id": key.clientId, "x-api-key": key.apiKey, "x-api-secret": key.apiSecret }
      : { "x-kairos-partner-id": opts.partnerId! };
    if (opts.sponsorTransaction !== undefined && typeof opts.sponsorTransaction !== "function") throw new Error("sponsorTransaction must be a function");
    const gas: Record<string, string> = opts.sponsorTransaction ? { "x-kairos-gas": "sponsored" } : {};
    this.http = new Http({ baseUrl: opts.baseUrl, headers: { ...auth, ...gas, "x-kairos-wallet-api": "2" }, fetch: opts.fetch });
    this.cellOptions = { ...opts, apiKey: key && { ...key }, onLogin: undefined, trustedCellOrigins: [] };
    this.baseOrigin = URL.canParse(opts.baseUrl) ? new URL(opts.baseUrl).origin : undefined;
    this.trustedCellOrigins = resolveTrustedCellOrigins(opts.baseUrl, opts.trustedCellOrigins);
    this.provider = opts.provider ?? NO_WALLET;
    this.sponsor = opts.sponsorTransaction;
    if (opts.kalshiSigner !== undefined && typeof opts.kalshiSigner !== "function") throw new Error("kalshiSigner must be a function");
    this.kalshiSigner = opts.kalshiSigner;
    this.apiKeyMode = !!key;
    this.onStep = opts.onStep;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000;
    this.timeoutMs = opts.timeoutMs ?? 15 * 60 * 1000;
    this.defaultSignal = opts.signal;
    this.onLogin = opts.onLogin;

    const context: WalletContext = {
      provider: this.provider,
      sponsor: this.sponsor,
      pollIntervalMs: this.pollIntervalMs,
      timeoutMs: this.timeoutMs,
      signal: (o) => this.signalFor(o),
      request: (wallet, method, path, o) => this.callerRequest(wallet, method, path, o, !this.apiKeyMode),
      loginRequest: (wallet, method, path, o) => this.callerRequest(wallet, method, path, o, true),
      status: (wallet, o) => this.status(wallet, o),
    };
    this.fees = new FeesClient(context);
    this.tradePlans = new TradePlansClient(context);
    this.onchain = new OnchainIntentsClient(context);
    const fetchImpl: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
    this.grants = new GrantsClient({
      provider: this.provider,
      partner: key ? this.http : undefined,
      // The owner's calls are refused when they carry a key, a login or a cookie.
      owner: new Http({ baseUrl: opts.baseUrl, fetch: (url, init) => fetchImpl(url, { ...init, credentials: "omit", redirect: "error" }) }),
      environment: this.baseOrigin ? new URL(this.baseOrigin).host : "",
      partnerId: opts.partnerId,
      signal: (o) => this.signalFor(o),
    });
  }

  /**
   * Sign in with Ethereum (one `personal_sign`) and keep the read token for `orders` and `positions`.
   * The wallet must be set up on at least one venue first.
   */
  login(wallet: string, opts: CallOptions = {}): Promise<WalletCredentials> {
    // Concurrent callers share one sign-in so the wallet is prompted once; tokens are stateless and never revoked.
    const id = wallet.toLowerCase();
    let pending = this.logins.get(id);
    if (!pending) {
      pending = this.signIn(wallet, opts).finally(() => this.logins.delete(id));
      this.logins.set(id, pending);
    }
    return pending;
  }

  private async signIn(wallet: string, opts: CallOptions): Promise<WalletCredentials> {
    const credentials = await this.run<WalletCredentials>(wallet, { type: "login" }, opts);
    this.useCredentials(wallet, credentials);
    this.onLogin?.(wallet, credentials);
    return credentials;
  }

  /** Reuse a token from an earlier `login` (e.g. restored from storage). */
  useCredentials(wallet: string, credentials: WalletCredentials): void {
    this.credentials.set(wallet.toLowerCase(), credentials);
  }

  /**
   * Read `wallet` through a grant it gave your API key, instead of its login. It covers `status`, `orders`, `positions`,
   * `perpOrders`, `perpPortfolio`, `bridgeQuote`, `routeQuote` and `tradePreview`, each only when the grant's `scopes`
   * include it; every other call works as before. Pass undefined to stop. API key only.
   */
  useGrant(wallet: string, grant: Pick<WalletGrant, "id" | "scopes"> | undefined): void {
    if (!this.apiKeyMode) throw new Error("a grant works only with the API key it was given to: pass `apiKey` instead of `partnerId`");
    if (grant) this.heldGrants.set(wallet.toLowerCase(), { id: canonicalGrantId(grant.id), scopes: [...grant.scopes] });
    else this.heldGrants.delete(wallet.toLowerCase());
  }

  /**
   * Set the wallet up on every venue (or only `venues`). Safe to call again: what is done is skipped. `kalshi` binds the
   * wallet to a Kalshi trading key by its id; pass the public key too and Kairos checks each signature before Kalshi does.
   */
  setup(wallet: string, opts: { venues?: Venue[]; kalshi?: { tradingKeyId?: string; publicKeyPem?: string } } & CallOptions = {}): Promise<SetupResult> {
    return this.run<SetupResult>(wallet, { type: "setup", ...(opts.venues ? { venues: opts.venues } : {}), ...(opts.kalshi ? { kalshi: opts.kalshi } : {}) }, opts);
  }

  /** Place an order on the market's venue; any setup it still needs runs first, in the same action. */
  order(wallet: string, order: OrderInput, opts: CallOptions = {}): Promise<OrderResult> {
    const { price, size, market, ...rest } = order;
    return this.run<OrderResult>(wallet, { type: "order", market: marketRef(market), ...rest, price: String(price), size: String(size) }, opts);
  }

  /**
   * Buy or sell at the best all-in price across every venue the market is linked on. The wallet signs one order per
   * venue, best first, then at most one resting order. Refused with `SafetyCheckError` before any signature when the plan
   * breaks a price, size or time limit you gave. Done when at least one leg was placed; check each leg's `status` in the
   * result. When none was placed it throws `ActionFailedError`, whose `step.result` still lists every leg.
   * A deployment with routing off answers `403`.
   */
  async routedOrder(wallet: string, order: RoutedOrderInput, opts: RunActionOptions = {}): Promise<RoutedOrderResult> {
    const step = await this.prepareRoutedOrder(wallet, order, opts);
    return this.resumeAction(step, opts);
  }

  /** Start a route without signing, e.g. to display its plan in a separate review screen. The plan is checked as in `routedOrder`. */
  async prepareRoutedOrder(wallet: string, order: RoutedOrderInput, opts: CallOptions = {}): Promise<Step<RoutedOrderResult>> {
    const normalized = lowerAddress(wallet, "wallet");
    const step = await this.startAction<RoutedOrderResult>(wallet, routedAction(order), opts);
    const check = (next: Step) => checkRoute(normalized, order, next);
    if (step.status === "needs_signature") check(step);
    this.preparedRouteChecks.set(step, check);
    this.expectedKalshi.set(step, "order");
    return step;
  }

  /** Price a routed order without placing it, or compare a perpetual's price across venues. Nothing is reserved. */
  routeQuote(wallet: string, order: RouteQuoteInput, opts?: CallOptions): Promise<RouteQuote>;
  routeQuote(wallet: string, perp: { product: "perpetual"; asset: string; side: Side; baseQuantity: string }, opts?: CallOptions): Promise<PerpPriceQuote>;
  routeQuote(
    wallet: string,
    order: RouteQuoteInput | { product: "perpetual"; asset: string; side: Side; baseQuantity: string },
    opts: CallOptions = {},
  ): Promise<RouteQuote | PerpPriceQuote> {
    const body = "product" in order ? order : quoteBody(order);
    return this.callerRequest(wallet, "POST", `/v3/wallets/${encodeURIComponent(wallet)}/route-quote`, { body, signal: opts.signal }, true, "quote:read");
  }

  /**
   * The unsigned orders a routed buy would place now, for a wallet that granted your API key `trade:prepare` (see
   * `useGrant`). Nothing is reserved and nothing can be executed from it: trade through the wallet's own signature.
   */
  async tradePreview(wallet: string, order: TradePreviewInput, opts: CallOptions = {}): Promise<TradePreview> {
    if (!this.grantFor(wallet, "trade:prepare")) throw new Error("tradePreview needs a grant with trade:prepare; pass it to useGrant first");
    if (order.maxPrice === undefined && order.limitPrice === undefined) throw new Error("maxPrice or limitPrice is required");
    const body = quoteBody(order);
    return this.callerRequest(wallet, "POST", `/v3/wallets/${encodeURIComponent(wallet)}/trade-preview`, { body, signal: opts.signal }, false, "trade:prepare");
  }

  /** Price a Polymarket combo with a live maker quote. Nothing is signed. */
  comboQuote(wallet: string, combo: Omit<ComboInput, "maxPrice" | "minProceeds">, opts: CallOptions = {}): Promise<ComboResult> {
    return this.run<ComboResult>(wallet, { type: "comboQuote", legs: combo.legs, side: combo.side, amount: String(combo.amount) }, opts);
  }

  /**
   * Buy or cash out a Polymarket combo with one signature. Quotes last about 5 seconds: a later signature gets a fresh
   * quote under the same limits and a new prompt, up to 3 times, before `SIGNATURE_EXPIRED`.
   */
  combo(wallet: string, combo: ComboInput, opts: CallOptions = {}): Promise<ComboResult> {
    const action: Extract<Action, { type: "combo" }> = { type: "combo", legs: combo.legs, side: combo.side, amount: String(combo.amount) };
    if (combo.maxPrice !== undefined) action.maxPrice = String(combo.maxPrice);
    if (combo.minProceeds !== undefined) action.minProceeds = String(combo.minProceeds);
    return this.run<ComboResult>(wallet, action, opts);
  }

  /** The trading wallet's Polymarket combos. Logs in first if there is no usable token. */
  async combos(wallet: string, opts: CallOptions = {}): Promise<WalletCombo[]> {
    const page = await this.callerRequest<{ tradingWallet: string; combos: WalletCombo[] }>(wallet, "GET", `/v3/wallets/${encodeURIComponent(wallet)}/combos`, { signal: opts.signal }, true);
    return page.combos;
  }

  /**
   * Cancel orders by Kairos `orderId` (up to 100), on any venue. Pass `venue: "kalshi"` or `venueOrderIds` to cancel
   * raw Kalshi venue order ids directly. One signature.
   */
  cancel(
    wallet: string,
    orderIds: string[],
    opts: { venue?: Venue; venueOrderIds?: string[] } & CallOptions = {},
  ): Promise<CancelResult> {
    const venue = opts.venue ? { venue: opts.venue } : {};
    const action: Action = orderIds.length === 0 && opts.venueOrderIds?.length
      ? { type: "cancel", venueOrderIds: opts.venueOrderIds, ...venue }
      : { type: "cancel", orderIds, ...venue, ...(opts.venueOrderIds?.length ? { venueOrderIds: opts.venueOrderIds } : {}) };
    return this.run<CancelResult>(wallet, action, opts);
  }

  /** Cancel every open order across EVM venues, or on a single venue (pass `{ venue: "kalshi" }` for Kalshi). One signature. */
  cancelAll(wallet: string, opts: { venue?: Venue } & CallOptions = {}): Promise<CancelResult> {
    return this.run<CancelResult>(wallet, { type: "cancel", all: true, ...(opts.venue ? { venue: opts.venue } : {}) }, opts);
  }

  /** Whether the wallet can trade, and what it needs next. `include: "tempo"` adds its USDC.e on Tempo as `fundingSources`. */
  status(wallet: string, opts: { venue?: ExecutionComponents["schemas"]["WalletVenue"]; include?: "tempo" } & CallOptions = {}): Promise<WalletStatus> {
    const grant = this.grantFor(wallet, "balance:read");
    return this.http.get<WalletStatus>(`/v3/wallets/${wallet}`, { venue: opts.venue, include: opts.include }, grant && grantHeaders(grant), this.signalFor(opts));
  }

  /**
   * Let Permit2 move the wallet's Tempo USDC.e, once, so that it can fund trades and moves. Takes the `approvals` of a
   * `TempoApprovalRequiredError` or of `status.fundingSources`, refuses anything but those two known calls, and sends each
   * after the one before it is mined. The wallet pays the fee in USDC.e. Returns the transaction hashes.
   */
  approveTempo(wallet: string, approvals: readonly TempoTransaction[], opts: CallOptions = {}): Promise<string[]> {
    const { provider, sponsor, timeoutMs, pollIntervalMs } = this;
    return sendTempoApprovals(wallet, approvals, { provider, sponsor, timeoutMs, pollIntervalMs, signal: this.signalFor(opts) });
  }

  /** The wallet's orders; `open: true` for live orders only. Logs in first if there is no usable token. */
  async orders(wallet: string, opts: OrdersQuery = {}): Promise<WalletOrder[]> {
    return (await this.ordersPage(wallet, opts)).orders;
  }

  /** Like `orders`, plus `venueDetail` naming any venue that could not be read. */
  ordersPage(wallet: string, opts: OrdersQuery = {}): Promise<OrdersPage> {
    const query: Query = { open: opts.open ? "true" : undefined, limit: opts.limit, venue: opts.venue };
    return this.callerRequest<OrdersPage>(wallet, "GET", `/v3/wallets/${wallet}/orders`, { query, signal: opts.signal }, true, "trade:read");
  }

  /**
   * Every Polymarket order and fill recorded in a past window of at most 24 hours, for reconciling after an outage.
   * `until` is exclusive. It reads all pages of one snapshot; when a snapshot expires midway it takes one fresh one. A
   * window with over 1,000 records answers `409`: use a shorter one.
   */
  async orderRecovery(wallet: string, window: { from: Date | string; until: Date | string }, opts: CallOptions = {}): Promise<OrderRecovery> {
    for (let fresh = true; ; fresh = false) {
      try {
        let page = await this.orderRecoveryPage(wallet, window, opts);
        const { snapshotId, from, until, records } = page;
        const seen = new Set<string>();
        while (page.nextCursor) {
          if (seen.has(page.nextCursor) || seen.size >= MAX_RECOVERY_PAGES) {
            throw new KairosError(502, "order recovery pagination did not advance", page);
          }
          seen.add(page.nextCursor);
          page = await this.orderRecoveryPage(wallet, { cursor: page.nextCursor }, opts);
          records.push(...page.records);
        }
        return { snapshotId, from, until, records };
      } catch (e) {
        if (!fresh || !(e instanceof KairosError) || e.status !== 410) throw e;
      }
    }
  }

  /**
   * One page of `orderRecovery`, up to 100 records. Start with a window, then pass `nextCursor` alone until it is null.
   * A snapshot lasts two minutes, and a new one for the wallet replaces it: a cursor then answers `410`.
   */
  orderRecoveryPage(wallet: string, at: { from: Date | string; until: Date | string } | { cursor: string }, opts: CallOptions = {}): Promise<OrderRecoveryPage> {
    const query: Query = "cursor" in at ? { cursor: at.cursor } : { from: isoTime(at.from), until: isoTime(at.until) };
    return this.callerRequest(wallet, "GET", `/v3/wallets/${encodeURIComponent(wallet)}/orders/recovery`, { query, signal: opts.signal }, !this.apiKeyMode);
  }

  /** The wallet's positions on every venue (or one). Logs in first if there is no usable token. */
  async positions(wallet: string, opts: { venue?: Venue } & CallOptions = {}): Promise<WalletPositions> {
    return (await this.positionsPage(wallet, opts)).positions;
  }

  /** Like `positions`, plus `venueDetail` naming any venue that could not be read. */
  positionsPage(wallet: string, opts: { venue?: Venue } & CallOptions = {}): Promise<PositionsPage> {
    return this.callerRequest<PositionsPage>(wallet, "GET", `/v3/wallets/${wallet}/positions`, { query: { venue: opts.venue }, signal: opts.signal }, true, "position:read");
  }

  /** The wallet's perpetual orders. In partner mode, logs in first if there is no usable token. */
  perpOrders(
    wallet: string,
    opts: { venue?: ExecutionComponents["schemas"]["WalletPerpVenue"]; open?: boolean; limit?: number; clientOrderId?: string } & CallOptions = {},
  ): Promise<ExecutionComponents["schemas"]["WalletPerpOrdersResponse"]> {
    const query: Query = {
      venue: opts.venue,
      open: opts.open !== undefined ? String(opts.open) : undefined,
      limit: opts.limit,
      clientOrderId: opts.clientOrderId,
    };
    return this.perpRead<ExecutionComponents["schemas"]["WalletPerpOrdersResponse"]>(
      wallet,
      `/v3/wallets/${encodeURIComponent(wallet)}/perp-orders`,
      { query, signal: opts.signal },
      "trade:read",
    );
  }

  /** The wallet's perpetual portfolio (margin, positions, and balances). In partner mode, logs in first if there is no usable token. */
  perpPortfolio(
    wallet: string,
    opts: { venue?: ExecutionComponents["schemas"]["WalletPerpVenue"] } & CallOptions = {},
  ): Promise<ExecutionComponents["schemas"]["WalletPerpPortfolio"]> {
    return this.perpRead<ExecutionComponents["schemas"]["WalletPerpPortfolio"]>(
      wallet,
      `/v3/wallets/${encodeURIComponent(wallet)}/perp-portfolio`,
      { query: { venue: opts.venue }, signal: opts.signal },
      "position:read",
    );
  }

  /** Status of a perpetual margin transfer, such as a `move` that ran as `perpDeposit` or `perpWithdraw`. In partner mode, logs in first if there is no usable token. */
  perpTransfer(
    wallet: string,
    id: string,
    opts: CallOptions = {},
  ): Promise<ExecutionComponents["schemas"]["WalletPerpTransfer"]> {
    return this.perpRead<ExecutionComponents["schemas"]["WalletPerpTransfer"]>(
      wallet,
      `/v3/wallets/${encodeURIComponent(wallet)}/perp-transfers/${encodeURIComponent(id)}`,
      { signal: opts.signal },
    );
  }

  /** Status of a wallet withdrawal, such as a `move` that ran as `withdraw`. In partner mode, logs in first if there is no usable token. */
  withdrawal(
    wallet: string,
    id: string,
    opts: CallOptions = {},
  ): Promise<ExecutionComponents["schemas"]["WalletWithdrawal"]> {
    return this.callerRequest<ExecutionComponents["schemas"]["WalletWithdrawal"]>(
      wallet,
      "GET",
      `/v3/wallets/${encodeURIComponent(wallet)}/withdrawals/${encodeURIComponent(id)}`,
      { signal: opts.signal },
      !this.apiKeyMode,
    );
  }

  /** Compare bridge prices between two venues. For display only: `quoteMove` prices a transfer you can run. Logs in first if there is no usable token. */
  bridgeQuote(
    wallet: string,
    body: ExecutionOperations["previewWalletBridge"]["requestBody"]["content"]["application/json"],
    opts: CallOptions = {},
  ): Promise<ExecutionOperations["previewWalletBridge"]["responses"][200]["content"]["application/json"]> {
    return this.callerRequest<ExecutionOperations["previewWalletBridge"]["responses"][200]["content"]["application/json"]>(
      wallet,
      "POST",
      `/v3/wallets/${encodeURIComponent(wallet)}/bridge-quote`,
      { body, signal: opts.signal },
      true,
      "quote:read",
    );
  }

  /** Price a move of collateral between the wallet's own venue accounts, or out to the wallet. Good for about three minutes. */
  async quoteMove(wallet: string, input: MoveQuoteInput, opts: CallOptions = {}): Promise<MoveQuote> {
    const path = `/v3/wallets/${encodeURIComponent(wallet)}/moves/quote`;
    const { reply, node } = await this.onVenueNode<Omit<MoveQuote, "request" | "node">>(wallet, "POST", path, { body: input, signal: opts.signal });
    return { ...reply, request: { ...input }, ...(node ? { node } : {}) };
  }

  /**
   * Run a quoted move: the wallet signs each request, after it is checked against the quote. Collateral only moves between
   * the wallet's own accounts. When this throws with `outcomeUnknown` true, or loses its connection, the move may still
   * finish: read `getAction(error.step.id)`, or call `move` again with the same quote, before asking for a new one.
   */
  async move(wallet: string, quote: MoveQuote, opts: MoveOptions = {}): Promise<MoveOutcome> {
    if (quote.node && quote.node !== this.baseOrigin) {
      if (!this.trustedCellOrigins.has(quote.node)) throw new Error("this quote names an executor that is not trusted");
      return this.regionalClient(quote.node).move(wallet, { ...quote, node: undefined }, opts);
    }
    const checkStep = moveChecker(quote, wallet, { ...opts, sponsored: !!this.sponsor });
    const step = await this.startAction(wallet, { type: "move", quoteId: quote.quoteId }, opts);
    this.expectedKalshi.set(step, "none");
    const result = await this.resumeAction(step, { signal: opts.signal, checkStep });
    return { id: step.id, type: step.type, result } as MoveOutcome;
  }

  /**
   * A request that proves who is calling. With `siwe`, it carries the wallet's login token, logging in first when there is
   * no usable one and once more on a 401. Without it (API-key mode) the key is the proof; a token already held is still sent.
   */
  private async callerRequest<T>(wallet: string, method: "GET" | "POST", path: string, opts: RequestOptions = {}, siwe: boolean, scope?: GrantScope): Promise<T> {
    const signal = this.signalFor(opts);
    const grant = scope && this.grantFor(wallet, scope);
    // A grant stands alone: the server refuses it beside a login, and a refusal must not fall back to wider access.
    if (grant) return this.http.request<T>(method, path, { ...opts, signal, headers: { ...opts.headers, ...grantHeaders(grant) } });
    const send = (c?: WalletCredentials) => this.http.request<T>(method, path, { ...opts, signal, headers: { ...opts.headers, ...(c ? authHeaders(c) : {}) } });
    let credentials = this.usableCredentials(wallet);
    if (!siwe) return send(credentials);
    const fresh = !credentials;
    if (!credentials) credentials = await this.login(wallet, { signal });
    try {
      return await send(credentials);
    } catch (e) {
      // A token the server no longer accepts answers 401: log in once more.
      if (fresh || !(e instanceof KairosError) || e.status !== 401) throw e;
      return send(await this.login(wallet, { signal }));
    }
  }

  private async perpRead<T>(wallet: string, path: string, opts: RequestOptions, scope?: GrantScope): Promise<T> {
    return (await this.onVenueNode<T>(wallet, "GET", path, opts, scope)).reply;
  }

  /** A request the base URL may answer with the regional executor to ask instead; `node` names it when it did. */
  private async onVenueNode<T>(wallet: string, method: "GET" | "POST", path: string, opts: RequestOptions, scope?: GrantScope): Promise<{ reply: T; node?: string }> {
    const request: RequestOptions = { ...opts, redirect: "error" };
    try {
      return { reply: await this.callerRequest<T>(wallet, method, path, request, !this.apiKeyMode, scope) };
    } catch (error) {
      if (!(error instanceof KairosError) || error.status !== 503 || error.code) throw error;
      // Wallet perp owner hints use a top-level cell_url on an uncoded 503. Grants work on the base URL only.
      const hint = error.body as { cell_url?: unknown; error_details?: unknown } | null;
      const origin = hint?.cell_url;
      if (hint?.error_details !== undefined || typeof origin !== "string" || origin === this.baseOrigin ||
          !this.trustedCellOrigins.has(origin) || (scope && this.grantFor(wallet, scope))) throw error;
      return { reply: await this.regionalClient(origin).callerRequest<T>(wallet, method, path, request, !this.apiKeyMode), node: origin };
    }
  }

  private regionalClient(origin: string): WalletClient {
    let client = this.regionalClients.get(origin);
    if (!client) {
      const fetchImpl: FetchLike = this.cellOptions.fetch ?? ((url, init) => fetch(url, init));
      client = new WalletClient({
        ...this.cellOptions,
        baseUrl: origin,
        // Regional SIWE sessions are separate. Keep their login and reads on the vetted origin.
        fetch: (url, init) => fetchImpl(url, { ...init, redirect: "error" }),
      });
      this.regionalClients.set(origin, client);
    }
    return client;
  }

  private usableCredentials(wallet: string): WalletCredentials | undefined {
    const c = this.credentials.get(wallet.toLowerCase());
    return c && Date.parse(c.expiresAt) > Date.now() + 60_000 ? c : undefined;
  }

  private grantFor(wallet: string, scope: GrantScope): Pick<WalletGrant, "id" | "scopes"> | undefined {
    const grant = this.heldGrants.get(wallet.toLowerCase());
    return grant?.scopes.includes(scope) ? grant : undefined;
  }

  private signalFor(opts?: CallOptions): AbortSignal | undefined {
    return opts?.signal ?? this.defaultSignal;
  }

  startAction<R = unknown>(wallet: string, action: Action, opts: CallOptions = {}): Promise<Step<R>> {
    return this.http.post("/v3/actions", { wallet, action }, undefined, this.signalFor(opts));
  }

  getAction<R = unknown>(id: string, opts: CallOptions = {}): Promise<Step<R>> {
    return this.http.get<Step<R>>(actionPath(id), undefined, undefined, this.signalFor(opts));
  }

  answerAction<R = unknown>(id: string, answer: ActionAnswer, opts: CallOptions = {}): Promise<Step<R>> {
    return this.http.post(actionPath(id), answer, undefined, this.signalFor(opts));
  }

  /** Run any action to completion: sign each step with the provider and return the result. */
  async run<R = unknown>(wallet: string, action: Action, opts: RunActionOptions = {}): Promise<R> {
    if (!this.kalshiSigner && needsKalshiSigner(action)) throw new Error(NO_KALSHI_SIGNER);
    const step = await this.startAction<R>(wallet, action, opts);
    if (action.type === "comboQuote" && step.type !== "comboQuote") {
      throw new ActionFailedError({ ...step, error: "the server returned a different action for the combo quote" });
    }
    this.expectedKalshi.set(step, expectedKalshiFor(action));
    return this.resumeAction(step, opts);
  }

  /**
   * Continue a prepared action. Supply the originally reviewed step to detect any plan changes. A routed order is checked
   * against what you asked for only when `initial` is the very object `prepareRoutedOrder` returned: a copy, or a step read
   * by id in another process, is signed as the server sends it unless you pass `checkStep`.
   */
  async resumeAction<R = unknown>(initial: Step<R>, opts: RunActionOptions = {}): Promise<R> {
    const signal = this.signalFor(opts);
    const deadline = Date.now() + this.timeoutMs;
    const read = (id: string) => retryTransient(() => this.getAction<R>(id, { signal }), deadline, this.pollIntervalMs, signal);
    let step = initial;
    const routed = initial.type === "routed_order";
    const preparedRouteCheck = this.preparedRouteChecks.get(initial);
    const expectedKalshi = this.expectedKalshi.get(initial);
    let plan = initial.route && JSON.stringify(initial.route);
    let approved = false;
    // An answer that got no clean reply, re-sent instead of prompting the wallet again if the same request is still open.
    let retry: { request: string; answer: ActionAnswer; at: number } | undefined;
    let busy = 0;
    let prompts = 0;
    for (;;) {
      signal?.throwIfAborted();
      if ((routed || initial.type === "comboQuote") && (step.id !== initial.id || step.type !== initial.type)) {
        throw new ActionFailedError({ ...step, error: "the server changed the action" });
      }
      switch (step.status) {
        case "done":
          return step.result as R;
        case "failed":
          throw new ActionFailedError(step);
        case "needs_signature": {
          if (step.type === "comboQuote") throw new ActionFailedError({ ...step, error: "a combo quote cannot ask for a signature" });
          if (isKalshi(step) && (step.id !== initial.id || step.type !== initial.type)) {
            throw new SafetyCheckError(`refusing to sign ${step.type} ${step.id}: the server changed the action`, step);
          }
          if (isKalshi(step) && expectedKalshi === "none") {
            throw new SafetyCheckError(`refusing to sign ${step.type} ${step.id}: this action cannot ask for a Kalshi signature`, step);
          }
          if (routed) {
            if (!step.route || (plan && JSON.stringify(step.route) !== plan)) throw new ActionFailedError({ ...step, error: "the routed plan changed" });
            plan ??= JSON.stringify(step.route);
            if (!this.kalshiSigner && step.route.legs.some((l) => l.venue === "kalshi")) throw new ActionFailedError({ ...step, error: NO_KALSHI_SIGNER });
            if (!approved && opts.approveRoute) {
              if (!(await opts.approveRoute(structuredClone(step.route)))) throw new ActionFailedError({ ...step, error: "the routed plan was declined" });
              approved = true;
              signal?.throwIfAborted();
            }
          }
          if (!this.kalshiSigner && step.venue === "kalshi" && (step.type === "order" || step.type === "cancel" || step.type === "routed_order")) {
            throw new ActionFailedError({ ...step, error: NO_KALSHI_SIGNER });
          }
          if (!step.request) throw new ActionFailedError({ ...step, error: "step has no signing request" });
          const key = JSON.stringify(step.request);
          // Kalshi signatures go stale within seconds, so an old one is made again rather than re-sent.
          let answer = retry?.request === key && !(isKalshi(step) && Math.abs(Date.now() - retry.at) >= KALSHI_RESEND_MS) ? retry.answer : undefined;
          const retryAt = retry?.at ?? 0;
          retry = undefined;
          const signedAt = answer ? retryAt : Date.now();
          if (!answer) {
            if (++prompts > MAX_SIGNATURE_STEPS) {
              throw new ActionFailedError({ ...step, error: "action exceeded maximum signing steps", errorCode: timeoutCode(step) });
            }
            if (step.type === "move" && !opts.checkStep) throw new ActionFailedError({ ...step, error: "run a move with `move`, which checks what it signs" });
            preparedRouteCheck?.(step);
            await opts.checkStep?.(step);
            this.onStep?.(step);
            const open = step;
            answer = isKalshi(open)
              ? await this.kalshiAnswer(open, expectedKalshi)
              : this.sponsor && sendsTransactions(open.request!.method)
              ? await this.sponsored(open, this.sponsor, signal)
              : await onChain(this.provider, open.chainId, () => this.answer(open, signal), signal, { signatureOnly: signsOnly(open.request!.method) });
          }
          try {
            step = await this.answerAction<R>(step.id, answer, { signal });
            busy = 0;
          } catch (e) {
            // Another request holds the action, or the answer may have landed unseen: read it and carry on from where it is.
            if (!(isBusy(e) || isTransient(e)) || ++busy > MAX_BUSY_RETRIES) throw e;
            signal?.throwIfAborted();
            retry = { request: key, answer, at: signedAt };
            await sleep(Math.min(this.pollIntervalMs, 1000), signal);
            step = await read(step.id);
          }
          break;
        }
        case "working": {
          // A trading key signs again unseen; a wallet would prompt its user twice.
          if (step.venue === "kalshi") retry = undefined;
          const now = Date.now();
          if (now > deadline) throw new ActionFailedError({ ...step, error: "timed out waiting for the action", errorCode: timeoutCode(step) });
          const wait = step.holdUntilMs && step.holdUntilMs > now ? Math.max(MIN_HOLD_WAIT_MS, step.holdUntilMs - now) : this.pollIntervalMs;
          await sleep(Math.min(wait, Math.max(0, deadline - now) + 1), signal);
          step = await read(step.id);
          break;
        }
        default:
          throw new ActionFailedError({ ...step, error: `unexpected step status ${String(step.status)}` });
      }
    }
  }

  private async kalshiAnswer(step: Step, expected?: KalshiExpected): Promise<ActionAnswer> {
    if (!this.kalshiSigner) throw new ActionFailedError({ ...step, error: NO_KALSHI_SIGNER });
    const request = kalshiRequest(step, expected);
    const timestampMs = String(Date.now());
    const signature = await this.kalshiSigner({ ...request, message: `${timestampMs}${request.httpMethod}${request.path}` });
    if (typeof signature !== "string" || !isBase64(signature)) throw new Error("kalshiSigner must return a base64 signature");
    return { kalshiSignature: { timestampMs, signature } };
  }

  /** The step's transactions, sent by the sponsor: one hash for `eth_sendTransaction`, every hash for `wallet_sendCalls`. */
  private async sponsored(step: Step, sponsor: SponsorTransaction, signal?: AbortSignal): Promise<ActionAnswer> {
    const hashes = await sendSponsored(sponsor, step.request!, step.chainId, signal);
    return { result: step.request!.method === "eth_sendTransaction" ? hashes[0] : hashes };
  }

  /** A signature comes back as `signature`; sent transactions as `result`. */
  private async answer(step: Step, signal?: AbortSignal): Promise<ActionAnswer> {
    const request = step.request!;
    if (request.method === "wallet_sendCalls" || request.method === "eth_sendTransaction") {
      try {
        return { result: await this.provider.request(request) };
      } catch (e) {
        if (!step.fallbackRequests?.length || !noBatchSent(request.method, e)) throw e;
        const hashes: unknown[] = [];
        for (const tx of step.fallbackRequests) {
          signal?.throwIfAborted();
          hashes.push(await this.provider.request(tx));
        }
        return { result: hashes };
      }
    }
    return { signature: await signWith(this.provider, request) };
  }
}

export interface OrdersQuery extends CallOptions {
  open?: boolean;
  /** 1–500. Default 50. */
  limit?: number;
  venue?: Venue;
}

function sendsTransactions(method: string): boolean {
  return method === "wallet_sendCalls" || method === "eth_sendTransaction";
}

function actionPath(id: string): string {
  return `/v3/actions/${encodeURIComponent(id)}`;
}

function routedAction(order: RoutedOrderInput): Extract<Action, { type: "routedOrder" }> {
  return { type: "routedOrder", ...routeBody(order) };
}

/** A route's wire fields, with the server's rules on combining them checked first. */
function routeBody<T extends Omit<RoutedOrderInput, "side">>(order: T) {
  const { market, size, maxPrice, limitPrice, ...rest } = order;
  const tif = order.timeInForce ?? "FAK";
  const rests = tif === "GTC" || tif === "GTD";
  if (rests && limitPrice === undefined) throw new Error("GTC and GTD need a limitPrice");
  if (order.postOnly && !rests) throw new Error("postOnly needs timeInForce GTC or GTD");
  if ((tif === "GTD") !== (order.expiresAt !== undefined)) throw new Error("expiresAt is required with GTD and only with GTD");
  const cap = maxPrice === undefined ? {} : { maxPrice: String(maxPrice) };
  const limit = limitPrice === undefined ? {} : { limitPrice: String(limitPrice) };
  return { market: marketRef(market), ...rest, size: String(size), ...cap, ...limit };
}

function quoteBody({ funding, ...order }: Omit<RouteQuoteInput, "side">) {
  return { ...routeBody(order), ...(funding ? { funding: fundingWire(funding) } : {}) };
}

// Shares: venues round a leg to their own lot, so a total may differ from the request by a hair.
const SHARE_DUST = units("0.01", 18);
const ZERO_ADDRESS = "0x" + "00".repeat(20);
const ZERO_BYTES32 = "0x" + "00".repeat(32);
const UINT64_LIMIT = 1n << 64n;
const UINT256_LIMIT = 1n << 256n;
// One millionth, at 18 decimals: the precision a plan's `effectiveLimit` is rounded to.
const EFFECTIVE_STEP = 10n ** 12n;
const ROUTED_TIFS = new Set(["FAK", "IOC", "GTC", "GTD"]);
const HYPERLIQUID_USD_TRANSFER_TYPES: TypeTable = {
  EIP712Domain: CONTRACT_DOMAIN,
  "HyperliquidTransaction:UsdClassTransfer": [
    ["hyperliquidChain", "string"],
    ["amount", "string"],
    ["toPerp", "bool"],
    ["nonce", "uint64"],
  ],
};

function safeRouteUnits(value: unknown, decimals: number, label: string, refuse: (why: string) => never): bigint {
  if (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value)) refuse(`${label} is malformed`);
  return units(value as string, decimals);
}

/** Refuse a routed plan or signing request that breaks what was asked for: side, price, size, expiry, or venue order payload. */
function checkRoute(wallet: string, order: RoutedOrderInput, step: Step): void {
  const refuse = (why: string): never => {
    throw new SafetyCheckError(`refusing to sign routed order ${step.id}: ${why}`, step);
  };
  const { route } = step;
  if (!route || !Array.isArray(route.legs) || !route.legs.length) return refuse("it shows no plan");
  const side = order.side ?? "buy";
  const tif = order.timeInForce ?? "FAK";
  if (route.side !== undefined && route.side !== side) refuse(`it is a ${route.side}`);
  const limitBound = order.limitPrice !== undefined ? units(String(order.limitPrice), 18) : undefined;
  const maxBound = order.maxPrice !== undefined ? units(String(order.maxPrice), 18) : undefined;
  let total = 0n;
  let resting = 0;
  for (const leg of route.legs) {
    if (!ROUTED_TIFS.has(leg.timeInForce)) refuse(`its ${leg.venue} order uses unsupported timeInForce ${String(leg.timeInForce)}`);
    const price = safeRouteUnits(leg.price, 18, "leg price", refuse);
    if (price <= 0n || price >= 10n ** 18n) refuse(`its ${leg.venue} price ${leg.price} is out of bounds`);
    if (limitBound !== undefined && (side === "buy" ? price > limitBound : price < limitBound)) {
      refuse(`its ${leg.venue} order at ${leg.price} breaks your limit ${order.limitPrice}`);
    }
    if (maxBound !== undefined) {
      if (side === "buy" ? price > maxBound : price < maxBound) refuse(`its ${leg.venue} order at ${leg.price} breaks your limit ${order.maxPrice}`);
      if (leg.effectiveLimit !== undefined && leg.effectiveLimit !== null) {
        const effective = safeRouteUnits(leg.effectiveLimit, 18, "leg effectiveLimit", refuse);
        const shownBound = ((side === "buy" ? maxBound + EFFECTIVE_STEP - 1n : maxBound) / EFFECTIVE_STEP) * EFFECTIVE_STEP;
        if (side === "buy" ? effective > shownBound : effective < shownBound) {
          refuse(`its ${leg.venue} effective price ${leg.effectiveLimit} breaks your maxPrice ${order.maxPrice}`);
        }
      }
    }
    const size = safeRouteUnits(leg.size, 18, "leg size", refuse);
    if (size <= 0n) refuse(`its ${leg.venue} size is not positive`);
    const counted = side === "buy" && leg.delivered !== undefined ? safeRouteUnits(leg.delivered, 18, "leg delivered", refuse) : size;
    total += counted;
    const sessionBounded = leg.venue === "predictfun" && tif === "GTC" && leg.timeInForce === "GTD" &&
      leg.expiryPolicy === "session_bounded" && typeof leg.expiresAt === "number" && Number.isSafeInteger(leg.expiresAt) && leg.expiresAt > 0;
    if (leg.timeInForce === "GTC" || leg.timeInForce === "GTD") {
      resting++;
      if (leg.timeInForce !== tif && !sessionBounded) refuse(`its ${leg.venue} order would rest as ${leg.timeInForce}`);
      if (order.postOnly && !leg.postOnly) refuse(`its ${leg.venue} order is not post-only`);
    } else if (order.postOnly) refuse(`its ${leg.venue} order would take liquidity`);
    if (leg.timeInForce === "GTD") {
      const expiresAt = leg.expiresAt;
      if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
        refuse(`its ${leg.venue} GTD order has no valid expiry`);
      }
      if (!sessionBounded && !(order.expiresAt !== undefined && (expiresAt as number) <= order.expiresAt)) {
        refuse(`its ${leg.venue} order expires at another time`);
      }
    } else if (leg.expiresAt !== undefined && leg.expiresAt !== null) {
      refuse(`its ${leg.venue} order expires at another time`);
    }
  }
  if (resting > 1) refuse("it rests more than one order");
  if (total > units(String(order.size), 18) + SHARE_DUST) refuse(`it is for more than ${order.size} shares`);

  if (!step.request) return refuse("step has no signing request");
  let activeLeg: RoutePlanLeg;
  if (step.leg !== undefined && step.leg !== null) {
    if (!Number.isInteger(step.leg.index) || !Number.isInteger(step.leg.of) || step.leg.of !== route.legs.length || step.leg.index < 1 || step.leg.index > route.legs.length) {
      refuse("step leg index is out of bounds");
    }
    activeLeg = route.legs[step.leg.index - 1];
  } else if (route.legs.length === 1) {
    activeLeg = route.legs[0];
  } else {
    return refuse("step does not name which planned leg is being signed");
  }
  if (step.venue !== null && step.venue !== undefined && step.venue !== activeLeg.venue) {
    refuse(`step venue ${step.venue} differs from planned leg ${activeLeg.venue}`);
  }
  checkRoutedStepRequest(wallet, side, activeLeg, step, refuse);
}

const NO_KALSHI_SIGNER = "Kalshi orders are signed with your Kalshi trading key: pass `kalshiSigner`";
const KALSHI_ORDERS = "/trade-api/v2/portfolio/events/orders";
/** Kairos checks signatures within 25 s (Kalshi rejects older than ~30 s); re-sign once older than 15 s. */
const KALSHI_RESEND_MS = 15_000;
const isKalshi = (step: Step) => step.request?.method === "kalshi_sign_request";
type KalshiExpected = "order" | "cancel" | "none";

function isKalshiVenue(venue: string | undefined): boolean {
  const v = venue?.trim().toLowerCase();
  return v === "kalshi" || v === "kalshi_offchain";
}

function isKalshiMarket(market: string): boolean {
  const sep = market.indexOf(":");
  return sep > 0 && isKalshiVenue(market.slice(0, sep));
}

function needsKalshiSigner(action: Action): boolean {
  if (action.type === "order") return isKalshiMarket(action.market);
  if (action.type === "cancel") {
    const venueOrderIds = "venueOrderIds" in action ? action.venueOrderIds : undefined;
    return isKalshiVenue(action.venue) || (venueOrderIds?.length ?? 0) > 0;
  }
  return false;
}

function expectedKalshiFor(action: Action): KalshiExpected {
  if (action.type === "order") return isKalshiMarket(action.market) ? "order" : "none";
  if (action.type === "routedOrder") return "order";
  if (action.type === "cancel") {
    const venueOrderIds = "venueOrderIds" in action ? action.venueOrderIds : undefined;
    if (isKalshiVenue(action.venue) || (venueOrderIds?.length ?? 0) > 0) return "cancel";
    if (action.venue !== undefined && action.venue.trim() !== "") return "none";
    if ("all" in action && action.all) return "none";
    return "cancel";
  }
  return "none";
}

function isBase64(value: string): boolean {
  return value.length > 0 && value.length % 4 === 0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value);
}

/** The call a Kalshi step asks for: placing an order in an order action, or cancelling in a cancel action. Never any other endpoint. */
function kalshiRequest(step: Step, expected?: KalshiExpected): Omit<KalshiSignRequest, "message"> {
  const raw = step.request!.params as unknown;
  const p = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  const { accessKey, httpMethod, path, body, query } = p ?? {};
  const isOrder = (step.type === "order" || step.type === "routed_order") && (expected === undefined || expected === "order");
  const isCancel = step.type === "cancel" && (expected === undefined || expected === "cancel");
  const allowed = isCancel
    ? httpMethod === "DELETE" && typeof path === "string" && path.startsWith(`${KALSHI_ORDERS}/`) && /^[A-Za-z0-9_-]+$/.test(path.slice(KALSHI_ORDERS.length + 1))
    : isOrder
      ? httpMethod === "POST" && path === KALSHI_ORDERS
      : false;
  if (!allowed || typeof accessKey !== "string" || !accessKey.trim() || p?.canonicalTemplate !== `{timestampMs}${httpMethod}${path}`) {
    throw new SafetyCheckError(`refusing to sign ${step.type} ${step.id}: it is not a Kalshi order or cancel`, step);
  }
  return { accessKey, httpMethod: httpMethod as "POST" | "DELETE", path: path as string, ...(body !== undefined ? { body } : {}), ...(query !== undefined ? { query } : {}) };
}

/** What each venue may ask the wallet to sign for a leg. Setup is left out: `setup` is where the wallet agrees to it. */
const LEG_REQUESTS: Record<string, readonly string[]> = {
  polymarket: ["Order", "TypedDataSign"],
  predictfun: ["Order"],
  hyperliquid: ["PlaceOrder", "HyperliquidTransaction:UsdClassTransfer"],
};

/** Verify the wallet signing request matches the active planned leg on its venue, never an arbitrary transaction or permit. */
function checkRoutedStepRequest(wallet: string, side: Side, leg: RoutePlanLeg, step: Step, refuse: (why: string) => never): void {
  const req = step.request!;
  const venue = leg.venue as string;
  if (venue === "kalshi") {
    const p = req.params as unknown as Record<string, unknown> | undefined;
    const body = p?.body as Record<string, unknown> | undefined;
    const path = p?.path;
    const expectedTicker = isKalshiMarket(leg.market) ? leg.market.slice(leg.market.indexOf(":") + 1).trim() : "";
    const outcome = leg.outcome.trim().toLowerCase();
    const expectedSide = outcome === "yes" ? (side === "buy" ? "bid" : "ask") : outcome === "no" ? (side === "buy" ? "ask" : "bid") : undefined;
    const expectedTif = leg.timeInForce === "FOK" ? "fill_or_kill" : leg.timeInForce === "IOC" || leg.timeInForce === "FAK" ? "immediate_or_cancel" : "good_till_canceled";
    const ok =
      req.method === "kalshi_sign_request" &&
      !!p && typeof p === "object" && !Array.isArray(p) &&
      typeof p.accessKey === "string" && p.accessKey.trim().length > 0 &&
      p.httpMethod === "POST" &&
      path === KALSHI_ORDERS &&
      p.canonicalTemplate === `{timestampMs}POST${path}` &&
      !!body && typeof body === "object" && !Array.isArray(body) &&
      expectedTicker.length > 0 &&
      typeof body.ticker === "string" && body.ticker.toLowerCase() === expectedTicker.toLowerCase() &&
      expectedSide !== undefined && body.side === expectedSide &&
      body.time_in_force === expectedTif &&
      (leg.postOnly ? body.post_only === true : body.post_only === undefined || body.post_only === false) &&
      (leg.timeInForce === "GTD" ? body.expiration_time === leg.expiresAt : body.expiration_time === undefined || body.expiration_time === null);
    if (!ok) refuse("the Kalshi signing request is not an order matching this leg");
    const count = safeRouteUnits(body!.count, 18, "Kalshi order count", refuse);
    if (count <= 0n || count > units(leg.size, 18)) refuse("the Kalshi order count exceeds the planned leg");
    const price = safeRouteUnits(body!.price, 18, "Kalshi order price", refuse);
    const legPrice = units(leg.price, 18);
    const priceOk = outcome === "yes"
      ? (side === "buy" ? price <= legPrice : price >= legPrice)
      : (side === "buy" ? price >= 10n ** 18n - legPrice : price <= 10n ** 18n - legPrice);
    if (!(price > 0n && price < 10n ** 18n && priceOk)) refuse("the Kalshi order price breaks the planned leg");
    return;
  }

  if (!Object.hasOwn(LEG_REQUESTS, venue)) refuse(`unsupported routed order venue ${venue}`);
  const doc = typedDoc(req);
  if (!doc || !LEG_REQUESTS[venue].includes(String(doc.primaryType))) {
    return refuse(`${venue} asks for ${String(doc?.primaryType ?? req.method)}, not the planned order; if the wallet's setup there has lapsed, run \`setup\` and route again`);
  }
  if (!sameHex(req.params[0], wallet)) refuse("it asks another wallet to sign");
  const domain = doc.domain ?? {};
  const m = doc.message ?? {};
  const chainId = uintValue(domain.chainId);
  if (chainId === undefined || (step.chainId !== null && step.chainId !== undefined && uintValue(step.chainId) !== chainId)) {
    refuse("the order signs on another chain");
  }

  if (venue === "polymarket") {
    if (chainId !== 137n) refuse("the Polymarket order signs on another chain");
    const exchange = String(domain.verifyingContract ?? "").toLowerCase();
    if (domain.name !== "Polymarket CTF Exchange" || !isKnownPolymarketExchange(exchange, domain.version)) {
      refuse("the Polymarket order targets an unknown exchange");
    }
    const direct = doc.primaryType === "Order";
    const order = (direct ? m : m.contents) as Record<string, unknown> | undefined;
    if (!order) return refuse("the Polymarket order is malformed");
    if (direct) {
      if (!sameTypes(doc, POLYMARKET_DIRECT_ORDER_TYPES) || !sameHex(order.maker, wallet) || !sameHex(order.signer, wallet) || uintValue(order.signatureType) !== 0n) {
        refuse("the Polymarket order does not authorize this wallet");
      }
    } else {
      const holder = typeof m.verifyingContract === "string" ? m.verifyingContract.toLowerCase() : "";
      if (doc.primaryType !== "TypedDataSign" || !sameTypes(doc, POLYMARKET_DEPOSIT_ORDER_TYPES) ||
        m.name !== "DepositWallet" || m.version !== "1" || uintValue(m.chainId) !== 137n ||
        !depositWalletsOf(wallet).includes(holder) || !sameHex(m.salt, ZERO_BYTES32) ||
        !sameHex(order.maker, holder) || !sameHex(order.signer, holder) || uintValue(order.signatureType) !== 3n) {
        refuse("the Polymarket order does not authorize this wallet's deposit wallet");
      }
    }
    const asset = uintValue(order.tokenId);
    const maker = uintValue(order.makerAmount);
    const taker = uintValue(order.takerAmount);
    if (asset === undefined || asset <= 0n || asset >= UINT256_LIMIT || uintValue(order.side) !== (side === "buy" ? 0n : 1n) || !maker || !taker) {
      refuse("the Polymarket order has invalid side, token, or amounts");
    }
    const legSize6 = units(leg.size, 6);
    const legPrice18 = units(leg.price, 18);
    if (side === "buy") {
      const maxCost6 = units(mulDecimal(leg.price, leg.size), 6);
      if (taker > legSize6 || maker > maxCost6 || maker * 10n ** 18n > taker * legPrice18 + 10n ** 18n) {
        refuse("the Polymarket buy exceeds the planned leg price or size");
      }
    } else if (maker > legSize6 || (taker + 1_000n) * 10n ** 18n < maker * legPrice18) {
      refuse("the Polymarket sell breaks the planned leg price or size");
    }
    return;
  }

  if (venue === "predictfun") {
    const exchange = String(domain.verifyingContract ?? "").toLowerCase();
    const asset = uintValue(m.tokenId);
    const maker = uintValue(m.makerAmount);
    const taker = uintValue(m.takerAmount);
    const fee = uintValue(m.feeRateBps);
    const expiration = uintValue(m.expiration);
    if (chainId !== 56n || doc.primaryType !== "Order" || !sameTypes(doc, PREDICTFUN_ORDER_TYPES) ||
      domain.name !== "predict.fun CTF Exchange" || domain.version !== "1" || !PREDICTFUN_EXCHANGES.includes(exchange) ||
      !sameHex(m.maker, wallet) || !sameHex(m.signer, wallet) || uintValue(m.taker) !== 0n || uintValue(m.signatureType) !== 0n ||
      asset === undefined || asset <= 0n || asset >= UINT256_LIMIT || uintValue(m.side) !== (side === "buy" ? 0n : 1n) ||
      !maker || !taker || fee === undefined || fee > 10000n || expiration === undefined ||
      // The order ends with the venue session when that is sooner than the plan says; 0 would never end.
      (typeof leg.expiresAt === "number" && (expiration === 0n || expiration > BigInt(leg.expiresAt)))) {
      refuse("the Predict.fun order does not match this wallet and planned leg");
    }
    const legSize18 = units(leg.size, 18);
    const legPrice18 = units(leg.price, 18);
    if (side === "buy") {
      if (taker > legSize18 || maker > (legPrice18 * taker) / 10n ** 18n) {
        refuse("the Predict.fun buy exceeds the planned leg price or size");
      }
    } else if (maker > legSize18 || taker + 10_000_000_000n < (legPrice18 * maker) / 10n ** 18n) {
      refuse("the Predict.fun sell breaks the planned leg price or size");
    }
    return;
  }

  if (venue === "hyperliquid") {
    if (chainId !== 42161n && chainId !== 421614n) refuse("the Hyperliquid order signs on another chain");
    if (doc.primaryType === "PlaceOrder") {
      const outcomeOk = typeof m.outcome === "string" && (m.outcome.trim().toLowerCase() === leg.outcome.trim().toLowerCase() || /^#\d+$/.test(m.outcome));
      const ok =
        isHyperliquidOrder(doc, leg.timeInForce, uintValue(leg.expiresAt)) &&
        domain.name === "Kairos" && domain.version === "1" &&
        sameHex(m.wallet, wallet) &&
        typeof m.market === "string" && m.market.toLowerCase() === leg.market.toLowerCase() &&
        outcomeOk && m.side === side && m.price === leg.price && m.size === leg.size &&
        m.timeInForce === leg.timeInForce && m.postOnly === !!leg.postOnly &&
        typeof m.action === "string" && m.action.length > 0 && (uintValue(m.expiresAt) ?? 0n) > 0n;
      if (!ok) refuse("the Hyperliquid order differs from the planned leg");
      return;
    }
    if (side === "buy" && doc.primaryType === "HyperliquidTransaction:UsdClassTransfer") {
      const nonce = uintValue(m.nonce);
      const amount = safeRouteUnits(m.amount, 6, "Hyperliquid transfer amount", refuse);
      const maxTransfer = (units(mulDecimal(leg.price, leg.size), 6) * 115n) / 100n + 20_000n;
      const ok =
        sameTypes(doc, HYPERLIQUID_USD_TRANSFER_TYPES) &&
        domain.name === "HyperliquidSignTransaction" && domain.version === "1" &&
        sameHex(domain.verifyingContract, ZERO_ADDRESS) &&
        (m.hyperliquidChain === "Mainnet" || m.hyperliquidChain === "Testnet") &&
        m.toPerp === false && nonce !== undefined && nonce < UINT64_LIMIT &&
        amount > 0n && amount <= maxTransfer;
      if (!ok) refuse("the Hyperliquid perps-to-spot transfer is invalid or exceeds the planned leg");
      return;
    }
    refuse("a sell needs no Hyperliquid transfer");
  }
}

function isBusy(e: unknown): boolean {
  return e instanceof KairosError && e.status === 409 && /busy/i.test(e.message);
}

// A working order or cancel may still land after the client stops waiting.
function timeoutCode(step: Step): ActionErrorCode | undefined {
  if (step.type === "order" || step.type === "routed_order" || step.type === "combo") return "ORDER_OUTCOME_UNKNOWN";
  if (step.type === "cancel") return "CANCEL_OUTCOME_UNKNOWN";
  return step.errorCode;
}

/**
 * A failed `wallet_sendCalls` sent nothing, so its calls may go one at a time unless the user said no.
 * Privy's embedded wallet passes the method to the RPC node, so its error code varies.
 */
function noBatchSent(method: string, e: unknown): boolean {
  if (method === "wallet_sendCalls") return !isUserRejection(e);
  const code = (e as { code?: number })?.code;
  return code === 4200 || code === -32601 || code === 4100;
}

function isoTime(at: Date | string): string {
  return typeof at === "string" ? at : at.toISOString();
}

function grantHeaders(grant: Pick<WalletGrant, "id">): Record<string, string> {
  return { "x-kairos-grant-id": grant.id };
}

function authHeaders(c: WalletCredentials): Record<string, string> {
  return { authorization: `SIWE ${c.token}` };
}
