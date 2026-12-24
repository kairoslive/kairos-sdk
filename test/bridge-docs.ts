// The documents a bridge asks a wallet to sign, encoded by viem so the SDK's own encoder is not its own witness.

import { encodeFunctionData, hashTypedData, parseAbi, type Hex } from "viem";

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
export const batchDoc = (holder: string, calls: { target: string; data: string }[]): Doc => ({
  types: BATCH_TYPES,
  primaryType: "Batch",
  domain: { name: "DepositWallet", version: "1", chainId: "137", verifyingContract: holder },
  message: { wallet: holder, nonce: "4", deadline: "1900000000", calls: calls.map((c) => ({ ...c, value: "0" })) },
});

export const perpWithdrawDoc = (wallet: string, to: string, amount: string): Doc => ({
  types: { EIP712Domain: CONTRACT_DOMAIN, Withdraw: fields("account:address token:address amount:uint256 fee:uint256 to:address salt:uint64 ts:uint64") },
  primaryType: "Withdraw",
  domain: { name: "Polymarket", version: "1", chainId: 137, verifyingContract: PERPS },
  message: { account: wallet, token: PUSD, amount, fee: "0", to, salt: 7, ts: 1798000000 },
});
