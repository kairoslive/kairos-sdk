import { test } from "node:test";
import assert from "node:assert/strict";

import { BridgeCheck, batchCalls, depositWalletsOf, plainCall, type BridgeSpend } from "../src/bridge-checks.ts";
import { exactUnits, typedDoc, uintValue } from "../src/common.ts";
import { sameTypes, typedDataDigest } from "../src/typed-data.ts";
import { ACROSS, ARB_USDC, DEPOSITORY, EVIL, ORDER_ID, PUSD, SOLVER, TEMPO_USDCE, USDT, batchDoc, digest, encode, hyperDocs, permit2Doc, permitDocs, sweepCall, type Doc } from "./bridge-docs.ts";

const WALLET = "0xabcdef0000000000000000000000000000000001";
const spend = (chainId: string, token: string, amount: bigint): BridgeSpend => ({ wallet: WALLET, chainId, token, allows: (n) => n === amount, until: 2_000_000_000n });
const refuse = (why: string): never => {
  throw new Error(why);
};

test("typed data digests match viem for nested structs, arrays, bytes and version-less domains", () => {
  const docs: Doc[] = [...permitDocs(WALLET, ARB_USDC, 42161, "520000", "1900000000"), permit2Doc(WALLET, "520000", "1900000000"), ...hyperDocs(WALLET, "5.2"), batchDoc(EVIL, [{ target: ARB_USDC, data: encode("transfer", EVIL, 1n) }])];
  for (const doc of docs) assert.equal(typedDataDigest(doc), digest(doc), doc.primaryType);
});

test("a wallet's Polymarket deposit wallets are derived as its factory deploys them", () => {
  // On-chain vectors: the beacon proxy, then the older proxy.
  assert.deepEqual(depositWalletsOf("0xce3ec7c635C2AA3f4f1A5Fa870989c9A32DEADBe"), ["0xb11674a195b9e5634210a373c452da5631ec5004", "0x271d246d1f03b2434ecc91ee818279c0b1081014"]);
  assert.equal(depositWalletsOf("0xB3A234d4e11A5089c862615EE93aCbd8639713A8")[0], "0x1edb5902b2cb2692e4c5bf35ace60192f66041aa");
});

test("a bridge sweep may leave its residue to the solver, but only while it deposits everything for this wallet", () => {
  const swept = (edit: (d: Doc) => void = () => {}) =>
    permitDocs(WALLET, ARB_USDC, 42161, "520000", "1900000000", (d, id) => {
      if (id !== "funding-1") return;
      Object.assign(d.message, { refundTo: SOLVER, nftRecipient: SOLVER, calls: [sweepCall(WALLET, ARB_USDC)] });
      edit(d);
    });
  const run = (docs: Doc[]) => {
    const check = new BridgeCheck(spend("42161", ARB_USDC, 520000n), refuse);
    for (const d of docs) check.signature(d);
    return check.complete();
  };
  assert.equal(run(swept()), true);
  assert.throws(() => run(swept((d) => (d.message.calls = [sweepCall(EVIL, ARB_USDC)]))), /not a bridge deposit for this wallet/);
  assert.throws(() => run(swept((d) => (d.message.calls[0].callData = d.message.calls[0].callData.replace(/01(0{64})$/, "01" + "1".padStart(64, "0"))))), /not a bridge deposit/);
  // The same residue terms with calls that could leave a residue are refused.
  const kept = permitDocs(WALLET, ARB_USDC, 42161, "520000", "1900000000", (d, id) => id === "funding-1" && (d.message.refundTo = SOLVER));
  assert.throws(() => run(kept), /refunds another address/);
});

test("a permit counts only when its nonce names the checked deposit, and a field missing from the types is refused", () => {
  const [multicall, permit] = permitDocs(WALLET, ARB_USDC, 42161, "520000", "1900000000");
  const alone = new BridgeCheck(spend("42161", ARB_USDC, 520000n), refuse);
  assert.throws(() => alone.signature(permit), /not tied to the checked deposit/);
  const hidden = structuredClone(multicall);
  hidden.types.FundingAuthorization = hidden.types.FundingAuthorization.filter((f) => f.name !== "validBefore");
  assert.throws(() => new BridgeCheck(spend("42161", ARB_USDC, 520000n), refuse).signature(hidden), /approval proxy/);
  const twice = new BridgeCheck(spend("4217", TEMPO_USDCE, 520000n), refuse);
  twice.signature(permit2Doc(WALLET, "520000", "1900000000"));
  assert.throws(() => twice.signature(permit2Doc(WALLET, "520000", "1900000000")), /second permit2/);
});

test("typed-data and common helpers reject extra fields, prototype keys, bool coercion, and uint overflow", () => {
  const [multicall] = permitDocs(WALLET, ARB_USDC, 42161, "520000", "1900000000");
  const expected = {
    EIP712Domain: [["name", "string"], ["version", "string"], ["chainId", "uint256"], ["verifyingContract", "address"]] as const,
    MulticallAuthorization: [
      ["from", "address"], ["relayer", "address"], ["msgValue", "uint256"], ["refundTo", "address"],
      ["nftRecipient", "address"], ["metadata", "bytes"], ["fundingIndex", "uint256"],
      ["calls", "Call3Value[]"], ["funding", "FundingAuthorization[]"],
    ] as const,
    Call3Value: [["target", "address"], ["allowFailure", "bool"], ["value", "uint256"], ["callData", "bytes"]] as const,
    FundingAuthorization: [["token", "address"], ["from", "address"], ["value", "uint256"], ["validAfter", "uint256"], ["validBefore", "uint256"]] as const,
  };
  assert.equal(sameTypes(multicall, expected), true);
  for (const [what, edit] of [
    ["extra top-level key", (d: any) => (d.extra = 1)],
    ["extra domain field", (d: any) => (d.domain.salt = "0x" + "00".repeat(32))],
    ["extra message field", (d: any) => (d.message.hidden = "1")],
    ["extra nested struct field", (d: any) => (d.message.funding[0].extra = "1")],
    ["missing primaryType", (d: any) => (d.primaryType = "Missing")],
    ["prototype primaryType", (d: any) => (d.primaryType = "toString")],
  ] as [string, (d: any) => void][]) {
    const bad = structuredClone(multicall);
    edit(bad);
    assert.equal(sameTypes(bad, expected), false, what);
  }
  const badBool = structuredClone(multicall);
  badBool.message.calls[0].allowFailure = "false";
  assert.throws(() => typedDataDigest(badBool), /bool field is not a boolean/);
  const badAddr = structuredClone(multicall);
  badAddr.message.from = "not-an-address";
  assert.throws(() => typedDataDigest(badAddr), /address field is malformed/);
  const badBytes = structuredClone(multicall);
  badBytes.message.metadata = "0x123";
  assert.throws(() => typedDataDigest(badBytes), /bytes field is malformed/);
  const badUint = {
    types: { EIP712Domain: [{ name: "chainId", type: "uint256" }], Small: [{ name: "v", type: "uint8" }] },
    primaryType: "Small",
    domain: { chainId: 1 },
    message: { v: 256 },
  };
  assert.throws(() => typedDataDigest(badUint), /uint8 is malformed/);
  assert.equal(uintValue((1n << 256n).toString()), undefined);
  assert.equal(uintValue("01"), undefined);
  assert.equal(uintValue(-1), undefined);
  assert.equal(exactUnits("1e5", 6), undefined);
  assert.equal(exactUnits("-1", 6), undefined);
  assert.equal(typedDoc({ method: "eth_signTypedData_v4", params: [WALLET, "{}", "extra"] }), undefined);
});

test("plainCall and batchCalls refuse missing chains, bad gas bounds, wrong versions, and non-zero value", () => {
  const baseTx = { from: WALLET, to: USDT, data: encode("approve", DEPOSITORY, 10n), value: "0x0", chainId: "0x38", nonce: "0x1", gas: "0x186a0", maxFeePerGas: "0x3b9aca00", maxPriorityFeePerGas: "0x1" };
  assert.equal(plainCall([baseTx], WALLET, 56n, refuse, { requireGas: true }).to, USDT);
  for (const [what, edit, opts] of [
    ["missing chainId", (t: any) => delete t.chainId, undefined],
    ["priority over maxFee", (t: any) => (t.maxPriorityFeePerGas = "0x3b9aca01"), undefined],
    ["missing gas when required", (t: any) => delete t.gas, { requireGas: true }],
    ["missing maxFeePerGas when required", (t: any) => delete t.maxFeePerGas, { requireGas: true }],
    ["gas present when forbidden", () => {}, { forbidGas: true }],
    ["nonce present when forbidden", (t: any) => { delete t.gas; delete t.maxFeePerGas; delete t.maxPriorityFeePerGas; }, { forbidGas: true }],
    ["invalid nonce", (t: any) => (t.nonce = "-1"), undefined],
    ["non-address to", (t: any) => (t.to = "0x1234"), undefined],
    ["non-hex data", (t: any) => (t.data = "0xzz"), undefined],
  ] as [string, (t: any) => void, { requireGas?: boolean; forbidGas?: boolean } | undefined][]) {
    const tx = { ...baseTx };
    edit(tx);
    assert.throws(() => plainCall([tx], WALLET, 56n, refuse, opts), what);
  }
  const [holder] = depositWalletsOf(WALLET);
  const validBatch = batchDoc(holder, [{ target: PUSD, data: encode("transfer", SOLVER, 1n) }]);
  assert.equal(batchCalls(validBatch, refuse).holder, holder);
  for (const [what, edit] of [
    ["wrong domain name", (d: any) => (d.domain.name = "OtherWallet")],
    ["wrong domain version", (d: any) => (d.domain.version = "2")],
    ["non-zero call value", (d: any) => (d.message.calls[0].value = "1")],
    ["zero deadline", (d: any) => (d.message.deadline = "0")],
    ["bad nonce", (d: any) => (d.message.nonce = "abc")],
  ] as [string, (d: any) => void][]) {
    const bad = structuredClone(validBatch);
    edit(bad);
    assert.throws(() => batchCalls(bad, refuse), what);
  }
});

test("BridgeCheck refuses hostile mutations across transactions, multicall, permit, permit2, hypercore, and batch", () => {
  const bnbTx = (to: string, data: string, extra: object = {}) => ({
    from: WALLET, to, data, value: "0x0", chainId: "0x38", nonce: "0x1", gas: "0x186a0", maxFeePerGas: "0x3b9aca00", maxPriorityFeePerGas: "0x1", ...extra,
  });
  // Transaction attacks: second reset, reset after approve, spender mismatch across rails, missing gas, zero orderId.
  const bnbSpend = (): BridgeSpend => ({ ...spend("56", USDT, 100n), maxGas: 10n ** 16n });
  {
    const c = new BridgeCheck(bnbSpend(), refuse);
    c.transaction([bnbTx(USDT, encode("approve", ACROSS, 0n))]);
    assert.throws(() => c.transaction([bnbTx(USDT, encode("approve", ACROSS, 0n))]), /second reset/);
  }
  {
    const c = new BridgeCheck(bnbSpend(), refuse);
    c.transaction([bnbTx(USDT, encode("approve", DEPOSITORY, 100n))]);
    assert.throws(() => c.transaction([bnbTx(USDT, encode("approve", DEPOSITORY, 0n))]), /resets approval after approving/);
  }
  {
    const c = new BridgeCheck(bnbSpend(), refuse);
    c.transaction([bnbTx(USDT, encode("approve", ACROSS, 100n))]);
    assert.throws(() => c.transaction([bnbTx(DEPOSITORY, encode("depositErc20", WALLET, USDT, 100n, ORDER_ID))]), /differs from its approval/);
  }
  {
    const c = new BridgeCheck(bnbSpend(), refuse);
    const noGas = bnbTx(DEPOSITORY, encode("depositErc20", WALLET, USDT, 100n, ORDER_ID));
    delete (noGas as any).gas;
    assert.throws(() => c.transaction([noGas]), /does not bound its gas/);
  }
  {
    const c = new BridgeCheck(bnbSpend(), refuse);
    assert.throws(() => c.transaction([bnbTx(DEPOSITORY, encode("depositErc20", WALLET, USDT, 100n, "0x" + "00".repeat(32)))]), /does not deposit into the bridge/);
  }

  // Multicall + Permit attacks (and surviving mutation killers).
  for (const [what, edit] of [
    ["multicall wrong domain name", (d: any) => (d.domain.name = "EvilProxy")],
    ["multicall wrong domain version", (d: any) => (d.domain.version = "3.0")],
    ["multicall from another wallet", (d: any) => (d.message.from = EVIL)],
    ["multicall funding.from another wallet", (d: any) => (d.message.funding[0].from = EVIL)],
    ["multicall msgValue", (d: any) => (d.message.msgValue = "1")],
    ["multicall fundingIndex", (d: any) => (d.message.fundingIndex = "1")],
    ["multicall nftRecipient", (d: any) => (d.message.nftRecipient = EVIL)],
    ["multicall validAfter", (d: any) => (d.message.funding[0].validAfter = "1")],
    ["multicall validBefore too far", (d: any) => (d.message.funding[0].validBefore = "2000000001")],
    ["multicall allowFailure", (d: any) => (d.message.calls[0].allowFailure = true)],
    ["multicall zero relayer", (d: any) => (d.message.relayer = "0x" + "00".repeat(20))],
    ["multicall bad metadata", (d: any) => (d.message.metadata = "0x123")],
  ] as [string, (d: any) => void][]) {
    const [mc] = permitDocs(WALLET, ARB_USDC, 42161, "520000", "1900000000");
    edit(mc);
    assert.throws(() => new BridgeCheck(spend("42161", ARB_USDC, 520000n), refuse).signature(mc), what);
  }
  for (const [what, edit] of [
    ["permit wrong domain version", (p: any) => (p.domain.version = "1")],
    ["permit from another wallet", (p: any) => (p.message.from = EVIL)],
    ["permit validAfter non-zero", (p: any) => (p.message.validAfter = "1")],
    ["permit validBefore differs from multicall", (p: any) => (p.message.validBefore = "1899999999")],
  ] as [string, (p: any) => void][]) {
    const [mc, permit] = permitDocs(WALLET, ARB_USDC, 42161, "520000", "1900000000");
    edit(permit);
    const c = new BridgeCheck(spend("42161", ARB_USDC, 520000n), refuse);
    c.signature(mc);
    assert.throws(() => c.signature(permit), what);
  }

  // Permit2 attacks.
  for (const [what, edit] of [
    ["permit2 domain name", (d: any) => (d.domain.name = "Evil")],
    ["permit2 witness.msgValue", (d: any) => (d.message.witness.msgValue = "1")],
    ["permit2 bad nonce", (d: any) => (d.message.nonce = "-1")],
    ["permit2 zero relayer", (d: any) => (d.message.witness.relayer = "0x" + "00".repeat(20))],
    ["permit2 bad metadata", (d: any) => (d.message.witness.metadata = "zz")],
  ] as [string, (d: any) => void][]) {
    const p2 = permit2Doc(WALLET, "520000", "1900000000");
    edit(p2);
    assert.throws(() => new BridgeCheck(spend("4217", TEMPO_USDCE, 520000n), refuse).signature(p2), what);
  }

  // HyperCore mapping + transfer attacks.
  for (const [what, edit] of [
    ["mapping domain name", (m: any) => (m.domain.name = "Evil")],
    ["mapping domain version", (m: any) => (m.domain.version = "1")],
    ["mapping chainId", (m: any) => (m.message.chainId = "ethereum")],
    ["mapping wallet", (m: any) => (m.message.wallet = EVIL)],
    ["mapping zero id", (m: any) => (m.message.id = "0x" + "00".repeat(32))],
    ["mapping nonce >= 2^64", (m: any) => (m.message.nonce = (1n << 64n).toString())],
  ] as [string, (m: any) => void][]) {
    const [map] = hyperDocs(WALLET, "5.2");
    edit(map);
    assert.throws(() => new BridgeCheck(spend("1337", "0x6d1e7cde53ba9467b783cb7c530ce054", 520000000n), refuse).signature(map), what);
  }
  for (const [what, edit] of [
    ["hyperTransfer domain version", (t: any) => (t.domain.version = "2")],
    ["hyperTransfer testnet", (t: any) => (t.message.hyperliquidChain = "Testnet")],
    ["hyperTransfer sourceDex", (t: any) => (t.message.sourceDex = "perps")],
    ["hyperTransfer destinationDex", (t: any) => (t.message.destinationDex = "perps")],
  ] as [string, (t: any) => void][]) {
    const [map, xfer] = hyperDocs(WALLET, "5.2");
    edit(xfer);
    const c = new BridgeCheck(spend("1337", "0x6d1e7cde53ba9467b783cb7c530ce054", 520000000n), refuse);
    c.signature(map);
    assert.throws(() => c.signature(xfer), what);
  }

  // Deposit-wallet batch attacks: eternal deadline, zero recipient, second batch.
  const [holder] = depositWalletsOf(WALLET);
  {
    const c = new BridgeCheck(spend("137", PUSD, 500n), refuse);
    assert.throws(() => c.signature(batchDoc(holder, [{ target: PUSD, data: encode("transfer", SOLVER, 500n) }], "2000001801")), /valid for too long/);
  }
  {
    const c = new BridgeCheck(spend("137", PUSD, 500n), refuse);
    assert.throws(() => c.signature(batchDoc(holder, [{ target: PUSD, data: encode("transfer", "0x" + "00".repeat(20), 500n) }], "2000000000")), /single pUSD transfer/);
  }
  {
    const c = new BridgeCheck(spend("137", PUSD, 500n), refuse);
    const b1 = batchDoc(holder, [{ target: PUSD, data: encode("transfer", SOLVER, 500n) }], "2000000000");
    const b2 = structuredClone(b1);
    b2.message.nonce = "5";
    c.signature(b1);
    assert.throws(() => c.signature(b2), /second batch/);
  }
});
