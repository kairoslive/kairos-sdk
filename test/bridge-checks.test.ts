import { test } from "node:test";
import assert from "node:assert/strict";

import { BridgeCheck, depositWalletsOf, type BridgeSpend } from "../src/bridge-checks.ts";
import { typedDataDigest } from "../src/typed-data.ts";
import { ARB_USDC, EVIL, SOLVER, TEMPO_USDCE, batchDoc, digest, encode, hyperDocs, permit2Doc, permitDocs, sweepCall, type Doc } from "./bridge-docs.ts";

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
