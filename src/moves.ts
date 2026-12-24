// Collateral moves (/v3/wallets/{address}/moves/quote and the `move` action): between the wallet's own venue accounts, or
// back to the wallet. Every request is checked against the quote before the wallet sees it.

import { SafetyCheckError, exactUnits, lowerAddress, sameHex, typedDoc, uintValue, units, type CallOptions, type TypedDoc } from "./common.ts";
import { BNB_USDT, BridgeCheck, HYPERCORE_USDC, TEMPO_USDCE, batchCalls, calldata, depositWalletsOf, type ApproveDeposit, type BridgeSpend, type Refuse } from "./bridge-checks.ts";
import { COLLATERAL_OFFRAMP_LOWER, PUSD_LOWER, USDC_E_LOWER } from "./signing/polymarket-contracts.generated.ts";
import { CONTRACT_DOMAIN, sameTypes, type TypeTable } from "./typed-data.ts";
import type { components } from "./openapi/execution.ts";
import type { Step } from "./wallets.ts";

type Schemas = components["schemas"];

/**
 * One end of a move: `polymarket`/`pUSD`, `polymarket_perps`/`pUSD`, `predictfun`/`USDT`, `hyperliquid`/`USDC`,
 * `tempo`/`USDC.e`, or, as a destination only, `polygon`/`pUSD` or `polygon`/`USDC.e` (the wallet's own address).
 */
export interface MoveEndpoint {
  venue: string;
  asset: string;
}

export interface MoveQuoteInput {
  from: MoveEndpoint;
  to: MoveEndpoint;
  /** Whole units, as a decimal string. What leaves the source, or with `deliverExactly` what must arrive. */
  amount: string;
  /** Treat `amount` as the least that must arrive. Default false. */
  deliverExactly?: boolean;
  /** 1–1000. Default 100. */
  slippageBps?: number;
  /** With `deliverExactly`: the most that may leave the source. Default: the quoted `amountIn` plus 2% or the slippage. */
  maxAmount?: string;
  /** Wei: the most gas the wallet's own transactions may pay (Predict.fun sources). */
  maxGasCostRaw?: string;
}

/** A priced move. Good for one move, for about three minutes. */
export interface MoveQuote {
  quoteId: string;
  asOf: string;
  expiresAtMs: number;
  wallet: string;
  from: MoveEndpoint;
  to: MoveEndpoint;
  rail: string;
  /** Present on routes through Polymarket Perps that bridge: two signing rounds. */
  hops?: 2;
  perpWithdrawAmount?: string;
  amountIn: string;
  estimatedReceived: string;
  minimumReceived: string;
  feeUsd: string;
  floorUsd: string;
  etaSeconds: number;
  /** False when the wallet sends its own transactions and pays their gas. */
  gasless: boolean;
  submissionOwner: "kairos" | "client";
  originGasUsd?: string | null;
  maxOriginGasRaw?: string | null;
  /** What was asked for. `move` holds every signature to it. Set by the SDK. */
  request: MoveQuoteInput;
  /** The regional executor that priced it, when the base URL named one. Set by the SDK; the move runs there. */
  node?: string;
}

/** Where a running move stands: on every step's `move`. */
export interface MoveProgress {
  quoteId: string;
  from: MoveEndpoint;
  to: MoveEndpoint;
  rail: string;
  amountIn: string;
  estimatedReceived: string;
  minimumReceived: string;
  feeUsd: string;
  recipient: string;
  submissionOwner: "kairos" | "client";
  /** The request being asked for, 1-based, and how many this hop has. */
  step: number;
  totalSteps: number;
  status: MoveResult | null;
  providerRequestId?: string;
  hops?: 2;
  hop?: number;
  phase?: string;
  hop1?: Record<string, unknown>;
  perpTransfer?: Record<string, unknown>;
}

/** How a bridged move ended. */
export type MoveResult = Omit<Schemas["WalletMoveResult"], "from" | "to" | "hop1" | "perpTransfer"> & {
  from?: MoveEndpoint;
  to?: MoveEndpoint;
  hop1?: Record<string, unknown>;
  perpTransfer?: Record<string, unknown>;
};

/**
 * What `move` returns. A bridge (`type: "move"`) has arrived. The same-venue moves were only submitted: follow
 * `result.id` with `perpTransfer` (`perpDeposit`, `perpWithdraw`) or `withdrawal` (`withdraw`) until it is `confirmed`.
 */
export type MoveOutcome =
  | { id: string; type: "move"; result: MoveResult }
  | { id: string; type: "perpDeposit" | "perpWithdraw"; result: Schemas["WalletPerpTransfer"] }
  | { id: string; type: "withdraw"; result: Schemas["WalletWithdrawal"] };

export interface MoveOptions extends CallOptions {
  /**
   * Needed when pUSD leaves Polymarket for another venue: the bridge names a single-use address the SDK cannot verify.
   * Without it, or on false, the move is refused before that signature.
   */
  approveDeposit?: ApproveDeposit;
}

const PERPS_EXCHANGE = "0xdca4af75705dbb50f62437045aff9921947917d2";
const WITHDRAW_TYPES: TypeTable = {
  EIP712Domain: CONTRACT_DOMAIN,
  Withdraw: [["account", "address"], ["token", "address"], ["amount", "uint256"], ["fee", "uint256"], ["to", "address"], ["salt", "uint64"], ["ts", "uint64"]],
};
const VENUE_ALIASES: Record<string, string> = {
  bnb: "predictfun", bsc: "predictfun", hyperliquid_spot: "hyperliquid", hyperliquid_perps: "hyperliquid", eoa: "polygon", wallet: "polygon",
};
/** The token each venue's collateral is bridged from; amounts are in `decimals` base units. */
const SOURCES: Record<string, { chainId: string; token: string; decimals: number }> = {
  polymarket: { chainId: "137", token: PUSD_LOWER, decimals: 6 },
  predictfun: { chainId: "56", token: BNB_USDT, decimals: 18 },
  hyperliquid: { chainId: "1337", token: HYPERCORE_USDC, decimals: 8 },
  tempo: { chainId: "4217", token: TEMPO_USDCE, decimals: 6 },
};
// A permit may outlive its quote by a little: the server prepares it on the quote's clock.
const PERMIT_GRACE_SECONDS = 600n;
const BATCH_DEADLINE_GRACE_SECONDS = 1800n;
// Fallback gas ceiling (0.05 native unit) when neither caller nor quote names one, matching the server default.
const DEFAULT_MAX_ORIGIN_GAS_WEI = 50_000_000_000_000_000n;
const UINT64_LIMIT = 1n << 64n;
const UINT256_LIMIT = 1n << 256n;
const DECIMAL_UINT = /^(0|[1-9][0-9]*)$/;

function safeUnits(value: unknown, decimals: number, label: string, refuse: Refuse): bigint {
  if (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value)) refuse(`${label} is malformed`);
  return units(value as string, decimals);
}

function rawDecimalUint(value: unknown, label: string, refuse: Refuse): bigint {
  if (typeof value !== "string" || !DECIMAL_UINT.test(value)) refuse(`${label} is malformed`);
  const n = BigInt(value as string);
  if (n >= UINT256_LIMIT) refuse(`${label} is malformed`);
  return n;
}

const venueOf = (e: MoveEndpoint): string => {
  const venue = e.venue.trim().toLowerCase().replaceAll("-", "_");
  return VENUE_ALIASES[venue] ?? venue;
};
const assetOf = (e: MoveEndpoint): string => e.asset.trim().toLowerCase().replace(/[._-]/g, "");

/** The action type a quote's route runs as. */
function actionType(from: string, to: string): MoveOutcome["type"] {
  if (from === "polymarket" && to === "polymarket_perps") return "perpDeposit";
  if (from === "polymarket_perps" && to === "polymarket") return "perpWithdraw";
  if (from === "polymarket" && to === "polygon") return "withdraw";
  return "move";
}

/** Checks each step of one move against its quote; throws `SafetyCheckError` before the wallet is asked. */
export function moveChecker(quote: MoveQuote, signer: string, opts: MoveOptions & { sponsored?: boolean }): (step: Step) => Promise<void> {
  const wallet = lowerAddress(signer, "wallet");
  const { request } = quote;
  const from = venueOf(request.from);
  const to = venueOf(request.to);
  let step: Step | undefined;
  const refuse: Refuse = (why) => {
    throw new SafetyCheckError(`refusing to sign move ${quote.quoteId}: ${why}`, step ?? quote);
  };
  if (!sameHex(quote.wallet, wallet)) refuse("its quote is for another wallet");
  if (venueOf(quote.from) !== from || venueOf(quote.to) !== to || assetOf(quote.from) !== assetOf(request.from) || assetOf(quote.to) !== assetOf(request.to)) {
    refuse("its quote is for another route");
  }
  const exact = !request.deliverExactly;
  const reqAmount = units(request.amount, 18);
  const quoteAmountIn = safeUnits(quote.amountIn, 18, "quote amountIn", refuse);
  if (exact && quoteAmountIn !== reqAmount) refuse(`its quote spends ${quote.amountIn}, not ${request.amount}`);
  if (request.slippageBps !== undefined && (!Number.isInteger(request.slippageBps) || request.slippageBps < 0 || request.slippageBps > 10_000)) {
    throw new Error("slippageBps must be an integer 0–10000");
  }
  const headroom = 10_000n + BigInt(Math.max(request.slippageBps ?? 100, 200));
  const maxAmount = request.maxAmount !== undefined ? units(request.maxAmount, 18) : undefined;
  if (!exact && maxAmount !== undefined && quoteAmountIn > maxAmount) refuse(`its quote spends ${quote.amountIn}, over maxAmount ${request.maxAmount}`);
  const cap = exact ? reqAmount : maxAmount !== undefined ? maxAmount : (quoteAmountIn * headroom) / 10_000n;
  // The server rounds a cap up to a whole base unit.
  const within = (amount: bigint, decimals: number) => amount > 0n && (amount - 1n) * 10n ** BigInt(18 - decimals) < cap;

  if (!Number.isSafeInteger(quote.expiresAtMs) || quote.expiresAtMs <= 0) refuse("its quote deadline is malformed");
  const quoteUntil = BigInt(Math.floor(quote.expiresAtMs / 1000)) + PERMIT_GRACE_SECONDS;
  const type = actionType(from, to);
  const twoHops = type === "move" && [from, to].includes("polymarket_perps");
  // The server prepares a second hop once the first lands, however long after the quote that is.
  const until = () => {
    const now = BigInt(Math.floor(Date.now() / 1000));
    return twoHops && now > quoteUntil ? now : quoteUntil;
  };

  // Collateral leaving Polymarket Perps for another venue is bridged from the wallet's pUSD.
  const source = SOURCES[from === "polymarket_perps" ? "polymarket" : from];
  // Without a cap of the caller's, allow 25% over quoted gas, or the server's 0.05 native default when unquoted.
  let maxGas: bigint;
  if (request.maxGasCostRaw !== undefined) {
    if (!DECIMAL_UINT.test(request.maxGasCostRaw) || BigInt(request.maxGasCostRaw) >= UINT256_LIMIT) {
      throw new Error("maxGasCostRaw must be a non-negative integer string in wei");
    }
    maxGas = BigInt(request.maxGasCostRaw);
  } else {
    const quoted = quote.maxOriginGasRaw !== undefined && quote.maxOriginGasRaw !== null ? rawDecimalUint(quote.maxOriginGasRaw, "quote maxOriginGasRaw", refuse) : 0n;
    maxGas = quoted > 0n ? (quoted * 5n + 3n) / 4n : DEFAULT_MAX_ORIGIN_GAS_WEI;
  }
  const spend: BridgeSpend | undefined = source && {
    wallet,
    chainId: source.chainId,
    token: source.token,
    allows: (amount) => within(amount, source.decimals),
    get until() {
      return until();
    },
    ...(!opts.sponsored ? { maxGas } : {}),
  };
  const bridge = spend && new BridgeCheck(spend, refuse);
  const asked = new Set<string>();
  const done = new Set<string>();
  const once = (part: string) => {
    if (done.has(part)) refuse(`it asks for a second ${part}`);
    done.add(part);
  };

  const perpDeposit = (doc: TypedDoc) => {
    const { holder, deadline, calls } = batchCalls(doc, refuse);
    if (deadline > until() + BATCH_DEADLINE_GRACE_SECONDS) refuse("the Perps deposit outlives the quote");
    const amount = calls.length === 2 && /^0x[0-9a-fA-F]{200}$/.test(calls[1].data) ? BigInt("0x" + calls[1].data.slice(74, 138)) : 0n;
    const ok =
      depositWalletsOf(wallet).includes(holder) && amount > 0n &&
      sameHex(calls[0].target, PUSD_LOWER) && sameHex(calls[0].data, calldata("approve(address,uint256)", PERPS_EXCHANGE, amount)) &&
      sameHex(calls[1].target, PERPS_EXCHANGE) && sameHex(calls[1].data, calldata("deposit(address,uint256,address)", PUSD_LOWER, amount, wallet));
    if (!ok) refuse("it is not a deposit into this wallet's own Perps account");
    if (type === "perpDeposit") {
      if (amount !== exactUnits(request.amount, 6)) refuse("it deposits another amount");
    } else {
      // Bound hop-2 deposits after a bridge so existing deposit-wallet balance cannot be swept into Perps.
      const maxDeposit = ((cap / 10n ** 12n) * 105n) / 100n + 1n;
      if (amount > maxDeposit) refuse("it deposits more than the bridged amount");
    }
    once("perps deposit");
  };
  const perpWithdraw = (doc: TypedDoc) => {
    const m = doc.message ?? {};
    const salt = uintValue(m.salt);
    const ts = uintValue(m.ts);
    const ok =
      doc.primaryType === "Withdraw" && sameTypes(doc, WITHDRAW_TYPES) &&
      doc.domain?.name === "Polymarket" && doc.domain?.version === "1" && uintValue(doc.domain.chainId) === 137n && sameHex(doc.domain.verifyingContract, PERPS_EXCHANGE) &&
      sameHex(m.account, wallet) && sameHex(m.token, PUSD_LOWER) && uintValue(m.fee) === 0n && within(uintValue(m.amount) ?? 0n, 6) &&
      salt !== undefined && salt < UINT64_LIMIT && ts !== undefined && ts < UINT64_LIMIT &&
      depositWalletsOf(wallet).includes(String(m.to).toLowerCase());
    if (!ok) refuse("it is not a withdrawal of the approved amount to the wallet's own deposit wallet");
    once("perps withdrawal");
  };
  const withdraw = (doc: TypedDoc) => {
    const { holder, deadline, calls } = batchCalls(doc, refuse);
    if (deadline > until() + BATCH_DEADLINE_GRACE_SECONDS) refuse("the withdrawal outlives the quote");
    const amount = exactUnits(request.amount, 6);
    if (amount === undefined || !depositWalletsOf(wallet).includes(holder)) return refuse("it withdraws from another wallet");
    const want = assetOf(request.to) === "usdce"
      ? [
          { target: PUSD_LOWER, data: calldata("approve(address,uint256)", COLLATERAL_OFFRAMP_LOWER, amount) },
          { target: COLLATERAL_OFFRAMP_LOWER, data: calldata("unwrap(address,address,uint256)", USDC_E_LOWER, wallet, amount) },
        ]
      : [{ target: PUSD_LOWER, data: calldata("transfer(address,uint256)", wallet, amount) }];
    if (calls.length !== want.length || want.some((w, i) => !sameHex(w.target, calls[i].target) || !sameHex(w.data, calls[i].data))) {
      refuse("it does not pay the approved amount to the wallet itself");
    }
    once("withdrawal");
  };

  return async (next) => {
    step = next;
    if (step.type !== type) refuse(`it runs as ${step.type}`);
    if (!step.request) refuse("step has no signing request");
    const { method, params } = step.request!;
    // The same signature may be asked for again, after one the server could not use. A repeated transaction would spend twice.
    const key = JSON.stringify(step.request);
    if (asked.has(key) && method !== "eth_sendTransaction") return;
    if (method === "eth_sendTransaction") {
      if (type !== "move" || !bridge) return refuse("this route sends no transaction");
      bridge.transaction(params);
    } else {
      const doc = typedDoc(step.request!);
      if (!doc || !sameHex(params[0], wallet)) return refuse(`it asks this wallet for something other than typed data (${method})`);
      const perps = [from, to].includes("polymarket_perps");
      if (type === "withdraw") withdraw(doc);
      else if (type === "perpWithdraw" || (perps && doc.primaryType === "Withdraw" && from === "polymarket_perps")) perpWithdraw(doc);
      else if (type === "perpDeposit" || (to === "polymarket_perps" && doc.primaryType === "Batch")) perpDeposit(doc);
      else {
        const deposit = (bridge ?? refuse("this route cannot be checked")).signature(doc);
        if (deposit) {
          const providerRequestId = step.move?.providerRequestId;
          if (!(await opts.approveDeposit?.({ ...deposit, ...(providerRequestId ? { providerRequestId } : {}) }))) {
            refuse(`it pays ${deposit.to}, an address only the bridge can vouch for; pass approveDeposit to allow it`);
          }
        }
      }
    }
    asked.add(key);
  };
}
