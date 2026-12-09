// Minimal EIP-1193 signer for the live staging write bench; signs in-process so the key never leaves this process.

import { readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import type { Eip1193Provider } from "../../src/index.ts";

export interface LocalSigner {
  address: string;
  provider: Eip1193Provider;
}

export function createLocalSignerFromKeyFile(keyFile: string): LocalSigner {
  const raw = readFileSync(keyFile, "utf8").trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error("Wallet key file does not contain a valid 32-byte hex private key");
  }
  const account = privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex);
  const address = account.address.toLowerCase();
  let chainIdHex = "0x89";

  const provider: Eip1193Provider = {
    async request({ method, params = [] }) {
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [address];
        case "eth_chainId":
          return chainIdHex;
        case "wallet_switchEthereumChain":
        case "wallet_addEthereumChain": {
          const target = (params[0] as { chainId?: string } | undefined)?.chainId;
          if (target) chainIdHex = target;
          return null;
        }
        case "personal_sign": {
          const msg = String(params[0] ?? "");
          return account.signMessage({ message: msg.startsWith("0x") ? { raw: msg as Hex } : msg });
        }
        case "eth_signTypedData_v4": {
          const typed = typeof params[1] === "string" ? JSON.parse(params[1]) : params[1];
          const { domain, types, primaryType, message } = typed as {
            domain: Record<string, unknown>;
            types: Record<string, Array<{ name: string; type: string }>>;
            primaryType: string;
            message: Record<string, unknown>;
          };
          const { EIP712Domain: _domainType, ...rest } = types;
          return account.signTypedData({ domain, types: rest, primaryType, message } as Parameters<typeof account.signTypedData>[0]);
        }
        default:
          throw new Error(`Unsupported EIP-1193 method in live bench signer: ${method}`);
      }
    },
  };

  return { address, provider };
}
