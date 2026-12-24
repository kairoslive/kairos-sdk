// Fees (/v3/fees): trading fees accrue as a debt, per venue or, for some partners, as one USD total paid on a chosen rail.
// Polymarket's deposit wallet settles with one gasless signature; every other rail is one transfer the wallet sends.

import {
  SafetyCheckError,
  WaitTimeoutError,
  isTransient,
  lowerAddress,
  onChain,
  retryTransient,
  sameHex,
  sendSponsored,
  signWith,
  sleep,
  typedDoc,
  uintValue,
  units,
  unixSeconds,
  type CallOptions,
  type Eip1193Request,
} from "./common.ts";
import { BNB_USDT, batchCalls, calldata, depositWalletsOf, plainCall, type Refuse } from "./bridge-checks.ts";
import { KairosError } from "./http.ts";
import type { components } from "./openapi/execution.ts";
import { PUSD_LOWER } from "./signing/polymarket-contracts.generated.ts";
import type { WalletContext } from "./wallets.ts";

export { FeeSettlementRequiredError } from "./http.ts";

/** Venues with fee settlement. Hyperliquid has none. */
export type FeeVenue = "polymarket" | "predictfun";

/** How a USD fee total can be paid. `settle` refuses `relay_bridge`: its payment cannot be checked before signing. */
export type FeeRail = components["schemas"]["WalletFeeRail"];

/** A venue's own debt, or the USD total on one rail. */
export type FeeTarget = FeeVenue | { rail: FeeRail };

export type FeeSettlementStatus = "awaiting_signature" | "submitted" | "confirmed" | "failed" | "expired" | "refunded";

/** What the wallet must do for a settlement: sign typed data (a Polymarket deposit wallet) or send a transaction (the rest). */
export interface FeeWalletRequest {
  kind: "signature" | "transaction";
  /** The chain to be on (EIP-155 hex). */
  chainId: string;
  request: Eip1193Request;
}

export interface FeeSettlement {
  id: string;
  /** The venue whose debt it pays, or null when it pays the USD total. */
  venue: FeeVenue | null;
  /** Set on a settlement of the USD total. */
  rail?: FeeRail | null;
  status: FeeSettlementStatus;
  /** The address the fees are paid from: the Polymarket deposit wallet, or the wallet itself. */
  holdingWallet: string;
  /** `evm:<chainId>:<token>`. */
  assetKey: string;
  /** Decimal chain id, e.g. `"137"`. `walletRequest.chainId` is hex. */
  chainId: string;
  token: string;
  /** Who is paid. */
  treasury: string;
  decimals: number;
  /** The debt frozen into this settlement, in base units. Fees after it was created stay owed. */
  amountRaw: string;
  /** The same amount in millionths of a dollar, on a settlement of the USD total. */
  amountMicroUsd?: string | null;
  transactionHash: string | null;
  /** `relay_bridge` only: where it is paid from, the bridge's id, and the delivery. */
  sourceChainId?: string | null;
  sourceToken?: string | null;
  relayRequestId?: string | null;
  destTxHash?: string | null;
  /** Answer before this (RFC 3339), or null for no deadline (Predict.fun's own debt). */
  expiresAt: string | null;
  /** Why it failed or expired. */
  failure: string | null;
  /** Present only while `awaiting_signature`. */
  walletRequest: FeeWalletRequest | null;
}

export interface VenueFees {
  venue: FeeVenue;
  holdingWallet: string;
  assetKey: string;
  decimals: number;
  /** Fees owed in base units. Negative is a credit that covers later fees. */
  owedRaw: string;
  /** At or above this, new buys are refused until the wallet settles, when `settlementBlocking`. */
  thresholdRaw: string;
  /** False when buys may continue past the threshold (up to $10,000 owed). Withdrawals always wait. */
  settlementBlocking?: boolean;
  /** The open settlement, if any. */
  settlement: FeeSettlement | null;
}

export interface FeeSummary {
  /** Venues with settlement here; a venue without it is left out. */
  venues: VenueFees[];
  /** Fees owed across venues in millionths of a dollar, for partners billed as one total. */
  unifiedOwedMicroUsd?: string | null;
  /** The rails that can pay `unifiedOwedMicroUsd`. */
  availableRails?: FeeRail[];
  /** The open settlement of the total, if any. */
  unifiedSettlement?: FeeSettlement | null;
}

/** `signedTransaction`: the payment signed but not sent, for Kairos to broadcast. */
export type FeeAnswer = { wallet: string } & ({ signature: string } | { transactionHash: string } | { signedTransaction: string });

export interface SettleOptions extends CallOptions {
  /** Give up waiting for confirmation after this long. Default: the client's `timeoutMs`. */
  timeoutMs?: number;
  /** Delay between reads while the payment confirms. Default: the client's `pollIntervalMs`. */
  pollIntervalMs?: number;
  /** Refuse to pay more than this many dollars in one settlement. */
  maxUsd?: string | number;
}

const TERMINAL: ReadonlySet<FeeSettlementStatus> = new Set(["confirmed", "failed", "expired", "refunded"]);

type DirectRail = Exclude<FeeRail, "relay_bridge">;

// What each rail pays with, and where.
const RAILS: Record<DirectRail, { chainId: bigint; token: string; decimals: number }> = {
  "polygon:pusd": { chainId: 137n, token: PUSD_LOWER, decimals: 6 },
  "bsc:usdt": { chainId: 56n, token: BNB_USDT, decimals: 18 },
  "arbitrum:usdc": { chainId: 42161n, token: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", decimals: 6 },
  "base:usdc": { chainId: 8453n, token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", decimals: 6 },
};
const VENUE_RAILS: Record<FeeVenue, DirectRail> = { polymarket: "polygon:pusd", predictfun: "bsc:usdt" };

/** Where Kairos collects trading fees, on every chain. `settle` pays no other address. */
export const KAIROS_FEE_TREASURY = "0xb01213F4B2C0B46dD98FD2b599ca825C5fd35691";

// Server fee batch TTL is 30 minutes; bound signed deadlines against eternal authorizations while allowing clock skew.
const MAX_FEE_BATCH_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * Requests carry the wallet's login token (partner id) or your API key, which must own the wallet and have `trade:read`
 * for reads and `trade:execute` for writes.
 */
export class FeesClient {
  private readonly ctx: WalletContext;

  constructor(ctx: WalletContext) {
    this.ctx = ctx;
  }

  /** What the wallet owes, per venue and as a USD total, and any open settlement. Reading this also credits late payments. */
  summary(wallet: string, opts: CallOptions = {}): Promise<FeeSummary> {
    const w = lowerAddress(wallet, "wallet");
    return this.ctx.request<FeeSummary>(w, "GET", "/v3/fees", { query: { wallet: w }, signal: opts.signal });
  }

  /**
   * Freeze what the wallet owes on a venue, or its USD total on `rail`, into a settlement, or return the one already
   * open (which may be on another rail). 409 when nothing is owed. Nothing is signed.
   */
  createSettlement(wallet: string, target: FeeVenue | { rail: FeeRail; sourceChainId?: string; sourceToken?: string }, opts: CallOptions = {}): Promise<FeeSettlement> {
    const w = lowerAddress(wallet, "wallet");
    const body = typeof target === "string" ? { wallet: w, venue: target } : { wallet: w, ...target };
    return this.ctx.request<FeeSettlement>(w, "POST", "/v3/fees/settlements", { body, signal: opts.signal });
  }

  /** Read a settlement. Reading is what moves it forward, so poll this until it is final. */
  getSettlement(id: string, wallet: string, opts: CallOptions = {}): Promise<FeeSettlement> {
    const w = lowerAddress(wallet, "wallet");
    return this.ctx.request<FeeSettlement>(w, "GET", `/v3/fees/settlements/${encodeURIComponent(id)}`, { query: { wallet: w }, signal: opts.signal });
  }

  /** Answer with what `walletRequest.kind` asks for: a `signature`, or the `transactionHash` of the transfer the wallet sent. */
  answerSettlement(id: string, answer: FeeAnswer, opts: CallOptions = {}): Promise<FeeSettlement> {
    const w = lowerAddress(answer.wallet, "wallet");
    return this.ctx.request<FeeSettlement>(w, "POST", `/v3/fees/settlements/${encodeURIComponent(id)}/answer`, {
      body: { ...answer, wallet: w },
      signal: opts.signal,
    });
  }

  /**
   * Pay what the wallet owes on a venue, or its USD total on `{ rail }`: create the settlement, have the wallet sign (a
   * Polymarket deposit wallet, no gas) or send the transfer (it pays that chain's gas), answer, and wait until it ends.
   * The wallet is asked only for one transfer of the settled amount to Kairos's treasury; anything else, and the
   * `relay_bridge` rail, is refused. Confirmation waits for a finalized block, so it can take minutes. Returns the final
   * settlement; check `status`.
   */
  async settle(wallet: string, target: FeeTarget, opts: SettleOptions = {}): Promise<FeeSettlement> {
    if (typeof target !== "string") directRail(target.rail);
    let settlement = await this.createSettlement(wallet, typeof target === "string" ? target : { rail: target.rail }, opts);
    if (settlement.status === "awaiting_signature" && settlement.walletRequest) {
      checkSettlement(settlement, target, lowerAddress(wallet, "wallet"), opts);
      const signal = this.ctx.signal(opts);
      const paid = await this.runWalletRequest(settlement.walletRequest, signal);
      const interval = opts.pollIntervalMs ?? this.ctx.pollIntervalMs;
      const deadline = Date.now() + (opts.timeoutMs ?? this.ctx.timeoutMs);
      for (let attempt = 0; ; attempt++) {
        try {
          settlement = await this.answerSettlement(settlement.id, { wallet, ...paid }, { signal });
          break;
        } catch (e) {
          if (attempt > 0 && e instanceof KairosError && e.status === 409) {
            settlement = await retryTransient(() => this.getSettlement(settlement.id, wallet, { signal }), deadline, interval, signal);
            if (settlement.status !== "awaiting_signature") break;
            throw e;
          }
          if (!isTransient(e) || Date.now() >= deadline) throw e;
          await sleep(Math.min(interval, Math.max(0, deadline - Date.now())), signal);
          settlement = await retryTransient(() => this.getSettlement(settlement.id, wallet, { signal }), deadline, interval, signal);
          if (settlement.status !== "awaiting_signature") break;
        }
      }
    }
    return this.wait(settlement.id, wallet, opts, settlement);
  }

  /**
   * Settle everything the wallet owes, one payment after another, not only debts over the threshold: paying early is
   * harmless and keeps the next buy from being refused. A USD total is paid on `opts.rail`, by default the open
   * settlement's rail or the first one offered. Returns the final settlements.
   */
  async settleAll(wallet: string, opts: SettleOptions & { rail?: FeeRail } = {}): Promise<FeeSettlement[]> {
    const { venues, unifiedOwedMicroUsd, unifiedSettlement, availableRails } = await this.summary(wallet, opts);
    const settled: FeeSettlement[] = [];
    if (BigInt(unifiedOwedMicroUsd ?? 0) > 0n || unifiedSettlement) {
      const rail = unifiedSettlement?.rail ?? opts.rail ?? availableRails?.find((r) => r !== "relay_bridge");
      if (!rail) throw new Error("no rail is offered to pay the wallet's fee total");
      settled.push(await this.settle(wallet, { rail }, opts));
    }
    for (const v of venues) {
      if (BigInt(v.owedRaw) > 0n || v.settlement) settled.push(await this.settle(wallet, v.venue, opts));
    }
    return settled;
  }

  /** Read a settlement until it is final. */
  async wait(id: string, wallet: string, opts: SettleOptions = {}, last?: FeeSettlement): Promise<FeeSettlement> {
    const signal = this.ctx.signal(opts);
    const interval = opts.pollIntervalMs ?? this.ctx.pollIntervalMs;
    const deadline = Date.now() + (opts.timeoutMs ?? this.ctx.timeoutMs);
    const read = () => retryTransient(() => this.getSettlement(id, wallet, { signal }), deadline, interval, signal);
    let settlement = last ?? (await read());
    while (!TERMINAL.has(settlement.status)) {
      // An unsigned settlement does not move on its own.
      if (settlement.status === "awaiting_signature") return settlement;
      if (Date.now() >= deadline) throw new WaitTimeoutError(`fee settlement ${id} is still ${settlement.status}`, settlement);
      await sleep(interval, signal);
      settlement = await read();
    }
    return settlement;
  }

  private async runWalletRequest(req: FeeWalletRequest, signal?: AbortSignal): Promise<{ signature: string } | { transactionHash: string }> {
    const sponsor = this.ctx.sponsor;
    if (req.kind !== "signature" && sponsor) {
      const [transactionHash] = await sendSponsored(sponsor, req.request, req.chainId, signal);
      return { transactionHash };
    }
    return onChain(
      this.ctx.provider,
      req.chainId,
      async () => {
        if (req.kind === "signature") return { signature: await signWith(this.ctx.provider, req.request) };
        const hash = await this.ctx.provider.request(req.request);
        if (typeof hash !== "string") throw new Error("wallet returned a non-string transaction hash");
        return { transactionHash: hash };
      },
      signal,
      { signatureOnly: req.kind === "signature" },
    );
  }
}

function directRail(rail: FeeRail): DirectRail {
  if (rail === "relay_bridge" || !RAILS[rail]) throw new Error(`fees.settle cannot check a ${rail} payment before signing; settle on a direct rail`);
  return rail;
}

/** Refuse a settlement whose wallet request is anything but one transfer of the owed amount to Kairos's treasury. */
function checkSettlement(s: FeeSettlement, target: FeeTarget, wallet: string, opts: SettleOptions): void {
  const refuse: Refuse = (why) => {
    throw new SafetyCheckError(`refusing to pay fee settlement ${s.id}: ${why}`, s);
  };
  const unified = typeof target !== "string";
  const name = unified ? directRail(target.rail) : VENUE_RAILS[target];
  const rail = RAILS[name];
  const req = s.walletRequest!;
  if (unified ? s.venue !== null : s.venue !== target) refuse(`it is for ${s.venue ?? "the USD total"}`);
  if (s.rail !== name && (unified || (s.rail !== undefined && s.rail !== null))) refuse(`it pays on ${s.rail ?? "another rail"}; settle that one first`);
  if (!sameHex(s.token, rail.token) || uintValue(s.chainId) !== rail.chainId || s.decimals !== rail.decimals) refuse("it pays in another asset");
  if (uintValue(req.chainId) !== rail.chainId) refuse("it signs on another chain");
  if (!sameHex(s.treasury, KAIROS_FEE_TREASURY)) refuse("it pays an address that is not Kairos's treasury");
  const amount = uintValue(s.amountRaw);
  if (amount === undefined || amount === 0n) return refuse("its amount is not a positive integer");
  const scale = 10n ** BigInt(rail.decimals - 6);
  if (unified && uintValue(s.amountMicroUsd ?? undefined) !== amount / scale) refuse("its amount differs from the fees owed");
  if (unified && amount % scale !== 0n) refuse("its amount differs from the fees owed");
  if (opts.maxUsd !== undefined && amount > units(String(opts.maxUsd), rail.decimals)) refuse(`it is over maxUsd ${opts.maxUsd}`);
  const transfer = calldata("transfer(address,uint256)", KAIROS_FEE_TREASURY, amount);
  if (req.kind === "signature") {
    const doc = typedDoc(req.request);
    if (name !== "polygon:pusd" || !doc || !sameHex(req.request.params[0], wallet)) return refuse("it is not a signature by this wallet");
    const expiresMs = typeof s.expiresAt === "string" ? Date.parse(s.expiresAt) : Number.NaN;
    const now = Date.now();
    if (!(expiresMs > now && expiresMs <= now + MAX_FEE_BATCH_TTL_MS)) refuse("its expiry is missing, passed, or too far ahead");
    const { holder, deadline, calls } = batchCalls(doc, refuse);
    if (!depositWalletsOf(wallet).includes(holder) || !sameHex(holder, s.holdingWallet)) refuse("the batch is not for this wallet's deposit wallet");
    if (deadline !== BigInt(unixSeconds(s.expiresAt!))) refuse("the batch deadline differs from expiresAt");
    if (calls.length !== 1 || !sameHex(calls[0].target, rail.token) || !sameHex(calls[0].data, transfer)) {
      refuse("the batch is not a single transfer of the owed amount to the treasury");
    }
    return;
  }
  if (req.kind !== "transaction" || req.request.method !== "eth_sendTransaction" || !sameHex(s.holdingWallet, wallet)) refuse("it is not a transaction by this wallet");
  const call = plainCall(req.request.params, wallet, rail.chainId, refuse, { forbidGas: true });
  if (!sameHex(call.to, rail.token) || !sameHex(call.data, transfer)) refuse("the transaction is not a single transfer of the owed amount to the treasury");
}
