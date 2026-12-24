// What a bridge may ask a wallet to sign or send. Each shape is pinned to its contracts, so a request can take at most
// the approved amount, once, and only into Relay's or Across's escrow in the wallet's own name.

import { exactUnits, sameHex, uintValue, type TypedDoc } from "./common.ts";
import { DEPOSIT_WALLET_FACTORY_LOWER, PUSD_LOWER } from "./signing/polymarket-contracts.generated.ts";
import { addressWord, concat, fromHex, keccak256, toHex, uint256, utf8 } from "./signing/keccak.ts";
import { CONTRACT_DOMAIN, sameTypes, typedDataDigest, type TypeTable } from "./typed-data.ts";

export type Refuse = (why: string) => never;

const RELAY_APPROVAL_PROXY = "0x5567954cd026cebfe486062cb75848e0f1c12e58";
const RELAY_ROUTER = "0x0729e2a4716d9f7dd17858d5d504426d228697f7";
const RELAY_DEPOSITORY = "0x4cd00e387622c35bddb9b4c962c136462338bc31";
const RELAY_HYPERCORE_DEPOSITORY = "0x66cf0aace1b4e562593bec10ec7868fba9932224";
const ACROSS_ADAPTER = "0xc3c54deb984e847949cb0400e0bada8103e1f069";
export const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
/** USDC.e on Tempo. */
export const TEMPO_USDCE = "0x20c000000000000000000000b9537d11c60e8b50";
/** HyperCore's spot USDC, a 16-byte token id rather than an address. */
export const HYPERCORE_USDC = "0x6d1e7cde53ba9467b783cb7c530ce054";
export const BNB_USDT = "0x55d398326f99059ff775485246999027b3197955";
const ZERO_ADDRESS = "0x" + "00".repeat(20);

const CALL3: TypeTable = { Call3Value: [["target", "address"], ["allowFailure", "bool"], ["value", "uint256"], ["callData", "bytes"]] };
const MULTICALL_TYPES: TypeTable = {
  EIP712Domain: CONTRACT_DOMAIN,
  MulticallAuthorization: [
    ["from", "address"], ["relayer", "address"], ["msgValue", "uint256"], ["refundTo", "address"], ["nftRecipient", "address"],
    ["metadata", "bytes"], ["fundingIndex", "uint256"], ["calls", "Call3Value[]"], ["funding", "FundingAuthorization[]"],
  ],
  ...CALL3,
  FundingAuthorization: [["token", "address"], ["from", "address"], ["value", "uint256"], ["validAfter", "uint256"], ["validBefore", "uint256"]],
};
const PERMIT_TYPES: TypeTable = {
  EIP712Domain: CONTRACT_DOMAIN,
  ReceiveWithAuthorization: [["from", "address"], ["to", "address"], ["value", "uint256"], ["validAfter", "uint256"], ["validBefore", "uint256"], ["nonce", "bytes32"]],
};
const PERMIT2_TYPES: TypeTable = {
  EIP712Domain: [["name", "string"], ["chainId", "uint256"], ["verifyingContract", "address"]],
  PermitBatchWitnessTransferFrom: [["permitted", "TokenPermissions[]"], ["spender", "address"], ["nonce", "uint256"], ["deadline", "uint256"], ["witness", "RelayerWitness"]],
  TokenPermissions: [["token", "address"], ["amount", "uint256"]],
  RelayerWitness: [["relayer", "address"], ["msgValue", "uint256"], ["refundTo", "address"], ["nftRecipient", "address"], ["metadata", "bytes"], ["call3Values", "Call3Value[]"]],
  ...CALL3,
};
const MAPPING_TYPES: TypeTable = {
  EIP712Domain: CONTRACT_DOMAIN,
  NonceMapping: [["chainId", "string"], ["wallet", "address"], ["depositor", "address"], ["id", "bytes32"], ["nonce", "uint256"]],
};
const SPOT_SEND = "HyperliquidTransaction:SpotSend";
const SEND_ASSET = "HyperliquidTransaction:SendAsset";
const SPOT_SEND_TYPES: TypeTable = {
  EIP712Domain: CONTRACT_DOMAIN,
  [SPOT_SEND]: [["hyperliquidChain", "string"], ["destination", "string"], ["token", "string"], ["amount", "string"], ["time", "uint64"]],
};
const SEND_ASSET_TYPES: TypeTable = {
  EIP712Domain: CONTRACT_DOMAIN,
  [SEND_ASSET]: [
    ["hyperliquidChain", "string"], ["destination", "string"], ["sourceDex", "string"], ["destinationDex", "string"],
    ["token", "string"], ["amount", "string"], ["fromSubAccount", "string"], ["nonce", "uint64"],
  ],
};
const BATCH_TYPES: TypeTable = {
  EIP712Domain: CONTRACT_DOMAIN,
  Batch: [["wallet", "address"], ["nonce", "uint256"], ["deadline", "uint256"], ["calls", "Call[]"]],
  Call: [["target", "address"], ["value", "uint256"], ["data", "bytes"]],
};

const selector = (signature: string) => toHex(keccak256(utf8(signature))).slice(0, 10);
const APPROVE = selector("approve(address,uint256)");
const TRANSFER = selector("transfer(address,uint256)");
const DEPOSIT = selector("depositErc20(address,address,uint256,bytes32)");
const DEPOSIT_ALL = selector("depositErc20(address,address,bytes32)");
const SWEEP = selector("cleanupErc20sViaCall(address[],address[],bytes[],uint256[])");
const STORE = selector("store(bytes32,address,uint256)");

/** Calldata from a selector and its static words: addresses, amounts, or 32-byte hex as it stands. */
export function calldata(signature: string, ...words: (string | bigint)[]): string {
  const sel = signature.startsWith("0x") ? signature : selector(signature);
  return sel + words.map((w) => (typeof w === "bigint" ? toHex(uint256(w)).slice(2) : w.replace(/^0x/, "").toLowerCase().padStart(64, "0"))).join("");
}

/** The words of static calldata with this selector, or undefined for anything else. */
function wordsOf(data: unknown, sel: string, count: number): string[] | undefined {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]+$/.test(data) || data.length !== 10 + 64 * count || !sameHex(data.slice(0, 10), sel)) return undefined;
  return Array.from({ length: count }, (_, i) => "0x" + data.slice(10 + 64 * i, 74 + 64 * i).toLowerCase());
}

/** `transfer(to, amount)` calldata read back. */
export function readTransfer(data: unknown): { to: string; amount: bigint } | undefined {
  const words = wordsOf(data, TRANSFER, 2);
  return words && /^0x0{24}/.test(words[0]) ? { to: "0x" + words[0].slice(26), amount: BigInt(words[1]) } : undefined;
}

/** `approve(spender, amount)` calldata read back. */
export function readApproval(data: unknown): { spender: string; amount: bigint } | undefined {
  const words = wordsOf(data, APPROVE, 2);
  return words && /^0x0{24}/.test(words[0]) ? { spender: "0x" + words[0].slice(26), amount: BigInt(words[1]) } : undefined;
}

// Fields that change nothing about what a transaction does. Anything else (an `authorizationList`, say) is refused.
const TX_FIELDS = new Set(["from", "to", "value", "data", "chainId", "nonce", "gas", "maxFeePerGas", "maxPriorityFeePerGas"]);
const GAS_AND_NONCE_FIELDS = ["nonce", "gas", "maxFeePerGas", "maxPriorityFeePerGas"] as const;
const isAddress = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const isHexBytes = (v: unknown): v is string => typeof v === "string" && /^0x([0-9a-fA-F]{2})*$/.test(v);
const isBytes32 = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
// Deposit wallet batches add a relay window over the funding deadline (default 9 minutes on the server).
const BATCH_DEADLINE_GRACE_SECONDS = 1800n;

/** A plain zero-value call the wallet sends on `chainId`, or a refusal. */
export function plainCall(
  params: unknown[],
  wallet: string,
  chainId: bigint,
  refuse: Refuse,
  opts: { requireGas?: boolean; forbidGas?: boolean } = {},
): { to: string; data: string; gas: bigint } {
  const tx = params[0] as Record<string, unknown> | undefined;
  if (!Array.isArray(params) || params.length !== 1 || !tx || typeof tx !== "object" || Array.isArray(tx)) return refuse("the transaction is malformed");
  const extra = Object.keys(tx).find((k) => !TX_FIELDS.has(k));
  if (extra) refuse(`the transaction sets ${extra}`);
  if (!sameHex(tx.from, wallet)) refuse("the transaction is for another wallet");
  if (tx.chainId === undefined || uintValue(tx.chainId) !== chainId) refuse("the transaction is for another chain");
  if (tx.value !== undefined && uintValue(tx.value) !== 0n) refuse("the transaction sends native coin");
  if (!isAddress(tx.to) || !isHexBytes(tx.data)) return refuse("the transaction is malformed");
  const parsed: Partial<Record<(typeof GAS_AND_NONCE_FIELDS)[number], bigint>> = {};
  for (const field of GAS_AND_NONCE_FIELDS) {
    if (tx[field] === undefined) continue;
    if (opts.forbidGas) refuse(`the transaction sets ${field}`);
    const n = uintValue(tx[field]);
    if (n === undefined) refuse(`the transaction has a malformed ${field}`);
    parsed[field] = n;
  }
  if (opts.requireGas && (parsed.gas === undefined || parsed.maxFeePerGas === undefined)) refuse("the transaction does not bound its gas");
  if (parsed.maxPriorityFeePerGas !== undefined && parsed.maxFeePerGas !== undefined && parsed.maxPriorityFeePerGas > parsed.maxFeePerGas) {
    refuse("the transaction priority fee exceeds maxFeePerGas");
  }
  return { to: tx.to, data: tx.data, gas: (parsed.gas ?? 0n) * (parsed.maxFeePerGas ?? 0n) };
}

function pinnedDomain(doc: TypedDoc, chainId: bigint, contract: string): boolean {
  return uintValue(doc.domain?.chainId) === chainId && sameHex(doc.domain?.verifyingContract, contract);
}

/** The calls of a Polymarket deposit wallet's batch, all of zero value, and the wallet that runs them. */
export function batchCalls(doc: TypedDoc, refuse: Refuse): { holder: string; nonce: bigint; deadline: bigint; calls: { target: string; data: string }[] } {
  const holder = doc.message?.wallet;
  const nonce = uintValue(doc.message?.nonce);
  const deadline = uintValue(doc.message?.deadline);
  const calls = doc.message?.calls as { target?: unknown; value?: unknown; data?: unknown }[] | undefined;
  if (doc.primaryType !== "Batch" || !sameTypes(doc, BATCH_TYPES) || doc.domain?.name !== "DepositWallet" || doc.domain?.version !== "1" ||
    !isAddress(holder) || !pinnedDomain(doc, 137n, holder) || nonce === undefined || deadline === undefined || deadline === 0n || !Array.isArray(calls) ||
    calls.some((c) => !isAddress(c?.target) || !isHexBytes(c.data) || uintValue(c.value) !== 0n)) {
    return refuse("it is not a deposit wallet batch");
  }
  return { holder: holder.toLowerCase(), nonce, deadline, calls: calls as { target: string; data: string }[] };
}

/** A source the wallet lets a bridge spend from, and how much. */
export interface BridgeSpend {
  wallet: string;
  /** Decimal chain id; `1337` is HyperCore. */
  chainId: string;
  token: string;
  /** Whether this many base units may leave the source. */
  allows(amount: bigint): boolean;
  /** Unix seconds: no permit may outlive this. */
  until: bigint;
  /** Wei: the most gas the wallet's own transactions may pay. */
  maxGas?: bigint;
}

/**
 * pUSD about to leave a Polymarket deposit wallet for a single-use bridge address. The bridge names that address, so the
 * SDK cannot tell whose it is: look it up with the bridge (Relay, by `providerRequestId`) before approving.
 */
export interface BridgeDeposit {
  chainId: "137";
  token: string;
  from: string;
  to: string;
  amountRaw: string;
  /** The bridge provider's request id, as Kairos reports it. */
  providerRequestId?: string;
}

/** Asked before a pUSD deposit is signed. Without it, or on false, the SDK refuses to sign. */
export type ApproveDeposit = (deposit: BridgeDeposit) => boolean | Promise<boolean>;

type Part = "multicall" | "permit" | "permit2" | "mapping" | "transfer" | "batch" | "reset" | "approve" | "deposit";

/** Checks one bridge's requests as they come. Every part may be asked for once, so nothing is spent twice. */
export class BridgeCheck {
  private readonly seen = new Set<Part>();
  private readonly spend: BridgeSpend;
  private readonly refuse: Refuse;
  private multicallDigest?: string;
  private multicallAmount?: bigint;
  private multicallValidBefore?: bigint;
  private hyperNonce?: bigint;
  private approved?: { spender: string; amount: bigint };
  private gas = 0n;

  constructor(spend: BridgeSpend, refuse: Refuse) {
    this.spend = spend;
    this.refuse = refuse;
  }

  /** Refuse typed data that is not this source's next part. Returns the deposit when its payee needs the caller's word. */
  signature(doc: TypedDoc): BridgeDeposit | undefined {
    const { chainId, token } = this.spend;
    const pusd = chainId === "137" && sameHex(token, PUSD_LOWER);
    if (pusd) return this.batch(doc);
    if (chainId === "1337") return doc.primaryType === "NonceMapping" ? this.mapping(doc) : this.hyperTransfer(doc);
    if (chainId === "4217") return this.permit2(doc);
    if (chainId === "137" || chainId === "42161") return doc.primaryType === "MulticallAuthorization" ? this.multicall(doc) : this.permit(doc);
    return this.refuse(`a signature cannot spend from chain ${chainId}`);
  }

  /** Refuse a transaction that is not this source's next approval or deposit. */
  transaction(params: unknown[]): void {
    const { wallet, chainId, token, maxGas } = this.spend;
    const call = plainCall(params, wallet, BigInt(chainId), this.refuse, { requireGas: maxGas !== undefined });
    this.gas += call.gas;
    if (maxGas !== undefined && this.gas > maxGas) this.refuse("its gas exceeds the approved limit");
    if (this.seen.has("deposit")) this.refuse("it asks for another transaction after its deposit");
    const approval = readApproval(call.data);
    if (approval) {
      if (!sameHex(call.to, token) || ![RELAY_DEPOSITORY, ACROSS_ADAPTER].some((s) => sameHex(s, approval.spender))) this.refuse("it approves something else");
      if (approval.amount === 0n) {
        if (this.approved) this.refuse("it resets approval after approving");
        return this.once("reset");
      }
      this.amount(approval.amount);
      this.once("approve");
      this.approved = approval;
      return;
    }
    const relay = wordsOf(call.data, DEPOSIT, 4);
    const across = wordsOf(call.data, STORE, 3);
    const escrow = relay ? RELAY_DEPOSITORY : ACROSS_ADAPTER;
    const [paid, amount, orderId] = relay ? [relay[1], relay[2], relay[3]] : across ? [across[1], across[2], across[0]] : [];
    if (!sameHex(call.to, escrow) || !isWord(paid, token) || (relay && !isWord(relay[0], wallet)) || !orderId || BigInt(orderId) === 0n) {
      this.refuse("it does not deposit into the bridge for this wallet");
    }
    this.amount(BigInt(amount!));
    if (this.approved && (this.approved.amount !== BigInt(amount!) || !sameHex(this.approved.spender, escrow))) this.refuse("its deposit differs from its approval");
    this.once("deposit");
  }

  /** True once every part of this source's bridge was checked. */
  complete(): boolean {
    const sets: Part[][] = [["multicall", "permit"], ["permit2"], ["mapping", "transfer"], ["batch"], ["deposit"]];
    return sets.some((parts) => parts.every((p) => this.seen.has(p)));
  }

  private once(part: Part): void {
    if (this.seen.has(part)) this.refuse(`it asks for a second ${part}`);
    this.seen.add(part);
  }

  private amount(value: unknown): bigint {
    const n = typeof value === "bigint" ? value : uintValue(value);
    if (n === undefined || n <= 0n || !this.spend.allows(n)) return this.refuse(`it moves ${String(value)}, not the approved amount`);
    return n;
  }

  private expires(value: unknown): bigint {
    const at = uintValue(value);
    if (at === undefined || at > this.spend.until) this.refuse("it stays valid for too long");
    return at;
  }

  /** The proxy's calls: either sweep the pulled amount into the depository, or approve and deposit exactly it. */
  private depositCalls(raw: unknown, amount: bigint, sweepOnly: boolean): "sweep" | "deposit" {
    const { wallet, token } = this.spend;
    const calls = raw as { target?: unknown; allowFailure?: unknown; value?: unknown; callData?: unknown }[];
    if (!Array.isArray(calls) || calls.length < 1 || calls.length > 2 || calls.some((c) => c?.allowFailure !== false || uintValue(c.value) !== 0n)) {
      return this.refuse("its calls are not a bridge deposit");
    }
    const last = calls[calls.length - 1];
    if (calls.length === 1 && sameHex(last.target, RELAY_ROUTER) && sameHex(last.callData, sweepData(wallet, token, last.callData))) return "sweep";
    const deposit = wordsOf(last.callData, DEPOSIT, 4);
    const deposited = !sweepOnly && sameHex(last.target, RELAY_DEPOSITORY) && !!deposit && isWord(deposit[0], wallet) && isWord(deposit[1], token) && BigInt(deposit[2]) === amount;
    const approval = calls.length === 2 ? readApproval(calls[0].callData) : undefined;
    const approves = calls.length === 1 || (!!approval && sameHex(calls[0].target, token) && sameHex(approval.spender, RELAY_DEPOSITORY) && approval.amount === amount);
    if (!deposited || !approves) return this.refuse("its calls are not a bridge deposit for this wallet");
    return "deposit";
  }

  private multicall(doc: TypedDoc): undefined {
    const { wallet, chainId, token } = this.spend;
    const m = doc.message ?? {};
    if (!sameTypes(doc, MULTICALL_TYPES) || doc.domain?.name !== "RelayApprovalProxy" || doc.domain?.version !== "3.1" ||
      !pinnedDomain(doc, BigInt(chainId), RELAY_APPROVAL_PROXY)) {
      this.refuse("it is not for the bridge's approval proxy");
    }
    const funding = Array.isArray(m.funding) && m.funding.length === 1 ? (m.funding[0] as Record<string, unknown>) : undefined;
    if (!funding || !sameHex(m.from, wallet) || !isAddress(m.relayer) || sameHex(m.relayer, ZERO_ADDRESS) || !isHexBytes(m.metadata) ||
      uintValue(m.msgValue) !== 0n || uintValue(m.fundingIndex) !== 0n || !sameHex(funding.token, token) || !sameHex(funding.from, wallet) ||
      uintValue(funding.validAfter) !== 0n) {
      return this.refuse("it moves something else");
    }
    const amount = this.amount(funding.value);
    const validBefore = this.expires(funding.validBefore);
    const kind = this.depositCalls(m.calls, amount, false);
    // A sweep leaves nothing behind, so its leftovers may go to the solver; otherwise they are the wallet's.
    const expectedRefund = kind === "sweep" ? m.relayer : wallet;
    if (!(sameHex(m.refundTo, expectedRefund) && sameHex(m.nftRecipient, expectedRefund))) this.refuse("it refunds another address");
    let digest: string;
    try {
      digest = typedDataDigest(doc);
    } catch {
      return this.refuse("its deposit authorization is malformed");
    }
    this.once("multicall");
    this.multicallDigest = digest;
    this.multicallAmount = amount;
    this.multicallValidBefore = validBefore;
  }

  private permit(doc: TypedDoc): undefined {
    const { wallet, chainId, token } = this.spend;
    const m = doc.message ?? {};
    if (doc.primaryType !== "ReceiveWithAuthorization") this.refuse(`it signs an unknown ${String(doc.primaryType)}`);
    if (!sameTypes(doc, PERMIT_TYPES) || doc.domain?.version !== "2" || !pinnedDomain(doc, BigInt(chainId), token)) {
      this.refuse("it is not a permit for the source token");
    }
    if (!sameHex(m.from, wallet) || !sameHex(m.to, RELAY_APPROVAL_PROXY) || uintValue(m.validAfter) !== 0n) this.refuse("it moves something else");
    const amount = this.amount(m.value);
    const validBefore = this.expires(m.validBefore);
    // The nonce ties the permit to the calls checked above; any other nonce could hide different ones.
    if (!this.multicallDigest || !sameHex(m.nonce, this.multicallDigest) || amount !== this.multicallAmount || validBefore !== this.multicallValidBefore) {
      this.refuse("its permit is not tied to the checked deposit");
    }
    this.once("permit");
  }

  private permit2(doc: TypedDoc): undefined {
    const { token } = this.spend;
    const m = doc.message ?? {};
    if (doc.primaryType !== "PermitBatchWitnessTransferFrom") this.refuse(`it signs an unknown ${String(doc.primaryType)}`);
    if (!sameTypes(doc, PERMIT2_TYPES) || doc.domain?.name !== "Permit2" || !pinnedDomain(doc, 4217n, PERMIT2)) {
      this.refuse("it is not a Permit2 transfer on Tempo");
    }
    const permitted = m.permitted as { token?: unknown; amount?: unknown }[] | undefined;
    const witness = m.witness as Record<string, unknown> | undefined;
    if (!Array.isArray(permitted) || permitted.length !== 1 || !sameHex(permitted[0].token, token) || !sameHex(m.spender, RELAY_APPROVAL_PROXY) ||
      uintValue(m.nonce) === undefined || !witness || !isAddress(witness.relayer) || sameHex(witness.relayer, ZERO_ADDRESS) || !isHexBytes(witness.metadata) ||
      !sameHex(witness.refundTo, witness.relayer) || !sameHex(witness.nftRecipient, witness.relayer) || uintValue(witness.msgValue) !== 0n) {
      return this.refuse("it moves something else");
    }
    const amount = this.amount(permitted[0].amount);
    this.expires(m.deadline);
    this.depositCalls(witness.call3Values, amount, true);
    this.once("permit2");
  }

  private mapping(doc: TypedDoc): undefined {
    const m = doc.message ?? {};
    const { wallet } = this.spend;
    if (!sameTypes(doc, MAPPING_TYPES) || doc.domain?.name !== "RelayNonceMapping" || doc.domain?.version !== "2" || !pinnedDomain(doc, 1n, ZERO_ADDRESS) ||
      m.chainId !== "hyperliquid" || !sameHex(m.wallet, wallet) || !sameHex(m.depositor, wallet) || !isBytes32(m.id) || BigInt(m.id) === 0n) {
      this.refuse("it maps a deposit of another wallet");
    }
    const nonce = uintValue(m.nonce);
    if (nonce === undefined || nonce >= 1n << 64n) return this.refuse("its deposit nonce is malformed");
    this.once("mapping");
    this.hyperNonce = nonce;
  }

  private hyperTransfer(doc: TypedDoc): undefined {
    const m = doc.message ?? {};
    const spot = doc.primaryType === SPOT_SEND;
    if (!spot && doc.primaryType !== SEND_ASSET) this.refuse(`it signs an unknown ${String(doc.primaryType)}`);
    if (!sameTypes(doc, spot ? SPOT_SEND_TYPES : SEND_ASSET_TYPES) || doc.domain?.name !== "HyperliquidSignTransaction" || doc.domain?.version !== "1" ||
      !pinnedDomain(doc, 42161n, ZERO_ADDRESS)) {
      this.refuse("it is not a Hyperliquid transfer");
    }
    const dexes = spot || (["", "spot"].includes(String(m.sourceDex)) && ["", "spot"].includes(String(m.destinationDex)) && m.fromSubAccount === "");
    if (m.hyperliquidChain !== "Mainnet" || !sameHex(m.destination, RELAY_HYPERCORE_DEPOSITORY) || !sameHex(m.token, `USDC:${HYPERCORE_USDC}`) || !dexes) {
      this.refuse("it pays something other than the bridge");
    }
    this.amount(typeof m.amount === "string" ? exactUnits(m.amount, 8) : undefined);
    if (this.hyperNonce === undefined || uintValue(spot ? m.time : m.nonce) !== this.hyperNonce) this.refuse("its transfer is not tied to the mapped deposit");
    this.once("transfer");
  }

  private batch(doc: TypedDoc): BridgeDeposit {
    const { holder, deadline, calls } = batchCalls(doc, this.refuse);
    if (!depositWalletsOf(this.spend.wallet).includes(holder)) this.refuse("it spends another wallet's pUSD");
    if (deadline > this.spend.until + BATCH_DEADLINE_GRACE_SECONDS) this.refuse("it stays valid for too long");
    const transfer = calls.length === 1 && sameHex(calls[0].target, PUSD_LOWER) ? readTransfer(calls[0].data) : undefined;
    if (!transfer || sameHex(transfer.to, ZERO_ADDRESS)) return this.refuse("it is not a single pUSD transfer");
    this.amount(transfer.amount);
    this.once("batch");
    return { chainId: "137", token: PUSD_LOWER, from: holder, to: transfer.to, amountRaw: transfer.amount.toString() };
  }
}

function isWord(word: string | undefined, address: string): boolean {
  return word !== undefined && sameHex(word, "0x" + address.slice(2).padStart(64, "0"));
}

/** Relay's sweep of the whole pulled balance into its depository for `wallet`, with the order id of `asked`. */
function sweepData(wallet: string, token: string, asked: unknown): string {
  const head = calldata(SWEEP, 0x80n, 0xc0n, 0x100n, 0x1e0n, 1n, token, 1n, RELAY_DEPOSITORY, 1n, 0x20n, 0x64n);
  const deposit = calldata(DEPOSIT_ALL, wallet, token).slice(2);
  const at = head.length + deposit.length;
  const orderId = typeof asked === "string" ? asked.slice(at, at + 64).toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(orderId) || BigInt("0x" + orderId) === 0n) return "";
  // 100 bytes of deposit calldata pad to 128, then a one-element array holding zero: the whole balance.
  return head + deposit + orderId + "0".repeat(56) + calldata("0x", 1n, 0n).slice(2);
}

const BEACON = "0x7a18edfe055488a3128f01f563e5b479d92ffc3a";
const BEACON_CODE = "60195155f3363d3d373d3d363d602036600436635c60da1b60e01b36527fa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50545afa5036515af43d6000803e604d573d6000fd5b3d6000f3";
const IMPLEMENTATION = "0x58ca52ebe0dadfdf531cde7062e76746de4db1eb";
const PROXY_CODE = "60095155f3363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3";

/** The Polymarket deposit wallets `owner` controls: the current beacon proxy, then the older kind. */
export function depositWalletsOf(owner: string): [string, string] {
  const factory = fromHex(DEPOSIT_WALLET_FACTORY_LOWER);
  const args = concat(addressWord(DEPOSIT_WALLET_FACTORY_LOWER), addressWord(owner));
  const salt = keccak256(args);
  const create2 = (prefix: bigint, target: string, code: string) => {
    // The init code's prefix carries the length of `args`.
    const head = (prefix + (BigInt(args.length) << 56n)).toString(16).padStart(20, "0");
    const init = keccak256(concat(fromHex("0x" + head + target.slice(2) + code), args));
    return "0x" + toHex(keccak256(concat(fromHex("0xff"), factory, salt, init))).slice(26);
  };
  return [create2(0x6100523d8160233d3973n, BEACON, BEACON_CODE), create2(0x61003d3d8160233d3973n, IMPLEMENTATION, PROXY_CODE)];
}
