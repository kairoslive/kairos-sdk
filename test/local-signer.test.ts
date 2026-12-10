import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverMessageAddress, recoverTypedDataAddress, toHex, type Hex } from "viem";
import { createLocalSignerFromKeyFile } from "./live/local-signer.ts";

const KEY = "0x0123456789012345678901234567890123456789012345678901234567890123";

function withKeyFile<T>(contents: string, fn: (path: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "kairos-signer-"));
  const path = join(dir, "wallet.key");
  writeFileSync(path, contents, { mode: 0o600 });
  return fn(path).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("live bench signer: personal_sign and eth_signTypedData_v4 recover to the key's address", async () => {
  await withKeyFile(`${KEY}\n`, async (path) => {
    const { address, provider } = createLocalSignerFromKeyFile(path);
    assert.deepEqual(await provider.request({ method: "eth_requestAccounts" }), [address]);

    const message = "kairos.trade wants you to sign in";
    const msgSig = (await provider.request({ method: "personal_sign", params: [toHex(message), address] })) as Hex;
    assert.equal((await recoverMessageAddress({ message, signature: msgSig })).toLowerCase(), address);

    const typed = {
      types: {
        EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }],
        Order: [{ name: "maker", type: "address" }, { name: "amount", type: "uint256" }],
      },
      primaryType: "Order",
      domain: { name: "Test", version: "1", chainId: 137 },
      message: { maker: address, amount: "5" },
    } as const;
    const typedSig = (await provider.request({ method: "eth_signTypedData_v4", params: [address, JSON.stringify(typed)] })) as Hex;
    const { EIP712Domain: _d, ...types } = typed.types;
    const recovered = await recoverTypedDataAddress({ domain: typed.domain, types, primaryType: "Order", message: { maker: address as Hex, amount: 5n }, signature: typedSig });
    assert.equal(recovered.toLowerCase(), address);
  });
});

test("live bench signer: rejects a malformed key file without echoing its contents", async () => {
  await withKeyFile("not-a-key-secret-material", async (path) => {
    assert.throws(() => createLocalSignerFromKeyFile(path), (err: Error) => !err.message.includes("secret-material"));
  });
});
