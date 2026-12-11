// Wallet API (/v3): Kairos sends what to sign, the wallet signs it, the SDK sends it back.
// Actions need only the wallet's signature; reading orders and positions needs a one-signature `login`.
// One setup, order, cancel and read cover every venue; the venue comes from the market.

import { Http, KairosError, type FetchLike, type Query, type RequestOptions } from "./http.ts";
import { isTransient, isUserRejection, marketRef, onChain, raceSignal, retryTransient, sendSponsored, signWith, signsOnly, sleep, type CallOptions, type Eip1193Provider, type Eip1193Request, type MarketRef, type SponsorTransaction } from "./common.ts";
import { FeesClient } from "./fees.ts";
import { TradePlansClient } from "./trade-plans.ts";
import { OnchainIntentsClient } from "./onchain-intents.ts";
import { resolveTrustedCellOrigins } from "./perps.ts";
import type { components as ExecutionComponents, operations as ExecutionOperations } from "./openapi/execution.ts";

export { marketRef, type Eip1193Provider, type Eip1193Request, type MarketRef, type SponsoredTransaction, type SponsorTransaction } from "./common.ts";

export type Side = "buy" | "sell";
export type TimeInForce = "GTC" | "GTD" | "FOK" | "FAK" | "IOC";

export type Venue = "polymarket" | "predictfun" | "hyperliquid";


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

/** Preview: a buy split across every venue the market is linked on, cheapest first. */
export interface RoutedOrderInput {
  /** Any linked venue's market: an object from `markets.list`, or `venue:market_id`. */
  market: MarketRef;
  /** `"Yes"` or `"No"`, or any linked venue's own name for that side. */
  outcome: string;
  /** Shares to receive in total, across all venues. */
  size: string | number;
  /** Highest price per share any planned share may cost, venue fees included (0–1). */
  maxPrice?: string | number;
  /** Plan only book levels within this many cents (fees included) of the best price. 1–99. */
  slippageCents?: number;
  /** For every venue order. Default `FAK`. */
  timeInForce?: "FAK" | "IOC";
  /** Your id for the whole routed order, up to 100 ASCII characters. Reusing it returns the same action, or `409` once that action has expired. */
  clientOrderId?: string;
}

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
  | { type: "setup"; venues?: Venue[] }
  | ({ type: "order" } & Omit<OrderInput, "price" | "size" | "market"> & { market: string; price: string; size: string })
  | { type: "cancel"; orderIds: string[] }
  | { type: "cancel"; all: true }
  | ({ type: "routedOrder" } & Omit<RoutedOrderInput, "market" | "size" | "maxPrice"> & { market: string; size: string; maxPrice?: string })
  | { type: "comboQuote"; legs: string[]; side: "buy" | "sell"; amount: string }
  | { type: "combo"; legs: string[]; side: "buy" | "sell"; amount: string; maxPrice?: string; minProceeds?: string }
  | ExecutionComponents["schemas"]["WalletPerpOrderAction"]
  | ExecutionComponents["schemas"]["WalletPerpCancelAction"];

/** A step's `type`: the action's type, except a routed order's steps, which are `routed_order`. */
export type StepType = Exclude<Action["type"], "routedOrder"> | "routed_order";

export type StepStatus = "needs_signature" | "working" | "done" | "failed";

/** Why an action failed, when the server gives a code. Other codes may appear; treat unknown ones as a plain failure. */
export type ActionErrorCode =
  | "NO_MATCH"
  | "VENUE_REJECTED"
  | "ORDER_OUTCOME_UNKNOWN"
  | "CANCEL_OUTCOME_UNKNOWN"
  | "SIGNATURE_EXPIRED"
  | "CLIENT_ORDER_ID_CONFLICT"
  | "HYPERLIQUID_AGENT_MISSING"
  | "POLYMARKET_V2_TRADING_DISABLED"
  | "ROUTE_UNAVAILABLE"
  | "NO_QUOTES"
  | "SIZE_TOO_LARGE"
  | "PRICE_LIMIT"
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
}

/** One venue order in a routed order's plan. Prices and sizes are decimal strings. */
export interface RoutePlanLeg {
  venue: Venue;
  /** `venue:market_id`. */
  market: string;
  /** That venue's name for the side. */
  outcome: string;
  /** The worst book price planned on this venue; the order is placed at it. */
  price: string;
  size: string;
  /** Shares received after a venue that takes its fee in shares (Predict.fun). */
  delivered?: string;
  estCost?: string;
  estFee?: string;
  /** `price` with venue fees included. */
  effectiveLimit?: string;
  timeInForce: "FAK" | "IOC" | (string & {});
  /** This leg's own id, derived from yours. */
  clientOrderId: string | null;
}

/** A routed order's plan, fixed when the action starts. */
export interface RoutePlan {
  linkId: string;
  linkTitle: string;
  requested: string;
  planned: string;
  unfilled: string;
  /** Planned cost per share received, venue fees included. */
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
  terminalFillVerification?: ExecutionComponents["schemas"]["TerminalFillVerification"];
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

/** A failed action or an action whose last known state needs reconciliation. */
export class ActionFailedError extends Error {
  readonly step: Step;

  constructor(step: Step, options?: ErrorOptions) {
    super(step.error ?? `${step.type} failed`, options);
    this.name = "ActionFailedError";
    this.step = step;
  }

  /** The server's failure code, e.g. `NO_MATCH` or `SIGNATURE_EXPIRED`, when it gave one. */
  get errorCode(): ActionErrorCode | undefined {
    return this.step.errorCode;
  }

  /** Check `getAction(step.id)` or reconcile against wallet orders before retrying. */
  get outcomeUnknown(): boolean {
    return this.step.errorCode === "ORDER_OUTCOME_UNKNOWN" || this.step.errorCode === "CANCEL_OUTCOME_UNKNOWN";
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
}

export type ActionAnswer = { signature: string } | { result: unknown };

export interface WalletClientOptions {
  /** Your partner id from Kairos, sent as `X-Kairos-Partner-Id`. Pass this or `apiKey`, not both. */
  partnerId?: string;
  /**
   * Your API key, sent as `X-Client-Id`, `X-Api-Key` and `X-Api-Secret` instead of a partner id. Pass this or `partnerId`, not both.
   * Server-side only: never ship the secret to a browser or app.
   */
  apiKey?: ApiKeyCredentials;
  /** The wallet that signs each step. */
  provider: Eip1193Provider;
  /**
   * Pay the wallet's gas: send each transaction through your wallet provider's sponsorship (Privy:
   * `sendTransaction({ ...tx, value: BigInt(tx.value) }, { sponsor: true })`) or your own relayer, and resolve to its
   * on-chain hash. An approval the sponsor throttles is asked again after a wait.
   * Kairos then never asks the wallet to hold gas. Omit it and the wallet sends and pays for its own transactions.
   */
  sponsorTransaction?: SponsorTransaction;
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
  status(wallet: string, opts?: CallOptions): Promise<WalletStatus>;
}

// Bounds the "action is busy" retries so a stuck lock cannot spin forever.
const MAX_BUSY_RETRIES = 5;
const MIN_HOLD_WAIT_MS = 250;

export class WalletClient {
  /** Preview: staging only for now. Trading fees owed by the wallet, and paying them. */
  readonly fees: FeesClient;
  /** Preview: staging only for now. A buy signed in one batch, optionally bridging the collateral it needs first. */
  readonly tradePlans: TradePlansClient;
  /** Preview: staging only for now. Split, merge and redeem Polymarket positions without gas. */
  readonly onchain: OnchainIntentsClient;

  private readonly http: Http;
  private readonly regionalClients = new Map<string, WalletClient>();
  private readonly cellOptions: WalletClientOptions;
  private readonly baseOrigin: string | undefined;
  private readonly trustedCellOrigins: ReadonlySet<string>;
  private readonly provider: Eip1193Provider;
  private readonly sponsor?: SponsorTransaction;
  private readonly apiKeyMode: boolean;
  private readonly onStep?: (step: Step) => void;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly defaultSignal?: AbortSignal;
  private readonly onLogin?: (wallet: string, credentials: WalletCredentials) => void;
  private readonly credentials = new Map<string, WalletCredentials>();
  private readonly logins = new Map<string, Promise<WalletCredentials>>();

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
    this.provider = opts.provider;
    this.sponsor = opts.sponsorTransaction;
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
      status: (wallet, o) => this.status(wallet, o),
    };
    this.fees = new FeesClient(context);
    this.tradePlans = new TradePlansClient(context);
    this.onchain = new OnchainIntentsClient(context);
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

  /** Set the wallet up on every venue (or only `venues`). Safe to call again: what is done is skipped. */
  setup(wallet: string, opts: { venues?: Venue[] } & CallOptions = {}): Promise<SetupResult> {
    return this.run<SetupResult>(wallet, opts.venues ? { type: "setup", venues: opts.venues } : { type: "setup" }, opts);
  }

  /** Place an order on the market's venue; any setup it still needs runs first, in the same action. */
  order(wallet: string, order: OrderInput, opts: CallOptions = {}): Promise<OrderResult> {
    const { price, size, market, ...rest } = order;
    return this.run<OrderResult>(wallet, { type: "order", market: marketRef(market), ...rest, price: String(price), size: String(size) }, opts);
  }

  /**
   * Preview: buy at the best all-in price across every venue the market is linked on. The wallet signs one order per
   * venue, cheapest first. Done when at least one leg was placed; check each leg's `status` in the result. When none was
   * placed it throws `ActionFailedError`, whose `step.result` still lists every leg.
   */
  routedOrder(wallet: string, order: RoutedOrderInput, opts: RunActionOptions = {}): Promise<RoutedOrderResult> {
    return this.run<RoutedOrderResult>(wallet, routedAction(order), opts);
  }

  /** Start a route without signing, e.g. to display its plan in a separate review screen. */
  prepareRoutedOrder(wallet: string, order: RoutedOrderInput, opts: CallOptions = {}): Promise<Step<RoutedOrderResult>> {
    return this.startAction<RoutedOrderResult>(wallet, routedAction(order), opts);
  }

  /** Price a Polymarket combo with a live maker quote. Nothing is signed. */
  comboQuote(wallet: string, combo: Omit<ComboInput, "maxPrice" | "minProceeds">, opts: CallOptions = {}): Promise<ComboResult> {
    rejectSnakeCaseActionFields(combo);
    return this.run<ComboResult>(wallet, { type: "comboQuote", legs: combo.legs, side: combo.side, amount: String(combo.amount) }, opts);
  }

  /**
   * Buy or cash out a Polymarket combo with one signature. Quotes last about 5 seconds: a later signature gets a fresh
   * quote under the same limits and a new prompt, up to 3 times, before `SIGNATURE_EXPIRED`.
   */
  combo(wallet: string, combo: ComboInput, opts: CallOptions = {}): Promise<ComboResult> {
    rejectSnakeCaseActionFields(combo);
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

  /** Cancel orders by Kairos `orderId` (up to 100), on any venue. One signature. */
  cancel(wallet: string, orderIds: string[], opts: CallOptions = {}): Promise<CancelResult> {
    return this.run<CancelResult>(wallet, { type: "cancel", orderIds }, opts);
  }

  /** Cancel every open order on every venue. One signature. */
  cancelAll(wallet: string, opts: CallOptions = {}): Promise<CancelResult> {
    return this.run<CancelResult>(wallet, { type: "cancel", all: true }, opts);
  }

  /** Whether the wallet can trade, and what it needs next. */
  status(wallet: string, opts: { venue?: ExecutionComponents["schemas"]["WalletVenue"] } & CallOptions = {}): Promise<WalletStatus> {
    return this.http.get<WalletStatus>(`/v3/wallets/${wallet}`, { venue: opts.venue }, undefined, this.signalFor(opts));
  }

  /** The wallet's orders; `open: true` for live orders only. Logs in first if there is no usable token. */
  async orders(wallet: string, opts: OrdersQuery = {}): Promise<WalletOrder[]> {
    return (await this.ordersPage(wallet, opts)).orders;
  }

  /** Like `orders`, plus `venueDetail` naming any venue that could not be read. */
  ordersPage(wallet: string, opts: OrdersQuery = {}): Promise<OrdersPage> {
    const query: Query = { open: opts.open ? "true" : undefined, limit: opts.limit, venue: opts.venue };
    return this.callerRequest<OrdersPage>(wallet, "GET", `/v3/wallets/${wallet}/orders`, { query, signal: opts.signal }, true);
  }

  /** Recover a recorded order, including terminal orders. Null means it is not visible yet. */
  async orderByClientId(wallet: string, venue: Venue, clientOrderId: string, opts: CallOptions = {}): Promise<WalletOrder | null> {
    const id = clientOrderId.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
    // An authorized API key can recover an order without starting a wallet login.
    const response = await this.callerRequest<{ order: WalletOrder | null }>(
      wallet, "GET", `/v3/wallets/${encodeURIComponent(wallet)}/orders/by-client`,
      { query: { venue, clientOrderId: id }, signal: opts.signal }, !this.apiKeyMode,
    );
    if (response?.order === null) return null;
    const order = response?.order;
    if (!order || order.clientOrderId !== id || order.venue !== venue ||
      typeof order.orderId !== "string" || !order.orderId || typeof order.status !== "string" || !order.status) {
      throw new TypeError("The order lookup did not return the requested order");
    }
    return order;
  }

  /** The wallet's positions on every venue (or one). Logs in first if there is no usable token. */
  async positions(wallet: string, opts: { venue?: Venue } & CallOptions = {}): Promise<WalletPositions> {
    return (await this.positionsPage(wallet, opts)).positions;
  }

  /** Like `positions`, plus `venueDetail` naming any venue that could not be read. */
  positionsPage(wallet: string, opts: { venue?: Venue } & CallOptions = {}): Promise<PositionsPage> {
    return this.callerRequest<PositionsPage>(wallet, "GET", `/v3/wallets/${wallet}/positions`, { query: { venue: opts.venue }, signal: opts.signal }, true);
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
    );
  }

  /** Status of a perpetual margin transfer. In partner mode, logs in first if there is no usable token. */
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

  /** Status of a wallet withdrawal. In partner mode, logs in first if there is no usable token. */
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

  /** Preview a cross-chain bridge quote for funding the wallet. Logs in first if there is no usable token. */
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
    );
  }

  /**
   * A request that proves who is calling. With `siwe`, it carries the wallet's login token, logging in first when there is
   * no usable one and once more on a 401. Without it (API-key mode) the key is the proof; a token already held is still sent.
   */
  private async callerRequest<T>(wallet: string, method: "GET" | "POST", path: string, opts: RequestOptions = {}, siwe: boolean): Promise<T> {
    const signal = this.signalFor(opts);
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

  private async perpRead<T>(wallet: string, path: string, opts: RequestOptions): Promise<T> {
    const request: RequestOptions = { ...opts, redirect: "error" };
    try {
      return await this.callerRequest<T>(wallet, "GET", path, request, !this.apiKeyMode);
    } catch (error) {
      if (!(error instanceof KairosError) || error.status !== 503 || error.code) throw error;
      // Wallet perp owner hints use a top-level cell_url on an uncoded 503.
      const hint = error.body as { cell_url?: unknown; error_details?: unknown } | null;
      const origin = hint?.cell_url;
      if (hint?.error_details !== undefined || typeof origin !== "string" || origin === this.baseOrigin ||
          !this.trustedCellOrigins.has(origin)) throw error;
      return this.regionalClient(origin).callerRequest<T>(wallet, "GET", path, request, !this.apiKeyMode);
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

  private signalFor(opts?: CallOptions): AbortSignal | undefined {
    return opts?.signal ?? this.defaultSignal;
  }

  startAction<R = unknown>(wallet: string, action: Action, opts: CallOptions = {}): Promise<Step<R>> {
    rejectSnakeCaseActionFields(action);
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
    const step = await this.startAction<R>(wallet, action, opts);
    if (action.type === "comboQuote" && step.type !== "comboQuote") {
      throw new ActionFailedError({ ...step, error: "the server returned a different action for the combo quote" });
    }
    return this.resumeAction(step, opts);
  }

  /** Continue a prepared action. Supply the originally reviewed step to detect any plan changes. */
  async resumeAction<R = unknown>(initial: Step<R>, opts: RunActionOptions = {}): Promise<R> {
    const signal = this.signalFor(opts);
    const deadline = Date.now() + this.timeoutMs;
    let step = initial;
    const read = async () => {
      const current = step;
      try {
        const reply = await beforeActionDeadline(current, deadline, signal, (requestSignal) =>
          retryTransient(() => this.getAction<R>(current.id, { signal: requestSignal }), deadline, this.pollIntervalMs, requestSignal));
        return checkedActionReply(current, reply);
      } catch (cause) {
        signal?.throwIfAborted();
        const code = unknownOutcomeCode(current);
        if (!code || cause instanceof ActionFailedError) throw cause;
        throw new ActionFailedError({ ...current, error: "could not read the action while reconciling", errorCode: code }, { cause });
      }
    };
    const routed = initial.type === "routed_order";
    let plan = initial.route && JSON.stringify(initial.route);
    let approved = false;
    // An answer that got no clean reply, re-sent instead of prompting the wallet again if the same request is still open.
    let retry: { request: string; answer: ActionAnswer } | undefined;
    let busy = 0;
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
          if (routed && (plan || opts.approveRoute)) {
            if (!step.route || (plan && JSON.stringify(step.route) !== plan)) throw new ActionFailedError({ ...step, error: "the routed plan changed" });
            plan ??= JSON.stringify(step.route);
            if (!approved && opts.approveRoute) {
              if (!(await opts.approveRoute(structuredClone(step.route)))) throw new ActionFailedError({ ...step, error: "the routed plan was declined" });
              approved = true;
              signal?.throwIfAborted();
            }
          }
          if (!step.request) throw new ActionFailedError({ ...step, error: "step has no signing request" });
          const key = JSON.stringify(step.request);
          let answer = retry?.request === key ? retry.answer : undefined;
          retry = undefined;
          if (!answer) {
            this.onStep?.(step);
            const open = step;
            answer = this.sponsor && sendsTransactions(open.request!.method)
              ? await this.sponsored(open, this.sponsor, signal)
              : await onChain(this.provider, open.chainId, () => this.answer(open, signal), signal, { signatureOnly: signsOnly(open.request!.method) });
          }
          try {
            const id = step.id;
            const reply = await beforeActionDeadline(step, deadline, signal, (requestSignal) =>
              this.answerAction<R>(id, answer, { signal: requestSignal }));
            step = checkedActionReply(step, reply);
            busy = 0;
          } catch (e) {
            // Another request holds the action, or the answer may have landed unseen: read it and carry on from where it is.
            const answerUnknown = e instanceof TypeError || (e instanceof KairosError && e.outcomeUnknown);
            if (!(isBusy(e) || isTransient(e) || answerUnknown)) throw e;
            signal?.throwIfAborted();
            if (++busy > MAX_BUSY_RETRIES) {
              const code = answerUnknown && unknownOutcomeCode(step);
              if (code) {
                throw new ActionFailedError({ ...step, error: "could not confirm the action after sending its answer", errorCode: code }, { cause: e });
              }
              throw e;
            }
            retry = { request: key, answer };
            await sleep(Math.max(0, Math.min(this.pollIntervalMs, 1000, deadline - Date.now())), signal);
            step = await read();
          }
          break;
        }
        case "working": {
          const now = Date.now();
          if (now >= deadline) throw actionTimeout(step);
          const wait = step.holdUntilMs && step.holdUntilMs > now ? Math.max(MIN_HOLD_WAIT_MS, step.holdUntilMs - now) : this.pollIntervalMs;
          await sleep(Math.min(wait, deadline - now), signal);
          step = await read();
          break;
        }
        default:
          throw new ActionFailedError({ ...step, error: `unexpected step status ${String(step.status)}` });
      }
    }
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

const SNAKE_CASE_ACTION_FIELDS = [
  "client_order_id", "time_in_force", "post_only", "expires_at", "order_ids", "venue_order_ids",
  "max_price", "min_proceeds", "slippage_cents", "market_id", "order_type",
];

function rejectSnakeCaseActionFields(input: object): void {
  for (const field of SNAKE_CASE_ACTION_FIELDS) {
    if (Object.hasOwn(input, field)) {
      throw new TypeError(`Unsupported wallet action field ${field}. Use the action's camelCase schema.`);
    }
  }
}

function routedAction(order: RoutedOrderInput): Extract<Action, { type: "routedOrder" }> {
  const { market, size, maxPrice, ...rest } = order;
  const limit = maxPrice === undefined ? {} : { maxPrice: String(maxPrice) };
  return { type: "routedOrder", market: marketRef(market), ...rest, size: String(size), ...limit };
}

function isBusy(e: unknown): boolean {
  return e instanceof KairosError && e.status === 409 && /busy/i.test(e.message);
}

// A working order or cancel may still land after the client stops waiting.
function unknownOutcomeCode(step: Step): ActionErrorCode | undefined {
  if (step.type === "order" || step.type === "routed_order" || step.type === "combo") return "ORDER_OUTCOME_UNKNOWN";
  if (step.type === "cancel") return "CANCEL_OUTCOME_UNKNOWN";
  return undefined;
}

function checkedActionReply<R>(current: Step<R>, reply: Step<R>): Step<R> {
  if (!["needs_signature", "working", "done", "failed"].includes(reply?.status)) {
    throw new TypeError("invalid action acknowledgement");
  }
  if (unknownOutcomeCode(current) && (reply.id !== current.id || reply.type !== current.type)) {
    throw new TypeError("action acknowledgement changed identity");
  }
  return reply;
}

function actionTimeout(step: Step): ActionFailedError {
  return new ActionFailedError({ ...step, error: "timed out waiting for the action", errorCode: unknownOutcomeCode(step) ?? step.errorCode });
}

async function beforeActionDeadline<T>(step: Step, deadline: number, signal: AbortSignal | undefined, send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw actionTimeout(step);
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(actionTimeout(step)), remaining);
  try {
    return await raceSignal(send(controller.signal), controller.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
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

function authHeaders(c: WalletCredentials): Record<string, string> {
  return { authorization: `SIWE ${c.token}` };
}
