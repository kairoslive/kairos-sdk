// Trade plans (/v3/trade-plans): one buy or sell, signed up front in one batch with a fee ceiling and deadlines.
// When the venue account is short, a plan can first bridge exactly the shortfall from another balance of the wallet's.

import {
  SafetyCheckError,
  WaitTimeoutError,
  canonicalDecimal,
  canonicalJson,
  canonicalRaw,
  exactUnits,
  idempotencyKey,
  lowerAddress,
  marketRef,
  onChain,
  randomClientOrderId,
  requestHash,
  retryTransient,
  rfc3339,
  sameHex,
  sameRequest,
  secondsFromNow,
  signWith,
  sleep,
  typedDataRequest,
  typedDoc,
  uintValue,
  units,
  unixSeconds,
  valueHash,
  type CallOptions,
  type Eip1193Request,
  type MarketRef,
  type TypedDoc,
} from "./common.ts";
import { BNB_USDT, BridgeCheck, HYPERCORE_USDC, depositWalletsOf, type ApproveDeposit, type BridgeDeposit, type Refuse } from "./bridge-checks.ts";
import { CONTRACT_DOMAIN as EIP712_DOMAIN, sameTypes, type TypeTable } from "./typed-data.ts";
import type { RoutePlan, Side, TimeInForce, Venue, WalletContext } from "./wallets.ts";

/** Kalshi has no trade plans. */
type PlanVenue = Exclude<Venue, "kalshi">;
import {
  CTF_EXCHANGE_V2_LOWER,
  EXCHANGE_V3_LOWER,
  NEG_RISK_CTF_EXCHANGE_V2_LOWER,
  PUSD_LOWER,
} from "./signing/polymarket-contracts.generated.ts";

/** `needs_wallet_action` and `refunded` are reserved: the server does not send them today. */
export type TradePlanStatus =
  | "needs_signatures"
  | "ready_to_execute"
  | "needs_wallet_action"
  | "funding_pending"
  | "trade_pending"
  | "reconciling"
  | "completed"
  | "expired"
  | "failed"
  | "funded_trade_failed"
  | "funded_trade_expired"
  | "refunded";

/** The order as the plan will place it. Prices 0–1 and sizes in shares, as canonical decimal strings. */
export interface TradePlanOrder {
  /** `venue:market_id`. */
  market: string;
  outcome: string;
  side: Side;
  price: string;
  size: string;
  timeInForce: TimeInForce;
  postOnly: boolean;
  clientOrderId: string;
  /** RFC 3339; GTD only. */
  expiresAt?: string;
}

/**
 * Bridge the shortfall from this source. Raw amounts are integer strings in the source token's base units.
 * `run` takes USDC on Polygon or Arbitrum. A routed buy takes pUSD on Polygon (from the wallet's Polymarket deposit
 * wallet), USDC.e on Tempo, Hyperliquid spot USDC, or USDT on BNB Chain (which the wallet sends itself).
 */
export interface TradePlanFundingInput {
  /** Decimal chain id: `"137"` Polygon, `"42161"` Arbitrum, `"4217"` Tempo, `"56"` BNB Chain, `"1337"` Hyperliquid spot. */
  sourceChainId: string;
  /** The token's contract on that chain (on `"1337"`, Hyperliquid's USDC token id). */
  sourceToken: string;
  /** The most the source may be debited, bridge fees included. */
  maxAmountRaw: string;
  /** Default `"0"`: funding is gasless. */
  maxGasCostRaw?: string;
  /** 0–10000. */
  slippageBps: number;
}

export interface TradePlanInput {
  /** The wallet that signs and owns the plan. */
  wallet: string;
  order: {
    /** A venue market ref, or market metadata to also pin the selected outcome's token. */
    market: string | (Omit<Exclude<MarketRef, string>, "condition_id"> & {
      condition_id?: string | null;
      outcomes?: readonly { outcome: string; normalized_outcome?: string; token_id: string }[];
    });
    outcome: string;
    /** Defaults to buy. Sell plans are available on Polymarket and Predict.fun. */
    side?: Side;
    /** 0–1, canonical: `"0.5"`, not `"0.50"`. */
    price: string | number;
    /** Shares, canonical, matching the venue's share lot. */
    size: string | number;
    /** Default `GTC`. Hyperliquid takes `GTC`, `FAK` or `IOC`. */
    timeInForce?: TimeInForce;
    /** GTC or GTD only. Default false. */
    postOnly?: boolean;
    /** Default: a random `0x` + 32 hex id. Unique per wallet and venue. */
    clientOrderId?: string;
    /** GTD only: a `Date`, unix seconds, or RFC 3339 with whole seconds. Must be after `tradeSubmitBefore`. */
    expiresAt?: Date | number | string;
  };
  /** Buys only. Omit when the collateral is already at the venue. */
  funding?: TradePlanFundingInput | null;
  /** Who submits the funding permits. The SDK's `run` supports only `"kairos"` (the default). */
  submission?: { funding?: "kairos" | "client"; trade?: "kairos" };
  /** Default `single_batch`. */
  interactionMode?: "single_batch" | "allow_followup";
  /** The last moment Kairos may place the trade: at most 5 minutes out. Default: now + 240 s. */
  tradeSubmitBefore?: Date | number | string;
  /** Confirmed merge or redeem intents whose pUSD credit this buy may count on (a split spends pUSD, so it cannot). Polymarket only. */
  ctfDependencies?: string[];
}

export type Collateral =
  | { kind: "evm"; chainId: string; token: string }
  | { kind: "hypercore"; environment: "mainnet" | "testnet"; ledger: "spot"; token: "USDC" };

export type FeeShape =
  | { model: "flat"; bps: number }
  | { model: "curve"; points: { price: string; feeBps: number }[] }
  | { model: "parabolic"; edgeBps: number; centerBps: number };

/** Your fee on this plan, as signed by the wallet. */
export interface PartnerFeeTerms {
  scheduleId: string;
  /** The highest rate either shape reaches. */
  maxBps: number;
  maker: FeeShape;
  taker: FeeShape;
}

/** Cost and fee bounds in collateral base units. */
export interface TradeBudget {
  collateral: Collateral;
  decimals: number;
  /** Buy collateral before fees, or maximum gross sell proceeds (one unit per share). */
  notionalRaw: string;
  /** Gross proceeds at the sell limit price. Absent for buys. */
  minProceedsRaw?: string;
  /** Platform fee bound, plus the venue fee bound for buys. */
  maxCollateralFeeRaw: string;
  /** Kairos and partner fee ceiling together, at most 1000 (10%). */
  maxPlatformFeeBps: number;
  /** Most collateral the buy can debit, or "0" for sells. */
  maxDebitRaw: string;
  /** What the venue account could already spend when the plan was prepared. */
  existingSpendableRaw: string;
  partnerFee?: PartnerFeeTerms;
}

export interface FundingPlan {
  sourceChainId: string;
  sourceToken: string;
  sourceDecimals: number;
  quoteId: string;
  providerRequestId: string;
  /** What the source is debited, fees included. */
  amountInRaw: string;
  maxGasCostRaw: string;
  destination: Collateral;
  destinationDecimals: number;
  /** Equals the plan's `tradingWallet`. */
  recipient: string;
  /** Where a failed bridge refunds: the wallet, or its Polymarket deposit wallet when that paid. */
  refundRecipient: string;
  requiredArrivalRaw: string;
  minimumArrivalRaw: string;
  expectedArrivalRaw: string;
  quoteExpiresAt: string;
  fundingSubmitBefore: string;
  maxAmountRaw: string;
  slippageBps: number;
}

/** One thing the wallet signs. Sign `request` on `chainId` and answer with `requestId: id`. */
export interface TradePlanWalletRequest {
  /** `plan`, `trade`, or the bridge's own step such as `funding-1`; a second source's steps start with `second-`. */
  id: string;
  purpose: "plan" | "trade" | "funding" | "second_funding";
  kind: "signature" | "transaction";
  signer: string;
  chainId: string | null;
  request: Eip1193Request;
  requestHash: string;
  collectAfter: string[];
  executeAfter: string[];
  /** Client-owned funding only: where you post the signed permit yourself. */
  externalSubmission?: { endpoint: string; method: "POST"; kind: string; requestId: string; api: string };
  status: "ready" | "accepted" | "confirmed" | "blocked" | "submitted" | "unknown" | "failed";
  /** True when it can be signed now. */
  actionable: boolean;
}

export interface TradePlanExecution {
  committed: boolean;
  phase: "collecting" | "funding" | "trade" | "finished";
  fundingStatus: "not_required" | "not_started" | "pending" | "awaiting_client" | "unknown" | "confirmed" | "failed" | "refunded";
  /** `accepted`: a resting order is on the venue, or an immediate one filled at least partly. */
  tradeStatus: "not_started" | "pending" | "unknown" | "accepted" | "failed" | "expired" | (string & {});
  movementId?: string;
  /** The same for `secondFunding`. */
  secondMovementId?: string;
  /** The Kairos order id once placed. */
  orderId?: string;
  venueOrderId?: string;
  venueOrderStatus?: string;
  /** Once matching is final: net shares delivered (after a venue fee taken in shares), what they cost, and the average price. */
  filledSize?: string;
  filledNotional?: string;
  avgPrice?: string;
  confirmedArrivalRaw?: string;
  secondArrivalRaw?: string;
  refundedAmountRaw?: string;
}

/** `OUTCOME_UNKNOWN` is still being checked: keep reading. The rest are final. `NO_MATCH`: an immediate order filled nothing. */
export type TradePlanErrorCode =
  | "OUTCOME_UNKNOWN"
  | "PLAN_EXPIRED"
  | "TRADE_EXPIRED"
  | "FUNDING_EXPIRED"
  | "FUNDING_SHORTFALL"
  | "COLLATERAL_CHANGED"
  | "VENUE_REJECTED"
  | "NO_MATCH"
  | "PREFLIGHT_REFUSED"
  | "NATIVE_NOT_DISPATCHED"
  | (string & {});

export interface TradePlanError {
  code: TradePlanErrorCode;
  message: string;
  stepId?: string;
  /** `reconcile` (keep reading) or `inspect_funds` (it ended; check where the collateral is). */
  nextAction: string;
}

export interface CtfDependency {
  intent: { intentId: string; intentHash: string; account: string; chainId: string; effects: unknown[] };
  anticipatedCreditRaw: string;
}

export interface TradePlan {
  contractVersion: 1;
  id: string;
  planHash: string;
  /** Grows by one on every change. */
  revision: string;
  wallet: string;
  ctfDependencies?: CtfDependency[];
  partnerId: string;
  /** The deployment the plan is bound to. */
  audience: string;
  interactionMode: "single_batch" | "allow_followup";
  submission: { funding: "kairos" | "client"; trade: "kairos"; gas?: "wallet" | "sponsored" };
  status: TradePlanStatus;
  venue: PlanVenue;
  /** Opaque signed identifier. */
  tradeExecutionRegion: string;
  /** The order as it will be placed; check it before signing (`run` does). */
  order: TradePlanOrder;
  /** Where the collateral must be. */
  tradingWallet: string;
  tradePayloadDigest: string;
  tradeBudget: TradeBudget;
  funding: FundingPlan | null;
  /** A second source bridging alongside `funding`, on routed buys only. The order is placed once both have arrived. */
  secondFunding?: FundingPlan | null;
  createdAt: string;
  /** Answer and execute before this. */
  executeBefore: string;
  tradeSubmitBefore: string;
  requests: TradePlanWalletRequest[];
  execution: TradePlanExecution;
  error: TradePlanError | null;
}

export type TradePlanAnswer = { kind: "signature"; requestId: string; signature: string };

/** Client-owned funding: tells Kairos a permit was posted. A hint only; it cannot confirm funding. */
export interface TradePlanReport {
  requestId: string;
  requestHash: string;
  providerRequestId: string;
}

export interface TradePlanWaitOptions extends CallOptions {
  /** Default: the client's `timeoutMs`. */
  timeoutMs?: number;
  /** Default: the client's `pollIntervalMs`. */
  pollIntervalMs?: number;
}

export interface SignTradePlanOptions extends TradePlanWaitOptions {
  /** Refuse to sign when the plan could debit more collateral than this (base units). */
  maxDebitRaw?: string | bigint;
  /** Pin the ERC-1155 outcome token when supplying a string market reference. */
  outcomeTokenId?: string | bigint;
  /** Called before each signature, e.g. to explain it in your UI. */
  onSign?: (request: TradePlanWalletRequest, plan: TradePlan) => void;
  /** Needed for a plan funded from pUSD: its bridge names a single-use address the SDK cannot verify. Without it the plan is refused. */
  approveDeposit?: ApproveDeposit;
}

export interface RunTradePlanOptions extends SignTradePlanOptions {
  /** Default: a random UUID. Reuse it to resume the same plan after a crash. */
  idempotencyKey?: string;
}

/** What a prepared plan must match before `runPrepared` signs it: the order and every balance the user agreed to spend. */
export interface ApprovedTradePlan {
  wallet: string;
  /** A leg of the approved route fits as it is. Its `clientOrderId` is checked only when given. */
  order: Omit<TradePlanInput["order"], "clientOrderId" | "timeInForce" | "expiresAt"> & {
    clientOrderId?: string | null;
    timeInForce?: TimeInForce | (string & {});
    expiresAt?: Date | number | string | null;
  };
  /** Each source the plan may bridge from, with its caps. A plan may use fewer, never another or the same one twice. */
  funding?: TradePlanFundingInput | readonly TradePlanFundingInput[] | null;
  /** The latest trade deadline agreed to: what the plan was prepared with. */
  tradeSubmitBefore: Date | number | string;
  ctfDependencies?: string[];
}

/** A buy split across venues, each leg bridged from whichever of the `funding` balances suits it. */
export interface RoutedTradePlanInput {
  wallet: string;
  market: MarketRef;
  outcome: string;
  /** Shares in total, across venues. */
  size: string | number;
  /** Most a share may cost, fees included (0–1). This or `limitPrice` is required. */
  maxPrice?: string | number;
  /** Worst price an order may carry, before fees (0–1). Required for GTC and GTD. */
  limitPrice?: string | number;
  /** Default `FAK`. GTC or GTD rests what does not fill at once. */
  timeInForce?: "FAK" | "IOC" | "GTC" | "GTD";
  /** GTC or GTD only: rest on one venue without crossing. */
  postOnly?: boolean;
  /** Unix seconds; GTD only. Must be after `tradeSubmitBefore`. */
  expiresAt?: number;
  /** 1–99. */
  slippageCents?: number;
  /** One balance, or up to four on different venues. */
  funding: TradePlanFundingInput | readonly TradePlanFundingInput[];
  /** The last moment Kairos may place a trade: at most 5 minutes out. Default: now + 240 s. */
  tradeSubmitBefore?: Date | number | string;
}

/** One leg of a routed plan: its plan, or why there is none yet. */
export interface RoutedTradePlanLeg {
  index: number;
  plan?: TradePlan;
  /** `waiting_for_prior_funding`: prepare again with the same input and key once the leg before it is funded. */
  status?: "waiting_for_prior_funding" | "expired" | "prepare_error";
  httpStatus?: number;
  error?: { error: string; code?: string; [key: string]: unknown };
}

export interface RoutedTradePlans {
  routeId: string;
  /** Fixed by the first call: `route.legs[i]` is what `legs[i].plan` places. */
  route: RoutePlan;
  legs: RoutedTradePlanLeg[];
}

const TERMINAL: ReadonlySet<TradePlanStatus> = new Set(["completed", "expired", "failed", "funded_trade_failed", "funded_trade_expired", "refunded"]);

/** True when the plan will not change again. */
export function isTradePlanFinal(plan: Pick<TradePlan, "status">): boolean {
  return TERMINAL.has(plan.status);
}

/**
 * The wallet must be set up on the venue first (`wallet.setup`).
 * Requests carry the wallet's login token (partner id) or your API key, which must own the wallet.
 */
export class TradePlansClient {
  private readonly ctx: WalletContext;

  constructor(ctx: WalletContext) {
    this.ctx = ctx;
  }

  /** Prepare a plan for the wallet to sign. The same `idempotencyKey` and input return the same plan. */
  async prepare(input: TradePlanInput, opts: { idempotencyKey?: string } & CallOptions = {}): Promise<TradePlan> {
    return this.send(prepareBody(input), opts.idempotencyKey ?? idempotencyKey(), opts);
  }

  /**
   * Prepare a buy split across venues, bridging from the balances in `funding`. Nothing is signed: show `route`, then
   * give each leg's plan to `runPrepared` with the matching `route.legs` entry. The same input and `idempotencyKey`
   * return the same route with the legs' current plans, so set `tradeSubmitBefore` too when you mean to call it again.
   * Always needs the wallet's login, with an API key too. A Tempo source may first throw `TempoApprovalRequiredError`.
   */
  async prepareRouted(input: RoutedTradePlanInput, opts: { idempotencyKey?: string } & CallOptions = {}): Promise<RoutedTradePlans> {
    const { wallet, market, funding, size, maxPrice, limitPrice, tradeSubmitBefore, ...rest } = input;
    if (maxPrice === undefined && limitPrice === undefined) throw new Error("maxPrice or limitPrice is required");
    const body = {
      ...rest,
      wallet: lowerAddress(wallet, "wallet"),
      market: marketRef(market),
      size: canonicalDecimal(size, "size"),
      ...(maxPrice !== undefined ? { maxPrice: canonicalDecimal(maxPrice, "maxPrice") } : {}),
      ...(limitPrice !== undefined ? { limitPrice: canonicalDecimal(limitPrice, "limitPrice") } : {}),
      funding: fundingWire(funding),
      tradeSubmitBefore: tradeSubmitBefore !== undefined ? rfc3339(tradeSubmitBefore) : secondsFromNow(240),
    };
    const headers = { "idempotency-key": checkedKey(opts.idempotencyKey ?? idempotencyKey()) };
    return this.ctx.loginRequest<RoutedTradePlans>(body.wallet, "POST", "/v3/trade-plans/routed", { body, headers, signal: opts.signal });
  }

  get(id: string, wallet: string, opts: CallOptions = {}): Promise<TradePlan> {
    return this.ctx.request<TradePlan>(lowerAddress(wallet, "wallet"), "GET", planPath(id), { signal: opts.signal });
  }

  /** Send signatures; they can come in several batches. `wallet` picks the login token. */
  answer(id: string, wallet: string, planHash: string, answers: TradePlanAnswer[], opts: CallOptions = {}): Promise<TradePlan> {
    return this.post(id, wallet, "answers", { planHash, answers }, opts);
  }

  /** Commit the plan, with any signatures not sent yet. Kairos then funds (if needed) and places the trade. */
  execute(id: string, wallet: string, planHash: string, answers: TradePlanAnswer[] = [], opts: CallOptions = {}): Promise<TradePlan> {
    return this.post(id, wallet, "execute", { planHash, answers }, opts);
  }

  /** Client-owned funding only: report the permits you posted yourself. */
  report(id: string, wallet: string, planHash: string, reports: TradePlanReport[], opts: CallOptions = {}): Promise<TradePlan> {
    return this.post(id, wallet, "reports", { planHash, reports }, opts);
  }

  /**
   * Read the plan until it is final. `completed` means a resting order is on the venue (not that it filled), or an
   * immediate one filled at least partly: see `execution.filledSize`.
   */
  async wait(id: string, wallet: string, opts: TradePlanWaitOptions = {}, last?: TradePlan): Promise<TradePlan> {
    const signal = this.ctx.signal(opts);
    const interval = opts.pollIntervalMs ?? this.ctx.pollIntervalMs;
    const deadline = Date.now() + (opts.timeoutMs ?? this.ctx.timeoutMs);
    const read = () => retryTransient(() => this.get(id, wallet, { signal }), deadline, interval, signal);
    let plan = last ?? (await read());
    while (!TERMINAL.has(plan.status)) {
      // Unsigned or uncommitted plans do not move on their own.
      if (!plan.execution.committed && plan.status !== "needs_wallet_action") {
        if (Date.parse(plan.executeBefore) > Date.now()) return plan;
      }
      if (Date.now() >= deadline) throw new WaitTimeoutError(`trade plan ${id} is still ${plan.status}; read it, never repeat the order`, plan);
      await sleep(interval, signal);
      plan = await read();
    }
    return plan;
  }

  /**
   * Prepare, check, sign, execute and wait. Before anything is signed it refuses (with `SafetyCheckError`) a plan whose
   * wallet, order, funding, deadlines or budget differ from the request, beyond what the server may rewrite: the outcome's
   * canonical name (on Hyperliquid, its coin), Predict.fun GTC becoming GTD bounded by the venue session, and the size of an
   * immediate Polymarket buy, cut to the most shares that cost whole cents (`plan.order.size` has what was ordered).
   * Client-owned funding is refused; use `prepare`/`answer`/`report` for it. Returns the final plan: check `status`.
   */
  async run(input: TradePlanInput, opts: RunTradePlanOptions = {}): Promise<TradePlan> {
    if ((input.submission?.funding ?? "kairos") !== "kairos") {
      throw new Error("run supports Kairos-submitted funding only; sign and post client-owned permits yourself");
    }
    const body = prepareBody(input);
    const tokenId = expectedOutcomeToken(input.order, body.order, opts.outcomeTokenId);
    const plan = await this.send(body, opts.idempotencyKey ?? idempotencyKey(), { signal: this.ctx.signal(opts) });
    return this.finish(plan, { ...body, funding: body.funding ? [body.funding] : [] }, tokenId, opts);
  }

  /**
   * Check, sign, execute and wait for a plan prepared elsewhere, such as a leg of `prepareRouted`. The plan is held to
   * `approved` as strictly as `run` holds one to its input, and a second funding source to the same checks as the first.
   * A plan the wallet funds with its own transactions (USDT on BNB Chain) is refused; use `answer`/`execute`/`report`.
   */
  async runPrepared(plan: TradePlan, approved: ApprovedTradePlan, opts: SignTradePlanOptions = {}): Promise<TradePlan> {
    const { clientOrderId, expiresAt, timeInForce, ...order } = approved.order;
    const terms = orderTerms({
      ...order,
      timeInForce: timeInForce as TimeInForce | undefined,
      clientOrderId: clientOrderId ?? undefined,
      expiresAt: expiresAt ?? undefined,
    });
    const tokenId = expectedOutcomeToken(order, terms, opts.outcomeTokenId);
    const body: ApprovedTerms = {
      wallet: lowerAddress(approved.wallet, "wallet"),
      order: clientOrderId ? terms : { ...terms, clientOrderId: undefined },
      funding: fundingList(approved.funding).map(fundingBody),
      tradeSubmitBefore: rfc3339(approved.tradeSubmitBefore),
      ctfDependencies: approved.ctfDependencies,
    };
    return this.finish(plan, body, tokenId, opts);
  }

  private async finish(plan: TradePlan, approved: ApprovedTerms, tokenId: bigint | undefined, opts: SignTradePlanOptions): Promise<TradePlan> {
    const signal = this.ctx.signal(opts);
    const { wallet } = approved;
    if (TERMINAL.has(plan.status)) return plan;
    if (plan.execution.committed) return this.wait(plan.id, wallet, opts, plan);
    for (const deposit of checkPrepared(plan, approved, opts, tokenId)) {
      if (!(await opts.approveDeposit?.(deposit))) {
        throw new SafetyCheckError(`refusing to sign trade plan ${plan.id}: it pays ${deposit.to}, an address only the bridge can vouch for; pass approveDeposit to allow it`, plan);
      }
    }

    const answers: TradePlanAnswer[] = [];
    for (const req of plan.requests) {
      if (!req.actionable || req.status !== "ready") continue;
      if (req.kind !== "signature") throw new SafetyCheckError(`plan request ${req.id} asks for a ${req.kind}`, plan);
      opts.onSign?.(req, plan);
      const signature = await onChain(this.ctx.provider, req.chainId, () => signWith(this.ctx.provider, req.request), signal, { signatureOnly: true });
      answers.push({ kind: "signature", requestId: req.id, signature });
    }
    // Execute is idempotent, so a reply lost in transit is safe to ask for again.
    const deadline = Math.min(Date.now() + (opts.timeoutMs ?? this.ctx.timeoutMs), Date.parse(plan.executeBefore) + 60_000);
    const { id, planHash } = plan;
    const executed = await retryTransient(() => this.execute(id, wallet, planHash, answers, { signal }), deadline, opts.pollIntervalMs ?? this.ctx.pollIntervalMs, signal);
    return this.wait(id, wallet, opts, executed);
  }

  private send(body: PrepareBody, key: string, opts: CallOptions): Promise<TradePlan> {
    return this.ctx.request<TradePlan>(body.wallet, "POST", "/v3/trade-plans", { body, headers: { "idempotency-key": checkedKey(key) }, signal: opts.signal });
  }

  private post(id: string, wallet: string, op: string, body: unknown, opts: CallOptions): Promise<TradePlan> {
    return this.ctx.request<TradePlan>(lowerAddress(wallet, "wallet"), "POST", `${planPath(id)}/${op}`, { body, signal: opts.signal });
  }
}

interface PrepareBody {
  wallet: string;
  interactionMode: "single_batch" | "allow_followup";
  submission: { funding: "kairos" | "client"; trade: "kairos" };
  order: TradePlanOrder;
  funding: Required<TradePlanFundingInput> | null;
  tradeSubmitBefore: string;
  ctfDependencies?: string[];
}

/** What the caller agreed to, whatever prepared the plan. */
interface ApprovedTerms {
  wallet: string;
  order: Omit<TradePlanOrder, "clientOrderId"> & { clientOrderId?: string };
  funding: readonly Required<TradePlanFundingInput>[];
  tradeSubmitBefore: string;
  ctfDependencies?: string[];
}

function checkedKey(key: string): string {
  if (!/^[\x21-\x7e]{1,128}$/.test(key)) throw new Error("idempotencyKey must be 1–128 visible ASCII characters");
  return key;
}

function fundingList(funding: TradePlanFundingInput | readonly TradePlanFundingInput[] | null | undefined): readonly TradePlanFundingInput[] {
  if (!funding) return [];
  return Array.isArray(funding) ? funding : [funding as TradePlanFundingInput];
}

function fundingBody(f: TradePlanFundingInput): Required<TradePlanFundingInput> {
  const hyperCore = f.sourceChainId === "1337";
  if (hyperCore && !sameHex(f.sourceToken, HYPERCORE_USDC)) throw new Error("funding.sourceToken must be Hyperliquid's USDC token id");
  return {
    sourceChainId: canonicalRaw(f.sourceChainId, "funding.sourceChainId", { positive: true }),
    sourceToken: hyperCore ? HYPERCORE_USDC : lowerAddress(f.sourceToken, "funding.sourceToken"),
    maxAmountRaw: canonicalRaw(f.maxAmountRaw, "funding.maxAmountRaw", { positive: true }),
    maxGasCostRaw: canonicalRaw(f.maxGasCostRaw ?? "0", "funding.maxGasCostRaw"),
    slippageBps: checkBps(f.slippageBps),
  };
}

/** One or several sources as the routed endpoints take them. */
export function fundingWire(funding: TradePlanFundingInput | readonly TradePlanFundingInput[]): Required<TradePlanFundingInput> | Required<TradePlanFundingInput>[] {
  const sources = fundingList(funding).map(fundingBody);
  if (!sources.length) throw new Error("funding needs at least one source");
  return sources.length === 1 ? sources[0] : sources;
}

/** The order as it goes on the wire, with the server's value rules checked here so mistakes fail before a round trip. */
function orderTerms(o: TradePlanInput["order"]): TradePlanOrder {
  const side = o.side ?? "buy";
  if (side !== "buy" && side !== "sell") throw new Error("side must be buy or sell");
  const market = typeof o.market === "string"
    ? o.market
    : marketRef({ ...o.market, condition_id: o.market.condition_id ?? undefined });
  const price = canonicalDecimal(o.price, "price");
  if (!price.startsWith("0.")) throw new Error("price must be between 0 and 1");
  const timeInForce = o.timeInForce ?? "GTC";
  const postOnly = o.postOnly ?? false;
  if (postOnly && timeInForce !== "GTC" && timeInForce !== "GTD") throw new Error("postOnly needs timeInForce GTC or GTD");
  if ((timeInForce === "GTD") !== (o.expiresAt !== undefined)) throw new Error("expiresAt is required with GTD and only with GTD");
  const clientOrderId = o.clientOrderId ?? randomClientOrderId();
  if (!/^[\x21-\x7e]{1,128}$/.test(clientOrderId)) throw new Error("clientOrderId must be 1–128 visible ASCII characters");
  return {
    market: side === "sell" && !market.includes(":") ? `polymarket:${market}` : market,
    outcome: o.outcome,
    side,
    price,
    size: canonicalDecimal(o.size, "size"),
    timeInForce,
    postOnly,
    clientOrderId,
    ...(o.expiresAt !== undefined ? { expiresAt: rfc3339(o.expiresAt) } : {}),
  };
}

/** The wire body. */
function prepareBody(input: TradePlanInput): PrepareBody {
  const order = orderTerms(input.order);
  if (order.side === "sell") validateSellInput(order, input);
  const funding = input.funding ? fundingBody(input.funding) : null;
  return {
    wallet: lowerAddress(input.wallet, "wallet"),
    interactionMode: input.interactionMode ?? "single_batch",
    submission: { funding: input.submission?.funding ?? "kairos", trade: "kairos" },
    order,
    funding,
    tradeSubmitBefore: input.tradeSubmitBefore !== undefined ? rfc3339(input.tradeSubmitBefore) : secondsFromNow(240),
    ...(input.ctfDependencies?.length ? { ctfDependencies: input.ctfDependencies } : {}),
  };
}

function validateSellInput(order: TradePlanOrder, input: TradePlanInput): void {
  const venue = order.market.split(":")[0];
  if (!isSellVenue(venue)) throw new Error("sell plans are available only on Polymarket and Predict.fun");
  if (input.funding || input.ctfDependencies?.length) throw new Error("sell plans do not accept funding or on-chain prerequisites");
  const pattern = venue === "polymarket" ? /^polymarket:0x[0-9a-fA-F]{64}$/ : /^predictfun:[0-9]{1,20}$/;
  if (!pattern.test(order.market)) throw new Error("sell plan market must use a Polymarket condition id or Predict.fun market id");
  const decimals = SHARE_DECIMALS[venue];
  if (exactUnits(order.size, decimals) === undefined) throw new Error("sell size must align with the venue share precision");
  if (exactUnits(mulDecimal(order.price, order.size), decimals) === undefined) {
    throw new Error("sell size times price must align with the venue collateral precision");
  }
}

function checkBps(bps: number): number {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new Error("funding.slippageBps must be an integer 0–10000");
  return bps;
}

/** The plan hash the server signs over: the plan without its live fields, requests reduced to their pinned parts. */
export function tradePlanHash(plan: TradePlan): string {
  const { planHash: _h, revision: _r, status: _s, execution: _e, error: _x, requests, ...pinned } = plan;
  const reqs = requests
    .filter((r) => r.purpose !== "plan")
    .map((r) => ({
      id: r.id,
      purpose: r.purpose,
      kind: r.kind,
      signer: r.signer,
      chainId: r.chainId ?? null,
      requestHash: r.requestHash,
      collectAfter: r.collectAfter,
      executeAfter: r.executeAfter,
      ...(r.externalSubmission ? { externalSubmission: r.externalSubmission } : {}),
    }));
  return valueHash({ ...pinned, requests: reqs });
}

/** The plan authorization the server asks the wallet to sign, rebuilt from the plan. */
export function tradePlanAuthorization(plan: TradePlan, chainId: bigint): Eip1193Request {
  const field = (name: string, type: string) => ({ name, type });
  return typedDataRequest(plan.wallet, {
    domain: { name: "KairosTradePlan", version: "1", chainId: Number(chainId) },
    primaryType: "TradePlan",
    types: {
      EIP712Domain: [field("name", "string"), field("version", "string"), field("chainId", "uint256")],
      TradePlan: [
        field("wallet", "address"),
        field("partnerId", "string"),
        field("audience", "string"),
        field("planId", "string"),
        field("planHash", "bytes32"),
        field("executeBefore", "uint256"),
        field("tradeSubmitBefore", "uint256"),
      ],
    },
    message: {
      wallet: plan.wallet,
      partnerId: plan.partnerId,
      audience: plan.audience,
      planId: plan.id,
      planHash: plan.planHash,
      executeBefore: unixSeconds(plan.executeBefore),
      tradeSubmitBefore: unixSeconds(plan.tradeSubmitBefore),
    },
  });
}

const PLAN_PURPOSES = new Set(["plan", "trade", "funding", "second_funding"]);
const VENUE_CHAINS: Record<PlanVenue, readonly bigint[]> = { polymarket: [137n], predictfun: [56n], hyperliquid: [42161n, 421614n] };
const SHARE_DECIMALS = { polymarket: 6, predictfun: 18 } as const;
type SellVenue = keyof typeof SHARE_DECIMALS;
export const PREDICTFUN_EXCHANGES = [
  "0x8bc070bedab741406f4b1eb65a72bee27894b689",
  "0x365fb81bd4a24d6303cd2f19c349de6894d8d58a",
  "0x6beb5a40c032afc305961162d8204cda16decfa5",
  "0x8a289d458f5a134ba40015085a8f50ffb681b41d",
];
export function isKnownPolymarketExchange(exchange: string, version: unknown): boolean {
  return version === "3"
    ? exchange === EXCHANGE_V3_LOWER
    : version === "2" && (exchange === CTF_EXCHANGE_V2_LOWER || exchange === NEG_RISK_CTF_EXCHANGE_V2_LOWER);
}
const UINT256_LIMIT = 1n << 256n;
const DECIMAL_UINT = /^(0|[1-9][0-9]*)$/;
const ZERO_BYTES32 = "0x" + "00".repeat(32);
const ORDER_PREFIX = [["salt", "uint256"], ["maker", "address"], ["signer", "address"]] as const;
const ORDER_AMOUNTS = [["tokenId", "uint256"], ["makerAmount", "uint256"], ["takerAmount", "uint256"]] as const;
const ORDER_SIDE = [["side", "uint8"], ["signatureType", "uint8"]] as const;
const POLYMARKET_ORDER_FIELDS = [...ORDER_PREFIX, ...ORDER_AMOUNTS, ...ORDER_SIDE, ["timestamp", "uint256"], ["metadata", "bytes32"], ["builder", "bytes32"]] as const;
export const POLYMARKET_DEPOSIT_ORDER_TYPES: TypeTable = {
  EIP712Domain: EIP712_DOMAIN,
  TypedDataSign: [["contents", "Order"], ...EIP712_DOMAIN, ["salt", "bytes32"]],
  Order: POLYMARKET_ORDER_FIELDS,
};
export const POLYMARKET_DIRECT_ORDER_TYPES: TypeTable = {
  EIP712Domain: EIP712_DOMAIN,
  Order: POLYMARKET_ORDER_FIELDS,
};
export const PREDICTFUN_ORDER_TYPES: TypeTable = {
  EIP712Domain: EIP712_DOMAIN,
  Order: [
    ...ORDER_PREFIX, ["taker", "address"], ...ORDER_AMOUNTS,
    ["expiration", "uint256"], ["nonce", "uint256"], ["feeRateBps", "uint256"], ...ORDER_SIDE,
  ],
};
const HYPERLIQUID_PLACE_ORDER_TYPES: TypeTable = {
  EIP712Domain: [["name", "string"], ["version", "string"], ["chainId", "uint256"]],
  PlaceOrder: [
    ["wallet", "address"], ["market", "string"], ["outcome", "string"], ["side", "string"],
    ["price", "string"], ["size", "string"], ["timeInForce", "string"], ["postOnly", "bool"],
    ["action", "string"], ["expiresAt", "uint256"],
  ],
};
const HYPERLIQUID_GTD_ORDER_TYPES: TypeTable = {
  ...HYPERLIQUID_PLACE_ORDER_TYPES,
  PlaceOrder: HYPERLIQUID_PLACE_ORDER_TYPES.PlaceOrder.flatMap((f) => (f[0] === "postOnly" ? [["goodUntil", "uint256"], f] : [f])) as TypeTable[string],
};

/** Whether the document is a Hyperliquid order of this kind. Only a GTD order has an end, and it must be the approved one. */
export function isHyperliquidOrder(doc: TypedDoc, timeInForce: unknown, endsAt: bigint | undefined): boolean {
  if (timeInForce !== "GTD") return sameTypes(doc, HYPERLIQUID_PLACE_ORDER_TYPES);
  return endsAt !== undefined && endsAt > 0n && sameTypes(doc, HYPERLIQUID_GTD_ORDER_TYPES) && uintValue(doc.message?.goodUntil) === endsAt;
}
function rawUint(value: unknown, label: string, refuse: Refuse): bigint {
  if (typeof value !== "string" || !DECIMAL_UINT.test(value)) refuse(`${label} is malformed`);
  const n = BigInt(value as string);
  if (n >= UINT256_LIMIT) refuse(`${label} is malformed`);
  return n;
}
function isSellVenue(venue: string): venue is SellVenue {
  return venue === "polymarket" || venue === "predictfun";
}

function expectedOutcomeToken(input: Pick<TradePlanInput["order"], "market" | "outcome">, order: TradePlanOrder, explicit?: string | bigint): bigint | undefined {
  const venue = order.market.includes(":") ? order.market.split(":")[0].toLowerCase() : "polymarket";
  if (!isSellVenue(venue)) {
    if (explicit !== undefined) throw new Error("outcomeTokenId applies only to Polymarket and Predict.fun");
    return undefined;
  }
  const assetId = (value: string | bigint): bigint => {
    const parsed = uintValue(String(value));
    if (parsed === undefined || parsed <= 0n || parsed >= UINT256_LIMIT) throw new Error("outcomeTokenId must be a positive uint256");
    return parsed;
  };
  const requested = input.outcome.trim().toLowerCase();
  const market = input.market;
  const outcomes = typeof market === "string" ? undefined : market.outcomes;
  const tokens = outcomes?.filter((outcome) => [outcome.outcome, outcome.normalized_outcome].some((name) => name?.trim().toLowerCase() === requested))
    .map((outcome) => assetId(outcome.token_id)) ?? [];
  const pinned = explicit === undefined ? tokens[0] : assetId(explicit);
  if (tokens.some((token) => token !== pinned)) throw new Error("outcomeTokenId does not match an unambiguous market outcome");
  if (outcomes?.length && !tokens.length && explicit === undefined) throw new Error("requested outcome is absent from the market metadata");
  return pinned;
}

/** What the server orders for an immediate Polymarket buy: the most shares, at or below `size`, that cost whole cents. */
function wholeCentSize({ side, timeInForce, price, size }: ApprovedTerms["order"]): string | undefined {
  if (side !== "buy" || !["FOK", "FAK", "IOC"].includes(timeInForce)) return undefined;
  // k hundredths of a share at a/scale cost k·a/scale cents, whole when k is a multiple of scale/gcd(a, scale).
  const scale = 10n ** BigInt((price.split(".")[1] ?? "").length);
  let [gcd, rest] = [BigInt(price.replace(".", "")), scale];
  while (rest) [gcd, rest] = [rest, gcd % rest];
  const step = scale / gcd;
  const [whole, fraction = ""] = size.split(".");
  const lots = (BigInt(whole + fraction.slice(0, 2).padEnd(2, "0")) / step) * step;
  return lots ? `${lots / 100n}.${String(lots % 100n).padStart(2, "0")}`.replace(/\.?0+$/, "") : undefined;
}

/** Refuse a prepared plan that is not what was approved, before anything is signed. Returns deposits only the caller can vouch for. */
function checkPrepared(plan: TradePlan, body: ApprovedTerms, opts: SignTradePlanOptions, tokenId?: bigint): BridgeDeposit[] {
  const refuse: Refuse = (why) => {
    throw new SafetyCheckError(`refusing to sign trade plan ${plan.id}: ${why}`, plan);
  };
  const same = (a: string | undefined | null, b: string | undefined | null) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

  if (!same(plan.wallet, body.wallet)) refuse("it is for another wallet");
  if (plan.submission?.funding !== "kairos" || plan.submission?.trade !== "kairos") refuse("it uses client-owned submission");

  const want = body.order;
  const got = plan.order;
  if (!got || typeof got !== "object") refuse("its order is malformed");
  const venue = want.market.includes(":") ? want.market.split(":")[0].toLowerCase() : "polymarket";
  if (plan.venue !== venue) refuse(`venue changed to ${plan.venue}`);
  const tradingWallet = typeof plan.tradingWallet === "string" ? plan.tradingWallet.toLowerCase() : "";
  const allowedTradingWallets = plan.venue === "polymarket" ? [body.wallet, ...depositWalletsOf(body.wallet)] : [body.wallet];
  if (!allowedTradingWallets.includes(tradingWallet)) refuse("it uses another trading wallet");
  if (!same(got.market, want.market)) refuse(`market changed to ${got.market}`);
  if (got.side !== want.side) refuse(`side changed to ${got.side}`);
  if (got.price !== want.price) refuse(`price changed to ${got.price}`);
  if (got.size !== want.size && !(venue === "polymarket" && got.size === wholeCentSize(want))) refuse(`size changed to ${got.size}`);
  if (got.postOnly !== want.postOnly) refuse("postOnly changed");
  if (want.clientOrderId !== undefined && got.clientOrderId !== want.clientOrderId) refuse("clientOrderId changed");
  const outcomeOk = typeof got.outcome === "string" && (got.outcome.trim().toLowerCase() === want.outcome.trim().toLowerCase() || (plan.venue === "hyperliquid" && /^#\d+$/.test(got.outcome)));
  if (!outcomeOk) refuse(`outcome changed to ${got.outcome}`);
  const sessionBound = plan.venue === "predictfun" && want.timeInForce === "GTC" && got.timeInForce === "GTD" && !!got.expiresAt;
  if (got.timeInForce !== want.timeInForce && !sessionBound) refuse(`timeInForce changed to ${got.timeInForce}`);
  if (want.expiresAt) {
    const gotExp = got.expiresAt ? Date.parse(got.expiresAt) : Number.NaN;
    if (!(Number.isFinite(gotExp) && gotExp <= Date.parse(want.expiresAt))) refuse("expiresAt is later than requested");
  } else if (got.expiresAt && (!sessionBound || !Number.isFinite(Date.parse(got.expiresAt)))) refuse("an expiry was added");
  const tradeSubmitBefore = Date.parse(plan.tradeSubmitBefore);
  const executeBefore = Date.parse(plan.executeBefore);
  if (!(Number.isFinite(tradeSubmitBefore) && tradeSubmitBefore <= Date.parse(body.tradeSubmitBefore))) refuse("tradeSubmitBefore is later than requested");
  if (!(Number.isFinite(executeBefore) && executeBefore <= tradeSubmitBefore)) refuse("executeBefore is after tradeSubmitBefore");

  const b = plan.tradeBudget;
  const debit = got.side === "sell" ? checkSellBudget(plan, refuse) : checkBuyBudget(plan, refuse);
  if (opts.maxDebitRaw !== undefined && debit > BigInt(opts.maxDebitRaw)) refuse(`it could debit ${b.maxDebitRaw}, over maxDebitRaw ${String(opts.maxDebitRaw)}`);

  if (plan.ctfDependencies !== undefined && !Array.isArray(plan.ctfDependencies)) refuse("its on-chain prerequisites are malformed");
  const deps = (plan.ctfDependencies ?? []).map((d) => {
    if (!d?.intent || typeof d.intent.intentId !== "string") refuse("its on-chain prerequisites are malformed");
    return d.intent.intentId;
  });
  if (JSON.stringify(deps) !== JSON.stringify(body.ctfDependencies ?? [])) refuse("its on-chain prerequisites differ");
  if (!Array.isArray(plan.requests)) refuse("its requests are malformed");

  // Every request is bound into planHash and the plan authorization; recompute both rather than trust them.
  for (const req of plan.requests) {
    // Only the kinds checked below are ever signed: anything else could be an unrelated permit.
    if (req.kind !== "signature") refuse(`request ${req.id} asks for a ${req.kind}`);
    if (!PLAN_PURPOSES.has(req.purpose)) refuse(`request ${req.id} has unexpected purpose ${String(req.purpose)}`);
    const signer = req.request.method === "personal_sign" ? req.request.params[1] : req.request.params[0];
    if (!same(req.signer, body.wallet) || !same(String(signer ?? ""), body.wallet)) refuse(`request ${req.id} is for another signer`);
    if (req.externalSubmission) refuse(`request ${req.id} is client-submitted`);
    if (req.request.method !== "eth_signTypedData_v4") refuse(`request ${req.id} asks for ${req.request.method}`);
    let hash: string | undefined;
    try {
      hash = requestHash(req.request);
    } catch {
      refuse(`request ${req.id} is malformed`);
    }
    if (hash !== req.requestHash) refuse(`request ${req.id} does not match its requestHash`);
    const doc = typedDoc(req.request);
    if (!doc || uintValue(doc.domain?.chainId) === undefined || uintValue(doc.domain?.chainId) !== uintValue(req.chainId)) refuse(`request ${req.id} signs for another chain`);
  }
  let computedPlanHash: string | undefined;
  try {
    computedPlanHash = tradePlanHash(plan);
  } catch {
    refuse("its plan payload is malformed");
  }
  if (computedPlanHash !== plan.planHash) refuse("its planHash does not match the plan");
  const consents = plan.requests.filter((r) => r.purpose === "plan");
  const trades = plan.requests.filter((r) => r.purpose === "trade");
  if (consents.length !== 1 || trades.length !== 1) refuse("it needs exactly one plan authorization and one trade");
  if (got.side === "sell" && (plan.requests.length !== 2 || plan.requests.some((request) => request.kind !== "signature"))) {
    refuse("a sell needs only the plan authorization and trade signatures");
  }
  const tradeChain = uintValue(trades[0].chainId);
  if (tradeChain === undefined || !VENUE_CHAINS[plan.venue]?.includes(tradeChain)) refuse("the trade signs on another chain");
  if (uintValue(consents[0].chainId) !== tradeChain) refuse("the plan authorization signs on another chain");
  if (!sameRequest(consents[0].request, tradePlanAuthorization(plan, tradeChain!))) refuse("its authorization does not name this plan");
  checkTrade(plan, typedDoc(trades[0].request)!, refuse, tokenId);
  return checkFunding(plan, body, refuse);
}

/**
 * Every source the plan bridges from must be one the caller approved, within its caps, each used once; and its signatures
 * may only move the quoted amount of that token into the bridge. Both sources go through the same checks.
 */
function checkFunding(plan: TradePlan, body: ApprovedTerms, refuse: Refuse): BridgeDeposit[] {
  const sources = [["funding", plan.funding], ["second_funding", plan.secondFunding]] as const;
  if (plan.secondFunding && !plan.funding) refuse("it has a second funding source without a first");
  const unused = [...body.funding];
  const deposits: BridgeDeposit[] = [];
  const seenQuotes = new Set<string>();
  const seenProviderIds = new Set<string>();
  let arriving = 0n;
  const planSubmitMs = Date.parse(plan.tradeSubmitBefore);
  for (const [purpose, f] of sources) {
    const requests = plan.requests.filter((r) => r.purpose === purpose);
    if (!f) {
      if (requests.length) refuse(`it asks for a ${purpose} signature without that funding`);
      continue;
    }
    const at = unused.findIndex((s) => s.sourceChainId === f.sourceChainId && sameHex(s.sourceToken, f.sourceToken));
    if (at < 0) refuse(`it takes ${purpose} that was not approved, from chain ${f.sourceChainId}`);
    const [cap] = unused.splice(at, 1);
    if (typeof f.quoteId !== "string" || !f.quoteId.trim() || seenQuotes.has(f.quoteId)) refuse(`its ${purpose} quoteId is missing or repeated`);
    if (typeof f.providerRequestId !== "string" || !f.providerRequestId.trim() || seenProviderIds.has(f.providerRequestId.toLowerCase())) {
      refuse(`its ${purpose} providerRequestId is missing or repeated`);
    }
    seenQuotes.add(f.quoteId);
    seenProviderIds.add(f.providerRequestId.toLowerCase());
    const amount = rawUint(f.amountInRaw, `${purpose} amountInRaw`, refuse);
    const maxAmount = BigInt(cap.maxAmountRaw);
    if (amount <= 0n || amount > maxAmount) refuse(`its ${purpose} exceeds maxAmountRaw`);
    if (rawUint(f.maxAmountRaw, `${purpose} maxAmountRaw`, refuse) > maxAmount) refuse(`its ${purpose} exceeds maxAmountRaw`);
    const gasCost = rawUint(f.maxGasCostRaw, `${purpose} maxGasCostRaw`, refuse);
    if (gasCost > BigInt(cap.maxGasCostRaw) || !Number.isInteger(f.slippageBps) || f.slippageBps < 0 || f.slippageBps > cap.slippageBps) {
      refuse(`its ${purpose} exceeds the approved limits`);
    }
    const pusd = f.sourceChainId === "137" && sameHex(f.sourceToken, PUSD_LOWER);
    // A failed bridge refunds whoever paid: the wallet, or for pUSD its deposit wallet.
    const holders = pusd ? depositWalletsOf(body.wallet) : [body.wallet];
    if (!sameHex(f.recipient, plan.tradingWallet) || !holders.some((h) => sameHex(h, f.refundRecipient))) refuse(`its ${purpose} pays or refunds another address`);
    let sameDestination = false;
    try {
      sameDestination = canonicalJson(f.destination) === canonicalJson(plan.tradeBudget.collateral);
    } catch {
      sameDestination = false;
    }
    if (!sameDestination) refuse(`its ${purpose} delivers another asset`);
    const minimumArrival = rawUint(f.minimumArrivalRaw, `${purpose} minimumArrivalRaw`, refuse);
    const requiredArrival = rawUint(f.requiredArrivalRaw, `${purpose} requiredArrivalRaw`, refuse);
    if (minimumArrival < requiredArrival) refuse(`its ${purpose} may arrive short`);
    const fundingSubmitMs = Date.parse(f.fundingSubmitBefore);
    if (!(Number.isFinite(fundingSubmitMs) && fundingSubmitMs <= planSubmitMs)) refuse(`its ${purpose} may be sent after the trade deadline`);
    arriving += minimumArrival;

    const check = new BridgeCheck(
      { wallet: body.wallet, chainId: f.sourceChainId, token: f.sourceToken, allows: (n) => n === amount, until: BigInt(unixSeconds(plan.tradeSubmitBefore)) },
      (why) => refuse(`${purpose}: ${why}`),
    );
    for (const req of requests) {
      const deposit = check.signature(typedDoc(req.request)!);
      if (!deposit) continue;
      if (!sameHex(deposit.from, f.refundRecipient)) refuse(`its ${purpose} refunds a wallet that did not pay`);
      deposits.push({ ...deposit, providerRequestId: f.providerRequestId });
    }
    if (!check.complete()) refuse(`its ${purpose} signatures are incomplete`);
  }
  // Bridging less than the order needs would leave the money at the venue and place nothing.
  const credits = (plan.ctfDependencies ?? []).reduce((sum, d) => sum + rawUint(d.anticipatedCreditRaw, "anticipatedCreditRaw", refuse), 0n);
  const existing = rawUint(plan.tradeBudget.existingSpendableRaw, "existingSpendableRaw", refuse);
  const maxDebit = rawUint(plan.tradeBudget.maxDebitRaw, "maxDebitRaw", refuse);
  if (plan.funding && existing + credits + arriving < maxDebit) refuse("its funding does not cover the order");
  return deposits;
}

function checkBuyBudget(plan: TradePlan, refuse: Refuse): bigint {
  const b = plan.tradeBudget;
  const collateralOk =
    plan.venue === "polymarket"
      ? b?.collateral?.kind === "evm" && b.collateral.chainId === "137" && sameHex(b.collateral.token, PUSD_LOWER) && b.decimals === 6
      : plan.venue === "predictfun"
        ? b?.collateral?.kind === "evm" && b.collateral.chainId === "56" && sameHex(b.collateral.token, BNB_USDT) && b.decimals === 18
        : plan.venue === "hyperliquid"
          ? b?.collateral?.kind === "hypercore" && (b.collateral.environment === "mainnet" || b.collateral.environment === "testnet") && b.collateral.ledger === "spot" && b.collateral.token === "USDC" && b.decimals === 6
          : false;
  if (!collateralOk) refuse("its buy collateral is inconsistent with the venue");
  const notional = rawUint(b.notionalRaw, "notionalRaw", refuse);
  const fee = rawUint(b.maxCollateralFeeRaw, "maxCollateralFeeRaw", refuse);
  const debit = rawUint(b.maxDebitRaw, "maxDebitRaw", refuse);
  rawUint(b.existingSpendableRaw, "existingSpendableRaw", refuse);
  if (b.minProceedsRaw != null || notional <= 0n || notional + fee !== debit || !Number.isInteger(b.maxPlatformFeeBps) || b.maxPlatformFeeBps < 0 || b.maxPlatformFeeBps > 1000) {
    refuse("its budget is inconsistent");
  }
  const partnerFee = b.partnerFee?.maxBps;
  if (partnerFee !== undefined && (!Number.isInteger(partnerFee) || partnerFee < 0 || partnerFee > b.maxPlatformFeeBps)) {
    refuse("its partner fee exceeds the platform fee ceiling");
  }
  if (notional > units(mulDecimal(plan.order.price, plan.order.size), b.decimals)) refuse("its notional exceeds price times size");
  return debit;
}

function checkSellBudget(plan: TradePlan, refuse: Refuse): bigint {
  const { order, tradeBudget: b, venue } = plan;
  if (!isSellVenue(venue)) return refuse("its venue does not support sell plans");
  const decimals = SHARE_DECIMALS[venue];
  const chainId = venue === "polymarket" ? "137" : "56";
  const collateral = venue === "polymarket" ? PUSD_LOWER : BNB_USDT;
  const notional = exactUnits(order.size, decimals);
  const proceeds = exactUnits(mulDecimal(order.price, order.size), decimals);
  if (b?.collateral?.kind !== "evm" || b.collateral.chainId !== chainId || !sameHex(b.collateral.token, collateral) || b.decimals !== decimals) {
    return refuse("its sell collateral is inconsistent with the venue");
  }
  if (notional === undefined || proceeds === undefined || proceeds <= 0n || notional >= UINT256_LIMIT ||
    b.notionalRaw !== String(notional) || b.minProceedsRaw !== String(proceeds) || b.maxDebitRaw !== "0" ||
    !Number.isInteger(b.maxPlatformFeeBps) || b.maxPlatformFeeBps < 0 || b.maxPlatformFeeBps > 1000) {
    return refuse("its sell budget is inconsistent");
  }
  const partnerFee = b.partnerFee?.maxBps;
  if (partnerFee !== undefined && (!Number.isInteger(partnerFee) || partnerFee < 0 || partnerFee > b.maxPlatformFeeBps)) {
    refuse("its partner fee exceeds the platform fee ceiling");
  }
  const maxFee = (notional * BigInt(b.maxPlatformFeeBps) + 9999n) / 10000n;
  if (b.maxCollateralFeeRaw !== String(maxFee)) refuse("its sell fee does not match the signed ceiling");
  return 0n;
}

/** The venue order the trade request signs must be this plan's order. */
function checkTrade(plan: TradePlan, doc: TypedDoc, refuse: Refuse, tokenId?: bigint): void {
  const o = plan.order;
  const m = doc.message ?? {};
  const domain = doc.domain ?? {};
  if (o.side === "sell") return checkSellTrade(plan, doc, refuse, tokenId);
  if (plan.venue === "hyperliquid") {
    const ok =
      doc.primaryType === "PlaceOrder" &&
      isHyperliquidOrder(doc, o.timeInForce, o.expiresAt ? uintValue(unixSeconds(o.expiresAt)) : undefined) &&
      domain.name === "Kairos" &&
      domain.version === "1" &&
      sameHex(m.wallet, plan.wallet) &&
      typeof m.market === "string" &&
      m.market.toLowerCase() === o.market.toLowerCase() &&
      m.outcome === o.outcome &&
      m.side === "buy" &&
      m.price === o.price &&
      m.size === o.size &&
      m.timeInForce === o.timeInForce &&
      m.postOnly === o.postOnly &&
      m.action === plan.id &&
      uintValue(m.expiresAt) === BigInt(unixSeconds(plan.tradeSubmitBefore));
    if (!ok) refuse("the trade signs a different order");
    return;
  }
  const exchange = String(domain.verifyingContract ?? "").toLowerCase();
  const notional = rawUint(plan.tradeBudget.notionalRaw, "notionalRaw", refuse);
  const shares = units(o.size, SHARE_DECIMALS[plan.venue]);

  if (plan.venue === "polymarket") {
    const direct = sameHex(plan.tradingWallet, plan.wallet);
    const order = (direct ? m : m.contents) as Record<string, unknown> | undefined;
    const asset = uintValue(order?.tokenId);
    const envelopeOk = direct
      ? doc.primaryType === "Order" && sameTypes(doc, POLYMARKET_DIRECT_ORDER_TYPES) && uintValue(order?.signatureType) === 0n
      : doc.primaryType === "TypedDataSign" && sameTypes(doc, POLYMARKET_DEPOSIT_ORDER_TYPES) &&
        m.name === "DepositWallet" && m.version === "1" && uintValue(m.chainId) === 137n &&
        sameHex(m.verifyingContract, plan.tradingWallet) && sameHex(m.salt, ZERO_BYTES32) && uintValue(order?.signatureType) === 3n;
    const ok =
      envelopeOk &&
      domain.name === "Polymarket CTF Exchange" &&
      isKnownPolymarketExchange(exchange, domain.version) &&
      !!order &&
      asset !== undefined && asset > 0n && asset < UINT256_LIMIT &&
      (tokenId === undefined || asset === tokenId) &&
      sameHex(order.maker, plan.tradingWallet) &&
      sameHex(order.signer, plan.tradingWallet) &&
      uintValue(order.side) === 0n &&
      uintValue(order.takerAmount) === shares &&
      uintValue(order.makerAmount) === notional;
    if (!ok) refuse("the trade signs a different order");
    return;
  }

  const asset = uintValue(m.tokenId);
  const fee = uintValue(m.feeRateBps);
  const expiration = uintValue(m.expiration);
  const ok =
    doc.primaryType === "Order" &&
    sameTypes(doc, PREDICTFUN_ORDER_TYPES) &&
    domain.name === "predict.fun CTF Exchange" &&
    domain.version === "1" &&
    PREDICTFUN_EXCHANGES.includes(exchange) &&
    asset !== undefined && asset > 0n && asset < UINT256_LIMIT &&
    (tokenId === undefined || asset === tokenId) &&
    sameHex(m.maker, plan.wallet) &&
    sameHex(m.signer, plan.wallet) &&
    uintValue(m.taker) === 0n &&
    uintValue(m.signatureType) === 0n &&
    uintValue(m.side) === 0n &&
    uintValue(m.takerAmount) === shares &&
    uintValue(m.makerAmount) === notional &&
    fee !== undefined && fee <= 10000n &&
    expiration !== undefined &&
    (o.expiresAt === undefined || expiration === BigInt(unixSeconds(o.expiresAt)));
  if (!ok) refuse("the trade signs a different order");
}

function checkSellTrade(plan: TradePlan, doc: TypedDoc, refuse: Refuse, expectedToken?: bigint): void {
  const { order: o, tradeBudget: b, venue } = plan;
  if (!isSellVenue(venue)) return refuse("its venue does not support sell plans");
  const m = doc.message ?? {};
  const domain = doc.domain ?? {};
  const exchange = String(domain.verifyingContract ?? "").toLowerCase();

  if (venue === "polymarket") {
    const direct = sameHex(plan.tradingWallet, plan.wallet);
    if (!sameTypes(doc, direct ? POLYMARKET_DIRECT_ORDER_TYPES : POLYMARKET_DEPOSIT_ORDER_TYPES)) {
      refuse("the sell uses an unexpected signed order structure");
    }
    const order = (direct ? m : m.contents) as Record<string, unknown> | undefined;
    if (!order) return refuse("the sell has no signed order");
    const asset = uintValue(order.tokenId);
    const owner = plan.tradingWallet;
    if (asset === undefined || asset <= 0n || asset >= UINT256_LIMIT || (expectedToken !== undefined && asset !== expectedToken) ||
      !sameHex(order.maker, owner) || !sameHex(order.signer, owner) || uintValue(order.side) !== 1n ||
      uintValue(order.makerAmount) !== BigInt(b.notionalRaw) || uintValue(order.takerAmount) !== BigInt(b.minProceedsRaw!)) {
      refuse("the trade signs a different sell order or outcome token");
    }
    const envelopeOk = direct
      ? doc.primaryType === "Order" && uintValue(order.signatureType) === 0n
      : doc.primaryType === "TypedDataSign" && m.name === "DepositWallet" && m.version === "1" &&
        uintValue(m.chainId) === 137n && sameHex(m.verifyingContract, owner) && sameHex(m.salt, ZERO_BYTES32) &&
        uintValue(order.signatureType) === 3n;
    if (!envelopeOk || domain.name !== "Polymarket CTF Exchange" || !isKnownPolymarketExchange(exchange, domain.version)) {
      refuse("the sell does not authorize this Polymarket wallet and exchange");
    }
    return;
  }

  if (!sameTypes(doc, PREDICTFUN_ORDER_TYPES)) refuse("the sell uses an unexpected signed order structure");
  const asset = uintValue(m.tokenId);
  if (asset === undefined || asset <= 0n || asset >= UINT256_LIMIT || (expectedToken !== undefined && asset !== expectedToken) ||
    !sameHex(m.maker, plan.wallet) || !sameHex(m.signer, plan.wallet) || uintValue(m.side) !== 1n ||
    uintValue(m.makerAmount) !== BigInt(b.notionalRaw) || uintValue(m.takerAmount) !== BigInt(b.minProceedsRaw!)) {
    refuse("the trade signs a different sell order or outcome token");
  }
  const fee = uintValue(m.feeRateBps);
  const expiration = uintValue(m.expiration);
  if (doc.primaryType !== "Order" || domain.name !== "predict.fun CTF Exchange" || domain.version !== "1" ||
    !PREDICTFUN_EXCHANGES.includes(exchange) || uintValue(m.signatureType) !== 0n || uintValue(m.taker) !== 0n ||
    !sameHex(plan.tradingWallet, plan.wallet) || fee === undefined || fee > 10000n || expiration === undefined ||
    (o.expiresAt !== undefined && expiration !== uintValue(unixSeconds(o.expiresAt)))) {
    refuse("the sell does not authorize this Predict.fun wallet and exchange");
  }
}

/** Exact product of two canonical decimals, as a decimal string. */
export function mulDecimal(a: string, b: string): string {
  const scale = (s: string) => (s.split(".")[1] ?? "").length;
  const digits = (BigInt(a.replace(".", "")) * BigInt(b.replace(".", ""))).toString();
  const n = scale(a) + scale(b);
  if (n === 0) return digits;
  const padded = digits.padStart(n + 1, "0");
  return `${padded.slice(0, -n)}.${padded.slice(-n)}`;
}

function planPath(id: string): string {
  return `/v3/trade-plans/${encodeURIComponent(id)}`;
}
