// Polymarket V1 outcome token ids, derived as the Conditional Tokens contract does, so a server cannot name another market's.

import { concat, fromHex, keccak256, toHex, uint256 } from "./signing/keccak.ts";

const P = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

function power(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  for (let b = base % P, e = exponent; e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) result = (result * b) % P;
  return result;
}

/** The ERC-1155 id of `outcome` (0 or 1) of a binary condition whose tokens are backed by `collateral`. */
export function ctfPositionId(collateral: string, condition: string, outcome: 0 | 1): bigint {
  const seed = BigInt(toHex(keccak256(concat(fromHex(condition), uint256(1n << BigInt(outcome))))));
  const odd = seed >> 255n;
  let x = seed;
  let y: bigint;
  let square: bigint;
  do {
    x = (x + 1n) % P;
    square = (x * x * x + 3n) % P;
    y = power(square, (P + 1n) / 4n);
  } while ((y * y) % P !== square);
  if ((y & 1n) !== odd) y = P - y;
  const collection = y & 1n ? x ^ (1n << 254n) : x;
  return BigInt(toHex(keccak256(concat(fromHex(collateral), uint256(collection)))));
}
