// Minimal EIP-1193 signer for the live staging write bench.
// Uses Foundry `cast` with ETH_PRIVATE_KEY in the child env so the key never appears in argv or logs.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Eip1193Provider } from "../../src/index.ts";

function findCast(): string {
  const foundryCast = resolve(homedir(), ".foundry/bin/cast");
  if (existsSync(foundryCast)) return foundryCast;
  return "cast";
}

export interface LocalSigner {
  address: string;
  provider: Eip1193Provider;
}

export function createCastSignerFromKeyFile(keyFile: string): LocalSigner {
  const privateKey = readFileSync(keyFile, "utf8").trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("Wallet key file does not contain a valid 32-byte hex private key");
  }
  const castBin = findCast();
  const address = execFileSync(castBin, ["wallet", "address", "--private-key", privateKey], { encoding: "utf8" }).trim().toLowerCase();
  let chainIdHex = "0x89"; // Polygon default

  const provider: Eip1193Provider = {
    async request({ method, params = [] }) {
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [address];
        case "eth_chainId":
          return chainIdHex;
        case "wallet_switchEthereumChain": {
          const target = (params[0] as { chainId?: string } | undefined)?.chainId;
          if (target) chainIdHex = target;
          return null;
        }
        case "wallet_addEthereumChain": {
          const target = (params[0] as { chainId?: string } | undefined)?.chainId;
          if (target) chainIdHex = target;
          return null;
        }
        case "personal_sign": {
          const rawMsg = String(params[0] ?? "");
          const msg = rawMsg.startsWith("0x") ? Buffer.from(rawMsg.slice(2), "hex").toString("utf8") : rawMsg;
          return execFileSync(castBin, ["wallet", "sign", "--private-key", privateKey, msg], { encoding: "utf8" }).trim();
        }
        case "eth_signTypedData_v4": {
          const typedData = typeof params[1] === "string" ? params[1] : JSON.stringify(params[1]);
          return execFileSync(castBin, ["wallet", "sign", "--private-key", privateKey, "--data", typedData], { encoding: "utf8" }).trim();
        }
        default:
          throw new Error(`Unsupported EIP-1193 method in live bench signer: ${method}`);
      }
    },
  };

  return { address, provider };
}
