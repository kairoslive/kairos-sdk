// EIP-712 hashing and exact type tables, so a check covers what the wallet's signature really commits to.

import { canonicalJson, uintValue, type TypedDoc } from "./common.ts";
import { addressWord, concat, fromHex, keccak256, toHex, uint256, utf8 } from "./signing/keccak.ts";

export type TypeTable = Record<string, readonly (readonly [name: string, type: string])[]>;

/** The usual domain: a name, version, chain and contract. */
export const CONTRACT_DOMAIN = [["name", "string"], ["version", "string"], ["chainId", "uint256"], ["verifyingContract", "address"]] as const;

/** The JSON `types` of a table. */
export function jsonTypes(table: TypeTable): Record<string, { name: string; type: string }[]> {
  return Object.fromEntries(Object.entries(table).map(([struct, fields]) => [struct, fields.map(([name, type]) => ({ name, type }))]));
}

/** True when the document declares exactly these types: a field left out of `types` is shown but not signed. */
export function sameTypes(doc: TypedDoc, table: TypeTable): boolean {
  try {
    return !!doc.types && canonicalJson(doc.types) === canonicalJson(jsonTypes(table));
  } catch {
    return false;
  }
}

type Fields = { name: string; type: string }[];

/** The digest a wallet signs for `doc`. */
export function typedDataDigest(doc: TypedDoc): string {
  const types = doc.types as Record<string, Fields>;
  const struct = (type: string, value: Record<string, unknown>) =>
    keccak256(concat(keccak256(utf8(encodeType(type, types))), ...types[type].map((f) => encodeValue(f.type, value[f.name], types, struct))));
  return toHex(keccak256(concat(fromHex("0x1901"), struct("EIP712Domain", doc.domain ?? {}), struct(doc.primaryType!, doc.message ?? {}))));
}

function encodeType(primary: string, types: Record<string, Fields>): string {
  const used = new Set<string>();
  const visit = (type: string) => {
    const name = type.replace(/(\[\d*\])+$/, "");
    if (!types[name] || used.has(name)) return;
    used.add(name);
    for (const f of types[name]) visit(f.type);
  };
  visit(primary);
  used.delete(primary);
  return [primary, ...[...used].sort()].map((name) => `${name}(${types[name].map((f) => `${f.type} ${f.name}`).join(",")})`).join("");
}

function encodeValue(type: string, value: unknown, types: Record<string, Fields>, struct: (type: string, value: Record<string, unknown>) => Uint8Array): Uint8Array {
  if (type.endsWith("[]")) {
    if (!Array.isArray(value)) throw new Error(`${type} is not an array`);
    return keccak256(concat(...value.map((item) => encodeValue(type.slice(0, -2), item, types, struct))));
  }
  if (types[type]) return struct(type, value as Record<string, unknown>);
  if (type === "string") return keccak256(utf8(String(value)));
  if (type === "bytes") return keccak256(fromHex(String(value)));
  if (type === "address") return addressWord(String(value));
  if (type === "bool") return uint256(value ? 1n : 0n);
  if (/^uint\d*$/.test(type)) {
    const n = uintValue(value);
    if (n === undefined) throw new Error(`${type} is malformed`);
    return uint256(n);
  }
  if (type === "bytes32") return fromHex(String(value));
  throw new Error(`cannot hash ${type}`);
}
