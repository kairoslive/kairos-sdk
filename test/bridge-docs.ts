// The documents a bridge asks a wallet to sign, encoded by viem so the SDK's own encoder is not its own witness.

import { encodeFunctionData, hashTypedData, parseAbi, type Hex } from "viem";
import { depositWalletsOf } from "../src/bridge-checks.ts";
import { units } from "../src/common.ts";
import { mulDecimal } from "../src/trade-plans.ts";

type Fields = { name: string; type: string }[];
export type Doc = { types: Record<string, Fields>; primaryType: string; domain: Record<string, unknown>; message: any };

export const PROXY = "0x5567954cd026cebfe486062cb75848e0f1c12e58";
export const DEPOSITORY = "0x4cd00e387622c35bddb9b4c962c136462338bc31";
export const ACROSS = "0xc3c54deb984e847949cb0400e0bada8103e1f069";
export const ROUTER = "0x0729e2a4716d9f7dd17858d5d504426d228697f7";
export const PUSD = "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb";
export const USDT = "0x55d398326f99059ff775485246999027b3197955";
export const ARB_USDC = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
export const TEMPO_USDCE = "0x20c000000000000000000000b9537d11c60e8b50";
export const HYPER_USDC = "0x6d1e7cde53ba9467b783cb7c530ce054";
export const PERPS = "0xdca4af75705dbb50f62437045aff9921947917d2";
export const ORDER_ID: Hex = `0x${"0a".repeat(32)}`;
export const SOLVER = "0xf70da97812cb96acdf810712aa562db8dfa3dbef";
export const EVIL = "0x" + "66".repeat(20);
const ZERO = "0x" + "00".repeat(20);

const abi = parseAbi([
  "function approve(address,uint256)",
  "function transfer(address,uint256)",
  "function depositErc20(address,address,uint256,bytes32)",
  "function store(bytes32,address,uint256)",
  "function cleanupErc20sViaCall(address[],address[],bytes[],uint256[])",
  "function deposit(address,uint256,address)",
  "function unwrap(address,address,uint256)",
]);
const depositAll = parseAbi(["function depositErc20(address,address,bytes32)"]);

export const encode = (functionName: string, ...args: unknown[]): Hex => encodeFunctionData({ abi, functionName, args } as never);
export const fields = (text: string): Fields => text.split(" ").map((f) => ({ name: f.split(":")[0], type: f.split(":")[1] }));
export const CONTRACT_DOMAIN = fields("name:string version:string chainId:uint256 verifyingContract:address");
const CALL3 = fields("target:address allowFailure:bool value:uint256 callData:bytes");
export const BATCH_TYPES = {
  EIP712Domain: CONTRACT_DOMAIN,
  Batch: fields("wallet:address nonce:uint256 deadline:uint256 calls:Call[]"),
  Call: fields("target:address value:uint256 data:bytes"),
};

export const digest = (doc: Doc): Hex => hashTypedData(doc as never);

const call3 = (target: string, callData: string) => ({ target, allowFailure: false, value: "0", callData });

/** Relay's sweep: everything the proxy pulled goes to the depository, credited to `wallet`. */
export const sweepCall = (wallet: string, token: string) =>
  call3(ROUTER, encode("cleanupErc20sViaCall", [token], [DEPOSITORY], [encodeFunctionData({ abi: depositAll, args: [wallet, token, ORDER_ID] as never })], [0n]));

/** USDC on Polygon or Arbitrum: the proxy's authorization, then the token permit whose nonce names it. */
export function permitDocs(wallet: string, token: string, chainId: number, amount: string, until: string, edit: (d: Doc, id: string) => void = () => {}): Doc[] {
  const multicall: Doc = {
    types: {
      EIP712Domain: CONTRACT_DOMAIN,
      MulticallAuthorization: fields("from:address relayer:address msgValue:uint256 refundTo:address nftRecipient:address metadata:bytes fundingIndex:uint256 calls:Call3Value[] funding:FundingAuthorization[]"),
      Call3Value: CALL3,
      FundingAuthorization: fields("token:address from:address value:uint256 validAfter:uint256 validBefore:uint256"),
    },
    primaryType: "MulticallAuthorization",
    domain: { name: "RelayApprovalProxy", version: "3.1", chainId, verifyingContract: PROXY },
    message: {
      from: wallet, relayer: SOLVER, msgValue: "0", refundTo: wallet, nftRecipient: wallet, metadata: "0x", fundingIndex: "0",
      calls: [
        call3(token, encode("approve", DEPOSITORY, BigInt(amount))),
        call3(DEPOSITORY, encode("depositErc20", wallet, token, BigInt(amount), ORDER_ID)),
      ],
      funding: [{ token, from: wallet, value: amount, validAfter: "0", validBefore: until }],
    },
  };
  edit(multicall, "funding-1");
  const permit: Doc = {
    types: { EIP712Domain: CONTRACT_DOMAIN, ReceiveWithAuthorization: fields("from:address to:address value:uint256 validAfter:uint256 validBefore:uint256 nonce:bytes32") },
    primaryType: "ReceiveWithAuthorization",
    domain: { name: "USD Coin", version: "2", chainId, verifyingContract: token },
    message: { from: wallet, to: PROXY, value: amount, validAfter: "0", validBefore: until, nonce: digest(multicall) },
  };
  edit(permit, "funding-2");
  return [multicall, permit];
}

/** Tempo USDC.e: one Permit2 signature. */
export const permit2Doc = (wallet: string, amount: string, until: string): Doc => ({
  types: {
    EIP712Domain: fields("name:string chainId:uint256 verifyingContract:address"),
    PermitBatchWitnessTransferFrom: fields("permitted:TokenPermissions[] spender:address nonce:uint256 deadline:uint256 witness:RelayerWitness"),
    TokenPermissions: fields("token:address amount:uint256"),
    RelayerWitness: fields("relayer:address msgValue:uint256 refundTo:address nftRecipient:address metadata:bytes call3Values:Call3Value[]"),
    Call3Value: CALL3,
  },
  primaryType: "PermitBatchWitnessTransferFrom",
  domain: { name: "Permit2", chainId: 4217, verifyingContract: "0x000000000022d473030f116ddee9f6b43ac78ba3" },
  message: {
    permitted: [{ token: TEMPO_USDCE, amount }], spender: PROXY, nonce: "5", deadline: until,
    witness: { relayer: SOLVER, msgValue: "0", refundTo: SOLVER, nftRecipient: SOLVER, metadata: "0x", call3Values: [sweepCall(wallet, TEMPO_USDCE)] },
  },
});

/** Hyperliquid spot USDC: a nonce mapping for the bridge, then the transfer with that nonce. `amount` in whole USDC. */
export const hyperDocs = (wallet: string, amount: string): [Doc, Doc] => [
  {
    types: { EIP712Domain: CONTRACT_DOMAIN, NonceMapping: fields("chainId:string wallet:address depositor:address id:bytes32 nonce:uint256") },
    primaryType: "NonceMapping",
    domain: { name: "RelayNonceMapping", version: "2", chainId: 1, verifyingContract: ZERO },
    message: { chainId: "hyperliquid", wallet, depositor: wallet, id: ORDER_ID, nonce: "1798000000000" },
  },
  {
    types: {
      EIP712Domain: CONTRACT_DOMAIN,
      "HyperliquidTransaction:SendAsset": fields("hyperliquidChain:string destination:string sourceDex:string destinationDex:string token:string amount:string fromSubAccount:string nonce:uint64"),
    },
    primaryType: "HyperliquidTransaction:SendAsset",
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: 42161, verifyingContract: ZERO },
    message: {
      hyperliquidChain: "Mainnet", destination: "0x66cf0aace1b4e562593bec10ec7868fba9932224", sourceDex: "spot", destinationDex: "spot",
      token: `USDC:${HYPER_USDC}`, amount, fromSubAccount: "", nonce: "1798000000000",
    },
  },
];

/** A Polymarket deposit wallet's batch. */
export const batchDoc = (holder: string, calls: { target: string; data: string }[], deadline = "1900000000"): Doc => ({
  types: BATCH_TYPES,
  primaryType: "Batch",
  domain: { name: "DepositWallet", version: "1", chainId: "137", verifyingContract: holder },
  message: { wallet: holder, nonce: "4", deadline, calls: calls.map((c) => ({ ...c, value: "0" })) },
});

export const perpWithdrawDoc = (wallet: string, to: string, amount: string): Doc => ({
  types: { EIP712Domain: CONTRACT_DOMAIN, Withdraw: fields("account:address token:address amount:uint256 fee:uint256 to:address salt:uint64 ts:uint64") },
  primaryType: "Withdraw",
  domain: { name: "Polymarket", version: "1", chainId: 137, verifyingContract: PERPS },
  message: { account: wallet, token: PUSD, amount, fee: "0", to, salt: 7, ts: 1798000000 },
});

export const POLY_EXCHANGE = "0xe111180000d2663c0091e4f400237545b87b996b";
export const PREDICT_EXCHANGE = "0x8bc070bedab741406f4b1eb65a72bee27894b689";
const ZERO_BYTES32 = "0x" + "00".repeat(32);

export function polymarketOrderDoc(wallet: string, o: { side: "buy" | "sell"; price: string; size: string; direct?: boolean; tokenId?: string }): Doc {
  const shares = units(o.size, 6);
  const cost = units(mulDecimal(o.price, o.size), 6);
  const makerAmount = (o.side === "sell" ? shares : cost).toString();
  const takerAmount = (o.side === "sell" ? cost : shares).toString();
  const holder = o.direct ? wallet : depositWalletsOf(wallet)[0];
  const order = {
    salt: "7", maker: holder, signer: holder, tokenId: o.tokenId ?? "123",
    makerAmount, takerAmount, side: o.side === "sell" ? 1 : 0, signatureType: o.direct ? 0 : 3,
    timestamp: "1", metadata: ZERO_BYTES32, builder: ZERO_BYTES32,
  };
  const orderFields = fields("salt:uint256 maker:address signer:address tokenId:uint256 makerAmount:uint256 takerAmount:uint256 side:uint8 signatureType:uint8 timestamp:uint256 metadata:bytes32 builder:bytes32");
  if (o.direct) {
    return {
      types: { EIP712Domain: CONTRACT_DOMAIN, Order: orderFields },
      primaryType: "Order",
      domain: { name: "Polymarket CTF Exchange", version: "2", chainId: 137, verifyingContract: POLY_EXCHANGE },
      message: order,
    };
  }
  return {
    types: {
      EIP712Domain: CONTRACT_DOMAIN,
      Order: orderFields,
      TypedDataSign: fields("contents:Order name:string version:string chainId:uint256 verifyingContract:address salt:bytes32"),
    },
    primaryType: "TypedDataSign",
    domain: { name: "Polymarket CTF Exchange", version: "2", chainId: 137, verifyingContract: POLY_EXCHANGE },
    message: { contents: order, name: "DepositWallet", version: "1", chainId: 137, verifyingContract: holder, salt: ZERO_BYTES32 },
  };
}

export function predictfunOrderDoc(wallet: string, o: { side: "buy" | "sell"; price: string; size: string; expiresAt?: number | null; tokenId?: string; feeRateBps?: string }): Doc {
  const shares = units(o.size, 18);
  const cost = units(mulDecimal(o.price, o.size), 18);
  return {
    types: {
      EIP712Domain: CONTRACT_DOMAIN,
      Order: fields("salt:uint256 maker:address signer:address taker:address tokenId:uint256 makerAmount:uint256 takerAmount:uint256 expiration:uint256 nonce:uint256 feeRateBps:uint256 side:uint8 signatureType:uint8"),
    },
    primaryType: "Order",
    domain: { name: "predict.fun CTF Exchange", version: "1", chainId: 56, verifyingContract: PREDICT_EXCHANGE },
    message: {
      salt: "7", maker: wallet, signer: wallet, taker: ZERO, tokenId: o.tokenId ?? "123",
      makerAmount: (o.side === "sell" ? shares : cost).toString(),
      takerAmount: (o.side === "sell" ? cost : shares).toString(),
      expiration: o.expiresAt ? String(o.expiresAt) : "4102444800", nonce: "0",
      feeRateBps: o.feeRateBps ?? "200", side: o.side === "sell" ? 1 : 0, signatureType: 0,
    },
  };
}

export function hyperliquidOrderDoc(wallet: string, o: { market: string; outcome: string; side: "buy" | "sell"; price: string; size: string; timeInForce: string; postOnly?: boolean; action?: string; expiresAt?: number }): Doc {
  return {
    types: {
      EIP712Domain: fields("name:string version:string chainId:uint256"),
      PlaceOrder: fields("wallet:address market:string outcome:string side:string price:string size:string timeInForce:string postOnly:bool action:string expiresAt:uint256"),
    },
    primaryType: "PlaceOrder",
    domain: { name: "Kairos", version: "1", chainId: 42161 },
    message: {
      wallet, market: o.market, outcome: o.outcome, side: o.side, price: o.price, size: o.size,
      timeInForce: o.timeInForce, postOnly: !!o.postOnly, action: o.action ?? "r1", expiresAt: o.expiresAt ?? 1900000000,
    },
  };
}

export function hyperliquidUsdTransferDoc(o: { amount: string; toPerp?: boolean; nonce?: number; chain?: string }): Doc {
  return {
    types: {
      EIP712Domain: CONTRACT_DOMAIN,
      "HyperliquidTransaction:UsdClassTransfer": fields("hyperliquidChain:string amount:string toPerp:bool nonce:uint64"),
    },
    primaryType: "HyperliquidTransaction:UsdClassTransfer",
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: 42161, verifyingContract: ZERO },
    message: { hyperliquidChain: o.chain ?? "Mainnet", amount: o.amount, toPerp: o.toPerp ?? false, nonce: o.nonce ?? 1798000000000 },
  };
}

export function routedLegRequest(wallet: string, leg: { venue: string; market?: string; outcome?: string; price: string; size: string; timeInForce?: string; postOnly?: boolean; expiresAt?: number | null }, side: "buy" | "sell" = "buy") {
  if (leg.venue === "kalshi") {
    const outcome = (leg.outcome ?? "Yes").toLowerCase();
    const bookSide = outcome === "no" ? (side === "buy" ? "ask" : "bid") : side === "buy" ? "bid" : "ask";
    const tif = leg.timeInForce ?? "FAK";
    const kalshiTif = tif === "FOK" ? "fill_or_kill" : tif === "IOC" || tif === "FAK" ? "immediate_or_cancel" : "good_till_canceled";
    const price = outcome === "no" ? ((10n ** 18n - units(leg.price, 18)) / 10n ** 14n).toString().padStart(4, "0").replace(/^(\d*?)(\d{4})$/, (_, w, f) => `${w || "0"}.${f}`) : leg.price;
    return {
      method: "kalshi_sign_request",
      params: {
        accessKey: "k-1", httpMethod: "POST", path: "/trade-api/v2/portfolio/events/orders",
        canonicalTemplate: "{timestampMs}POST/trade-api/v2/portfolio/events/orders",
        algorithms: ["ed25519", "rsa-pss-sha256"],
        body: {
          ticker: (leg.market ?? "kalshi:KX-1").replace(/^kalshi:/i, ""),
          side: bookSide,
          count: leg.size,
          price,
          time_in_force: kalshiTif,
          self_trade_prevention_type: "taker_at_cross",
          ...(leg.postOnly ? { post_only: true } : {}),
          ...(tif === "GTD" && leg.expiresAt ? { expiration_time: leg.expiresAt } : {}),
        },
      },
    };
  }
  const doc = leg.venue === "predictfun"
    ? predictfunOrderDoc(wallet, { side, price: leg.price, size: leg.size, expiresAt: leg.expiresAt })
    : leg.venue === "hyperliquid"
      ? hyperliquidOrderDoc(wallet, { market: leg.market ?? "hyperliquid:1", outcome: leg.outcome ?? "Yes", side, price: leg.price, size: leg.size, timeInForce: leg.timeInForce ?? "FAK", postOnly: leg.postOnly })
      : polymarketOrderDoc(wallet, { side, price: leg.price, size: leg.size });
  return { method: "eth_signTypedData_v4", params: [wallet, JSON.stringify(doc)] };
}
