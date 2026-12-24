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

const DOC_KEYS = new Set(["types", "primaryType", "domain", "message"]);

/** True when the document declares exactly these types and carries no extra undeclared fields. */
export function sameTypes(doc: TypedDoc, table: TypeTable): boolean {
  try {
    if (!doc.types || typeof doc.primaryType !== "string" || doc.primaryType === "EIP712Domain" || !Object.hasOwn(table, doc.primaryType)) return false;
    if (Object.keys(doc).some((k) => !DOC_KEYS.has(k))) return false;
    if (canonicalJson(doc.types) !== canonicalJson(jsonTypes(table))) return false;
    return hasExactFields(doc.domain, "EIP712Domain", table) && hasExactFields(doc.message, doc.primaryType, table);
  } catch {
    return false;
  }
}

function hasExactFields(value: unknown, type: string, table: TypeTable): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(table, type)) return false;
  const obj = value as Record<string, unknown>;
  const fields = table[type];
  const keys = Object.keys(obj);
  if (keys.length !== fields.length) return false;
  for (const [name, fType] of fields) {
    if (!Object.hasOwn(obj, name)) return false;
    const item = obj[name];
    if (fType.endsWith("[]")) {
      if (!Array.isArray(item)) return false;
      const base = fType.slice(0, -2);
      if (Object.hasOwn(table, base) && item.some((entry) => !hasExactFields(entry, base, table))) return false;
    } else if (Object.hasOwn(table, fType) && !hasExactFields(item, fType, table)) {
      return false;
    }
  }
  return true;
}

type Fields = { name: string; type: string }[];

/** The digest a wallet signs for `doc`. */
export function typedDataDigest(doc: TypedDoc): string {
  const types = doc.types as Record<string, Fields> | undefined;
  if (!types || typeof types !== "object" || typeof doc.primaryType !== "string" || !Object.hasOwn(types, doc.primaryType) || !Object.hasOwn(types, "EIP712Domain")) {
    throw new Error("typed data is missing its types or primaryType");
  }
  const struct = (type: string, value: Record<string, unknown>) => {
    if (!Object.hasOwn(types, type) || !value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${type} is malformed`);
    return keccak256(concat(keccak256(utf8(encodeType(type, types))), ...types[type].map((f) => encodeValue(f.type, value[f.name], types, struct))));
  };
  return toHex(keccak256(concat(fromHex("0x1901"), struct("EIP712Domain", doc.domain ?? {}), struct(doc.primaryType, doc.message ?? {}))));
}

function encodeType(primary: string, types: Record<string, Fields>): string {
  const used = new Set<string>();
  const visit = (type: string) => {
    const name = type.replace(/(\[\d*\])+$/, "");
    if (!Object.hasOwn(types, name) || used.has(name)) return;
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
  if (Object.hasOwn(types, type)) return struct(type, value as Record<string, unknown>);
  if (type === "string") {
    if (typeof value !== "string") throw new Error("string field is not a string");
    return keccak256(utf8(value));
  }
  if (type === "bytes") {
    if (typeof value !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(value)) throw new Error("bytes field is malformed");
    return keccak256(fromHex(value));
  }
  if (type === "address") {
    if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error("address field is malformed");
    return addressWord(value);
  }
  if (type === "bool") {
    if (typeof value !== "boolean") throw new Error("bool field is not a boolean");
    return uint256(value ? 1n : 0n);
  }
  const uintMatch = /^uint(\d*)$/.exec(type);
  if (uintMatch) {
    const bits = uintMatch[1] ? Number(uintMatch[1]) : 256;
    if (bits < 8 || bits > 256 || bits % 8 !== 0) throw new Error(`cannot hash ${type}`);
    const n = uintValue(value);
    if (n === undefined || n >= 1n << BigInt(bits)) throw new Error(`${type} is malformed`);
    return uint256(n);
  }
  if (type === "bytes32") {
    if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error("bytes32 field is malformed");
    return fromHex(value);
  }
  throw new Error(`cannot hash ${type}`);
}
