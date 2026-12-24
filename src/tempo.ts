// Tempo (chain 4217): a wallet's USDC.e there can fund trades through Permit2, once the wallet has approved it.

import { SafetyCheckError, WaitTimeoutError, lowerAddress, onChain, sameHex, sendSponsored, sleep, uintValue, type Eip1193Provider, type SponsorTransaction } from "./common.ts";
import { PERMIT2, TEMPO_USDCE, calldata } from "./bridge-checks.ts";
import type { components } from "./openapi/execution.ts";

export type TempoTransaction = components["schemas"]["WalletTempoTransaction"];
export type FundingSource = components["schemas"]["WalletFundingSourceStatus"];

const TEMPO_CHAIN = "0x1079";
const FEE_MANAGER = "0xfeec000000000000000000000000000000000000";
const EXPECTED: Record<TempoTransaction["step"], { to: string; data: string }> = {
  set_fee_token: { to: FEE_MANAGER, data: calldata("setUserToken(address)", TEMPO_USDCE) },
  approve_permit2: { to: TEMPO_USDCE, data: calldata("approve(address,uint256)", PERMIT2, (1n << 256n) - 1n) },
};

/** Refuse anything but choosing USDC.e as the fee token and approving Permit2 for it, each at most once, in that order. */
export function checkTempoApprovals(approvals: readonly TempoTransaction[]): void {
  const steps = approvals.map((a) => a.step).join();
  if (steps !== "approve_permit2" && steps !== "set_fee_token,approve_permit2") throw new SafetyCheckError("refusing the Tempo approvals: unexpected steps", approvals);
  for (const a of approvals) {
    const want = EXPECTED[a.step];
    if (a.chainId !== TEMPO_CHAIN || a.value !== "0x0" || !sameHex(a.to, want.to) || !sameHex(a.data, want.data)) {
      throw new SafetyCheckError(`refusing the Tempo approvals: ${a.step} does something else`, approvals);
    }
  }
}

interface SendOptions {
  provider: Eip1193Provider;
  sponsor?: SponsorTransaction;
  timeoutMs: number;
  pollIntervalMs: number;
  signal?: AbortSignal;
}

/** Send the approvals in order, each once the one before it is mined, and return their transaction hashes. */
export async function sendTempoApprovals(wallet: string, approvals: readonly TempoTransaction[], opts: SendOptions): Promise<string[]> {
  checkTempoApprovals(approvals);
  const from = lowerAddress(wallet, "wallet");
  const { provider, sponsor, signal } = opts;
  const requests = approvals.map(({ to, data, value }) => ({ method: "eth_sendTransaction", params: [{ from, to, data, value, chainId: TEMPO_CHAIN }] }));
  const hashes: string[] = [];
  if (sponsor) {
    for (const request of requests) hashes.push(...(await sendSponsored(sponsor, request, TEMPO_CHAIN, signal)));
    return hashes;
  }
  return onChain(provider, TEMPO_CHAIN, async () => {
    for (const request of requests) {
      signal?.throwIfAborted();
      const hash = await provider.request(request);
      if (typeof hash !== "string") throw new Error("wallet returned a non-string transaction hash");
      await mined(hash, opts);
      hashes.push(hash);
    }
    return hashes;
  }, signal);
}

async function mined(hash: string, { provider, timeoutMs, pollIntervalMs, signal }: SendOptions): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    const receipt = (await provider.request({ method: "eth_getTransactionReceipt", params: [hash] }).catch((e) => {
      if (signal?.aborted) throw e;
      return null;
    })) as { status?: unknown } | null;
    if (receipt) {
      if (uintValue(receipt.status) === 1n) return;
      throw new Error(`Tempo transaction ${hash} reverted`);
    }
    if (Date.now() >= deadline) throw new WaitTimeoutError(`Tempo transaction ${hash} is not mined yet`, hash);
    await sleep(pollIntervalMs, signal);
  }
}
