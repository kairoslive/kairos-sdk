// On-chain intents (/v3/onchain-intents): split, merge or redeem a Polymarket position from the wallet's
// deposit wallet. Kairos builds the calls, the wallet signs twice (no gas), Kairos submits and verifies the finalized result.

import {
  SafetyCheckError,
  WaitTimeoutError,
  canonicalRaw,
  idempotencyKey,
  lowerAddress,
  marketRef,
  onChain,
  retryTransient,
  rfc3339,
  sameRequest,
  secondsFromNow,
  signWith,
  sleep,
  typedDataRequest,
  uintValue,
  unixSeconds,
  valueHash,
  type CallOptions,
  type Eip1193Request,
  type MarketRef,
} from "./common.ts";
import { depositWalletsOf } from "./bridge-checks.ts";
import { ctfPositionId } from "./ctf-positions.ts";
import { keccak256, toHex, utf8 } from "./signing/keccak.ts";
import {
  CONDITIONAL_TOKENS_LOWER,
  CTF_COLLATERAL_ADAPTER_LOWER,
  NEG_RISK_COLLATERAL_ADAPTER_LOWER,
  NEG_RISK_WCOL_LOWER,
  POSITION_MANAGER_LOWER,
  PUSD_LOWER,
  ROUTER_LOWER,
  USDC_E_LOWER,
} from "./signing/polymarket-contracts.generated.ts";
import type { WalletContext } from "./wallets.ts";

export type OnchainOperation = "split" | "merge" | "redeem";

export type OnchainIntentStatus = "needs_signatures" | "awaiting_client" | "ready" | "reconciling" | "confirmed" | "failed" | "expired" | "reverted";

const TERMINAL = new Set<OnchainIntentStatus>(["confirmed", "failed", "expired", "reverted"]);
export const isOnchainIntentFinal = (status: OnchainIntentStatus): boolean => TERMINAL.has(status);

export type OnchainToken = { kind: "erc20"; contract: string } | { kind: "erc1155"; contract: string; tokenId: string };

/** An exact token movement on the deposit wallet. */
export interface OnchainEffect {
  token: OnchainToken;
  direction: "debit" | "credit";
  amountRaw: string;
}

export interface OnchainCall {
  target: string;
  value: string;
  data: string;
}

/** The signed, immutable terms. */
export interface OnchainIntentTerms {
  contractVersion: 1;
  id: string;
  partnerId: string;
  audience: string;
  /** Opaque signed identifier. */
  executionRegion: string;
  signer: string;
  account: string;
  chainId: "137";
  market: string;
  operation: OnchainOperation;
  submissionOwner: "kairos" | "client";
  /** Pinned in the signed terms; do not substitute it. */
  submissionEndpoint: string;
  batch: { factory: string; nonce: string; deadline: string; calls: OnchainCall[] };
  effects: OnchainEffect[];
  dependencies: { intentId: string; intentHash: string; account: string; chainId: string; effects: OnchainEffect[] }[];
  maxWalletGasCostRaw: "0";
  createdAt: string;
  executeBefore: string;
}

export interface OnchainIntentView {
  intent: {
    terms: OnchainIntentTerms;
    intentHash: string;
    status: OnchainIntentStatus;
    committed: boolean;
    dispatchClaimed: boolean;
    transactionHash: string | null;
    failure?: { reason: string; failedAt: string; walletNonce?: string; execution?: unknown } | null;
    /** Set once confirmed from a finalized block. */
    proof: { transactionHash: string; blockHash: string; blockNumber: string; intentHash: string; effects: OnchainEffect[]; surplus?: OnchainEffect[]; note?: string } | null;
  };
  /** Kairos consent to the terms. */
  consentRequest: Eip1193Request;
  /** The deposit wallet's own batch authorization. */
  nativeRequest: Eip1193Request;
  /** Client submission only: add `signature` (the native signature) to `body` and POST it to `endpoint`. */
  submission: { endpoint: string; method: "POST"; kind: "deposit_wallet_batch"; body: Record<string, unknown> };
}

export interface OnchainIntentInput {
  /** The owner wallet that signs. */
  wallet: string;
  /** The wallet's Polymarket deposit wallet. Default: `tradingWallet` from `wallet.status`. */
  account?: string;
  /** A Polymarket binary market: `polymarket:0x…`, a bare condition id, or a market object. */
  market: MarketRef;
  operation: OnchainOperation;
  /** Base units (6 decimals): pUSD to split, pairs to merge, or outcome tokens to redeem. */
  amountRaw: string | bigint;
  /** Redeem only: the outcome index, 0 or 1. */
  outcome?: 0 | 1;
  /**
   * Who posts the signed batch. Default `kairos`. Never broadcast the batch from the wallet yourself: the wallet would pay
   * gas and Kairos would never confirm the intent.
   */
  submissionOwner?: "kairos" | "client";
  /** Whole seconds. Kairos submission requires 15–60 minutes. The default is 16 minutes (4 for client submission). */
  executeBefore?: Date | number | string;
  /** Intents that must confirm first, e.g. a split before a merge. */
  dependencies?: string[];
}

export interface OnchainExecuteInput {
  intentHash: string;
  consentSignature: string;
  /** Kairos submission only. */
  nativeSignature?: string;
}

export interface OnchainWaitOptions extends CallOptions {
  /** Default: the client's `timeoutMs`. */
  timeoutMs?: number;
  /** Default: the client's `pollIntervalMs`. */
  pollIntervalMs?: number;
}

export interface OnchainRunOptions extends OnchainWaitOptions {
  account?: string;
  dependencies?: string[];
  executeBefore?: Date | number | string;
  /** Default: a random UUID. Reuse it to resume the same intent. */
  idempotencyKey?: string;
}

/**
 * Polymarket binary markets on Polygon; the wallet must be set up on Polymarket.
 * Requests carry the wallet's login token (partner id) or your API key, which must own the wallet.
 */
export class OnchainIntentsClient {
  private readonly ctx: WalletContext;

  constructor(ctx: WalletContext) {
    this.ctx = ctx;
  }

  /** Prepare an intent. Sign both requests soon after: it must execute before `executeBefore`. */
  async prepare(input: OnchainIntentInput, opts: { idempotencyKey?: string } & CallOptions = {}): Promise<OnchainIntentView> {
    const body = await this.prepareBody(input, opts);
    const key = opts.idempotencyKey ?? idempotencyKey();
    if (!/^[\x21-\x7e]{1,128}$/.test(key)) throw new Error("idempotencyKey must be 1–128 visible ASCII characters");
    return this.ctx.request<OnchainIntentView>(body.wallet, "POST", "/v3/onchain-intents", { body, headers: { "idempotency-key": key }, signal: opts.signal });
  }

  get(id: string, wallet: string, opts: CallOptions = {}): Promise<OnchainIntentView> {
    return this.ctx.request<OnchainIntentView>(lowerAddress(wallet, "wallet"), "GET", intentPath(id), { signal: opts.signal });
  }

  /** Commit with the signatures. Repeating it returns the current state. */
  execute(id: string, wallet: string, input: OnchainExecuteInput, opts: CallOptions = {}): Promise<OnchainIntentView> {
    return this.ctx.request<OnchainIntentView>(lowerAddress(wallet, "wallet"), "POST", `${intentPath(id)}/execute`, { body: input, signal: opts.signal });
  }

  /** Client submission only: the transaction hash you got. A hint; Kairos confirms from the chain. */
  report(id: string, wallet: string, input: { intentHash: string; transactionHash: string }, opts: CallOptions = {}): Promise<OnchainIntentView> {
    const body = { ...input, transactionHash: input.transactionHash.toLowerCase() };
    return this.ctx.request<OnchainIntentView>(lowerAddress(wallet, "wallet"), "POST", `${intentPath(id)}/reports`, { body, signal: opts.signal });
  }

  /** Read a committed intent until it reaches a terminal state. */
  async wait(id: string, wallet: string, opts: OnchainWaitOptions = {}, last?: OnchainIntentView): Promise<OnchainIntentView> {
    const signal = this.ctx.signal(opts);
    const interval = opts.pollIntervalMs ?? this.ctx.pollIntervalMs;
    const deadline = Date.now() + (opts.timeoutMs ?? this.ctx.timeoutMs);
    const read = () => retryTransient(() => this.get(id, wallet, { signal }), deadline, interval, signal);
    let view = last ?? (await read());
    while (!isOnchainIntentFinal(view.intent.status)) {
      if (!view.intent.committed) return view;
      if (Date.now() >= deadline) throw new WaitTimeoutError(`on-chain intent ${id} is still ${view.intent.status}`, view);
      await sleep(interval, signal);
      view = await read();
    }
    return view;
  }

  /** Split `amountRaw` pUSD into that many of both outcome tokens. */
  split(wallet: string, market: MarketRef, amountRaw: string | bigint, opts: OnchainRunOptions = {}): Promise<OnchainIntentView> {
    return this.run({ wallet, market, operation: "split", amountRaw, ...pick(opts) }, opts);
  }

  /** Merge `amountRaw` of both outcome tokens back into pUSD. */
  merge(wallet: string, market: MarketRef, amountRaw: string | bigint, opts: OnchainRunOptions = {}): Promise<OnchainIntentView> {
    return this.run({ wallet, market, operation: "merge", amountRaw, ...pick(opts) }, opts);
  }

  /**
   * Redeem `amountRaw` tokens of a winning `outcome` (0 or 1) of a resolved market for pUSD. A V1 market redeems the whole
   * position at once: `amountRaw` must be the full balance of `outcome`, and any tokens of the other outcome go with it.
   */
  redeem(wallet: string, market: MarketRef, amountRaw: string | bigint, opts: OnchainRunOptions & { outcome: 0 | 1 }): Promise<OnchainIntentView> {
    return this.run({ wallet, market, operation: "redeem", outcome: opts.outcome, amountRaw, ...pick(opts) }, opts);
  }

  /** Prepare, check, sign both requests on Polygon, execute (Kairos submits) and wait until confirmed. */
  private async run(input: OnchainIntentInput, opts: OnchainRunOptions): Promise<OnchainIntentView> {
    const signal = this.ctx.signal(opts);
    const body = await this.prepareBody(input, { signal });
    let view = await this.prepare(body, { idempotencyKey: opts.idempotencyKey, signal });
    const id = view.intent.terms.id;
    if (view.intent.committed || isOnchainIntentFinal(view.intent.status)) return this.wait(id, body.wallet, opts, view);
    checkPrepared(view, body);
    const prepared = view;
    const [consentSignature, nativeSignature] = await onChain(
      this.ctx.provider,
      "0x89",
      async () => [await signWith(this.ctx.provider, prepared.consentRequest), await signWith(this.ctx.provider, prepared.nativeRequest)],
      signal,
      { signatureOnly: true },
    );
    // Execute is idempotent, so a reply lost in transit is safe to ask for again.
    const deadline = Math.min(Date.now() + (opts.timeoutMs ?? this.ctx.timeoutMs), Date.parse(prepared.intent.terms.executeBefore) + 60_000);
    const signed = { intentHash: prepared.intent.intentHash, consentSignature, nativeSignature };
    view = await retryTransient(() => this.execute(id, body.wallet, signed, { signal }), deadline, opts.pollIntervalMs ?? this.ctx.pollIntervalMs, signal);
    return this.wait(id, body.wallet, opts, view);
  }

  private async prepareBody(input: OnchainIntentInput, opts: CallOptions): Promise<PrepareBody> {
    const wallet = lowerAddress(input.wallet, "wallet");
    if ((input.operation === "redeem") !== (input.outcome !== undefined)) throw new Error("outcome is required for redeem and only for redeem");
    if (input.outcome !== undefined && input.outcome !== 0 && input.outcome !== 1) throw new Error("outcome must be 0 or 1");
    const market = marketRef(input.market);
    if (!/^(polymarket:)?0x[0-9a-fA-F]{64}$/i.test(market)) throw new Error("on-chain intents need a Polymarket market");
    let account = input.account;
    if (!account) {
      const status = await this.ctx.status(wallet, opts);
      account = status.venues?.polymarket?.tradingWallet ?? status.tradingWallet;
      if (!account) throw new Error("the wallet has no Polymarket deposit wallet yet; run wallet.setup first");
    }
    return {
      wallet,
      account: lowerAddress(account, "account"),
      market,
      operation: input.operation,
      amountRaw: canonicalRaw(input.amountRaw, "amountRaw", { positive: true }),
      ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
      submissionOwner: input.submissionOwner ?? "kairos",
      executeBefore: input.executeBefore !== undefined ? rfc3339(input.executeBefore) : secondsFromNow(input.submissionOwner === "client" ? 240 : 960),
      dependencies: input.dependencies ?? [],
    };
  }
}

interface PrepareBody {
  wallet: string;
  account: string;
  market: string;
  operation: OnchainOperation;
  amountRaw: string;
  outcome?: 0 | 1;
  submissionOwner: "kairos" | "client";
  executeBefore: string;
  dependencies: string[];
}

function pick(opts: OnchainRunOptions): Partial<OnchainIntentInput> {
  return { account: opts.account, dependencies: opts.dependencies, executeBefore: opts.executeBefore };
}

const field = (name: string, type: string) => ({ name, type });

/** The Kairos consent the server asks the signer for, rebuilt from the terms. */
export function intentConsentRequest(t: OnchainIntentTerms, intentHash: string): Eip1193Request {
  return typedDataRequest(t.signer, {
    types: {
      EIP712Domain: [field("name", "string"), field("version", "string"), field("chainId", "uint256")],
      OnchainIntent: [
        field("signer", "address"),
        field("partnerId", "string"),
        field("audience", "string"),
        field("intentId", "string"),
        field("intentHash", "bytes32"),
        field("executeBefore", "uint256"),
      ],
    },
    domain: { name: "KairosOnchainIntent", version: "1", chainId: t.chainId },
    primaryType: "OnchainIntent",
    message: { signer: t.signer, partnerId: t.partnerId, audience: t.audience, intentId: t.id, intentHash, executeBefore: unixSeconds(t.executeBefore) },
  });
}

/** The deposit wallet's batch the server asks the signer for, rebuilt from the terms. */
export function intentNativeRequest(t: OnchainIntentTerms): Eip1193Request {
  return typedDataRequest(t.signer, {
    types: {
      EIP712Domain: [field("name", "string"), field("version", "string"), field("chainId", "uint256"), field("verifyingContract", "address")],
      Batch: [field("wallet", "address"), field("nonce", "uint256"), field("deadline", "uint256"), field("calls", "Call[]")],
      Call: [field("target", "address"), field("value", "uint256"), field("data", "bytes")],
    },
    domain: { name: "DepositWallet", version: "1", chainId: t.chainId, verifyingContract: t.account },
    primaryType: "Batch",
    message: {
      wallet: t.account,
      nonce: t.batch.nonce,
      deadline: unixSeconds(t.batch.deadline),
      calls: t.batch.calls.map((c) => ({ target: c.target, value: c.value, data: c.data })),
    },
  });
}

const selector = (signature: string) => toHex(keccak256(utf8(signature))).slice(0, 10);
const APPROVE = selector("approve(address,uint256)");
const APPROVE_ALL = selector("setApprovalForAll(address,bool)");
const OPERATIONS: Record<OnchainOperation, { target: string; selector: string; amountWord: number }[]> = {
  split: [
    { target: CTF_COLLATERAL_ADAPTER_LOWER, selector: selector("splitPosition(address,bytes32,bytes32,uint256[],uint256)"), amountWord: 4 },
    { target: NEG_RISK_COLLATERAL_ADAPTER_LOWER, selector: selector("splitPosition(address,bytes32,bytes32,uint256[],uint256)"), amountWord: 4 },
    { target: ROUTER_LOWER, selector: selector("split(bytes31,uint256)"), amountWord: 1 },
  ],
  merge: [
    { target: CTF_COLLATERAL_ADAPTER_LOWER, selector: selector("mergePositions(address,bytes32,bytes32,uint256[],uint256)"), amountWord: 4 },
    { target: NEG_RISK_COLLATERAL_ADAPTER_LOWER, selector: selector("mergePositions(address,bytes32,bytes32,uint256[],uint256)"), amountWord: 4 },
    { target: ROUTER_LOWER, selector: selector("merge(bytes31,uint256)"), amountWord: 1 },
  ],
  redeem: [{ target: ROUTER_LOWER, selector: selector("redeem(bytes31,uint256,uint256)"), amountWord: 2 }],
};

/** Contracts that trading itself needs an unlimited pUSD approval for. Approving one for less would stop orders. */
const UNLIMITED_SPENDERS = new Set([NEG_RISK_COLLATERAL_ADAPTER_LOWER, ROUTER_LOWER]);
const UNLIMITED = 2n ** 256n - 1n;

/** The tokens each V1 adapter's positions are backed by. */
const V1_COLLATERAL: Record<string, string> = {
  [CTF_COLLATERAL_ADAPTER_LOWER]: USDC_E_LOWER,
  [NEG_RISK_COLLATERAL_ADAPTER_LOWER]: NEG_RISK_WCOL_LOWER,
};
const SAFE_BATCH_TRANSFER = selector("safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)");
const REDEEM_POSITIONS = selector("redeemPositions(address,bytes32,bytes32,uint256[])");
const encodeWords = (sel: string, ...words: bigint[]) => sel + words.map((v) => v.toString(16).padStart(64, "0")).join("");

/**
 * A V1 redemption: approve the adapter, move the exact balances of this market's two tokens to it, redeem. Returns the
 * tokens that leave, or why it is not that. The token ids are derived here, so no other market's tokens can be moved.
 */
function checkV1Redeem(calls: OnchainCall[], body: PrepareBody): { leaving: { tokenId: string; amountRaw: string }[]; maxPayout: bigint } | string {
  if (
    calls.length !== 3 ||
    calls.some((c) => !c || c.value !== "0" || typeof c.target !== "string" || typeof c.data !== "string" || !/^0x([0-9a-f]{2})+$/.test(c.data.toLowerCase()))
  ) {
    return "the batch is not a V1 redemption";
  }
  const [approval, pin, redeem] = calls.map((c) => ({ target: c.target.toLowerCase(), data: c.data.toLowerCase() }));
  const adapter = redeem.target;
  if (!Object.hasOwn(V1_COLLATERAL, adapter)) return "the batch redeems through another contract";
  const condition = body.market.toLowerCase().replace(/^polymarket:/, "");
  const ids = ([0, 1] as const).map((i) => ctfPositionId(V1_COLLATERAL[adapter], condition, i));
  const balances = [word(pin.data, 9), word(pin.data, 10)];
  if (balances[0] === undefined || balances[1] === undefined) return "the batch moves other tokens";
  if (balances[body.outcome ?? -1] !== BigInt(body.amountRaw)) return "the batch redeems another amount or outcome";
  if (approval.target !== CONDITIONAL_TOKENS_LOWER || approval.data !== encodeWords(APPROVE_ALL, BigInt(adapter), 1n)) return "the batch approves something else";
  const transfer = encodeWords(SAFE_BATCH_TRANSFER, BigInt(body.account), BigInt(adapter), 160n, 256n, 352n, 2n, ids[0], ids[1], 2n, balances[0], balances[1], 0n);
  if (pin.target !== CONDITIONAL_TOKENS_LOWER || pin.data !== transfer) return "the batch moves other tokens";
  if (redeem.data !== encodeWords(REDEEM_POSITIONS, BigInt(PUSD_LOWER), 0n, BigInt(condition), 128n, 2n, 1n, 2n)) return "the batch redeems something else";
  return {
    leaving: ids.map((id, i) => ({ tokenId: id.toString(), amountRaw: balances[i]!.toString() })).filter((t) => t.amountRaw !== "0"),
    maxPayout: balances[0] + balances[1],
  };
}

/** The 32-byte argument word `i` of calldata, as a bigint. */
function word(data: string, i: number): bigint | undefined {
  const hex = data.slice(10 + 64 * i, 74 + 64 * i);
  return hex.length === 64 ? BigInt("0x" + hex) : undefined;
}

/** The batch must be the server's own calls: an optional split approval (omitted when allowance suffices), or operator approval, then the operation for exactly the amount. */
function checkCalls(calls: OnchainCall[], body: PrepareBody): string | undefined {
  const splitWithoutApproval = body.operation === "split" && calls.length === 1;
  if ((!splitWithoutApproval && calls.length !== 2) || calls.some((c) => c.value !== "0" || !/^0x([0-9a-f]{2})+$/.test(c.data))) {
    return "the batch is not an approval and one operation";
  }
  const normalized = calls.map((c) => ({ target: c.target.toLowerCase(), selector: c.data.slice(0, 10), data: c.data }));
  const approval = splitWithoutApproval ? undefined : normalized[0];
  const op = splitWithoutApproval ? normalized[0] : normalized[1];
  const amount = BigInt(body.amountRaw);
  const known = OPERATIONS[body.operation].find((o) => o.target === op.target && o.selector === op.selector);
  if (!known || word(op.data, known.amountWord) !== amount) return "the batch runs another operation";
  const condition = BigInt(body.market.toLowerCase().replace(/^polymarket:/, ""));
  const modern = op.target === ROUTER_LOWER;
  const conditionWord = modern ? 0 : 2;
  if (word(op.data, conditionWord) !== condition || (modern && (condition & 255n) !== 0n)) return "the batch uses another condition";
  const validArgs = modern
    ? op.data.length === 10 + 64 * (known.amountWord + 1)
    : op.data.length === 10 + 64 * 8 && word(op.data, 0) === BigInt(PUSD_LOWER) && word(op.data, 1) === 0n
      && word(op.data, 3) === 160n && word(op.data, 5) === 2n && word(op.data, 6) === 1n && word(op.data, 7) === 2n;
  if (!validArgs) return "the batch changes the collateral, parent, or outcome set";
  if (body.operation === "redeem" && word(op.data, 1) !== BigInt(body.outcome ?? -1)) return "the batch redeems another outcome";
  if (!approval) return undefined;
  const operator = word(approval.data, 0);
  if (operator !== BigInt(op.target)) return "the batch approves another operator";
  const positions = op.target === ROUTER_LOWER ? POSITION_MANAGER_LOWER : CONDITIONAL_TOKENS_LOWER;
  const approvalOk =
    body.operation === "split"
      ? approval.target === PUSD_LOWER && approval.selector === APPROVE && approval.data.length === 138
        && (word(approval.data, 1) === amount || (word(approval.data, 1) === UNLIMITED && UNLIMITED_SPENDERS.has(op.target)))
      : approval.target === positions && approval.selector === APPROVE_ALL && word(approval.data, 1) === 1n && approval.data.length === 138;
  return approvalOk ? undefined : "the batch approves something else";
}

/** Refuse an intent that is not what was asked for. Throws before anything is signed. */
function checkPrepared(view: OnchainIntentView, body: PrepareBody): void {
  const t = view.intent?.terms;
  const refuse = (why: string): never => {
    throw new SafetyCheckError(`refusing to sign on-chain intent ${String(t?.id ?? "")}: ${why}`, view);
  };
  if (!t || !t.batch || !Array.isArray(t.batch.calls) || !Array.isArray(t.effects) || !Array.isArray(t.dependencies)) refuse("its terms are malformed");
  const lc = (s: unknown) => String(s ?? "").toLowerCase();
  if (lc(t.signer) !== body.wallet) refuse("it is for another wallet");
  if (lc(t.account) !== body.account || !depositWalletsOf(body.wallet).includes(lc(t.account))) refuse("it uses another account");
  if (t.chainId !== "137") refuse("it is for another chain");
  if (t.operation !== body.operation) refuse(`operation changed to ${t.operation}`);
  if (t.submissionOwner !== body.submissionOwner) refuse("submission owner changed");
  if (lc(t.market).replace(/^polymarket:/, "") !== lc(body.market).replace(/^polymarket:/, "")) refuse(`market changed to ${t.market}`);
  if (t.maxWalletGasCostRaw !== "0") refuse("the wallet would pay gas");
  if (uintValue(t.batch.nonce) === undefined) refuse("its batch nonce is malformed");
  const executeBefore = Date.parse(t.executeBefore);
  const batchDeadline = Date.parse(t.batch.deadline);
  if (!(executeBefore > Date.now() && batchDeadline === executeBefore && executeBefore <= Date.parse(body.executeBefore))) refuse("its deadline differs from the requested deadline");
  if (JSON.stringify(t.dependencies.map((d) => d.intentId)) !== JSON.stringify(body.dependencies)) refuse("its prerequisites differ");
  const debits = t.effects.filter((e) => e?.direction === "debit");
  if (body.operation === "redeem" && t.batch.calls.length === 3) {
    const v1 = checkV1Redeem(t.batch.calls, body);
    if (typeof v1 === "string") return refuse(v1);
    const credits = t.effects.filter((e) => e?.direction === "credit");
    const credit = credits.length === 1 ? credits[0] : undefined;
    const payout = typeof credit?.amountRaw === "string" && /^[1-9][0-9]*$/.test(credit.amountRaw) ? BigInt(credit.amountRaw) : undefined;
    if (
      t.effects.length !== debits.length + credits.length ||
      !credit ||
      credit.token?.kind !== "erc20" ||
      lc(credit.token.contract) !== PUSD_LOWER ||
      payout === undefined ||
      payout > v1.maxPayout
    ) {
      refuse("its effects do not pay pUSD for this redemption");
    }
    const named = debits.map((e) => (e?.token?.kind === "erc1155" && lc(e.token.contract) === CONDITIONAL_TOKENS_LOWER ? `${e.token.tokenId}:${e.amountRaw}` : "other"));
    if (JSON.stringify(named) !== JSON.stringify(v1.leaving.map((l) => `${l.tokenId}:${l.amountRaw}`))) refuse("its effects differ from the tokens it moves");
  } else {
    if (!debits.length || debits.some((e) => e.amountRaw !== body.amountRaw)) refuse("it debits a different amount");
    const calls = checkCalls(t.batch.calls, body);
    if (calls) refuse(calls);
  }
  let hash: string | undefined;
  try {
    hash = valueHash(t);
  } catch {
    refuse("its terms are malformed");
  }
  if (hash !== view.intent.intentHash) refuse("its intentHash does not match the terms");
  if (!sameRequest(view.consentRequest, intentConsentRequest(t, hash!))) refuse("the consent does not name this intent");
  if (!sameRequest(view.nativeRequest, intentNativeRequest(t))) refuse("the batch differs from the terms");
}

function intentPath(id: string): string {
  return `/v3/onchain-intents/${encodeURIComponent(id)}`;
}
