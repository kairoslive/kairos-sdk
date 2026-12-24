// Wallet grants (/v3/grants): the wallet signs once, and a partner's API key may keep reading that wallet, or preparing
// unsigned previews for it, until the grant expires or is revoked. A grant can never trade or move funds.

import { SafetyCheckError, lowerAddress, onChain, sameRequest, signWith, typedDataRequest, type CallOptions, type Eip1193Provider, type Eip1193Request } from "./common.ts";
import type { Http } from "./http.ts";
import { jsonTypes, type TypeTable } from "./typed-data.ts";
import type { components, operations } from "./openapi/execution.ts";

/**
 * `balance:read` reads `status`; `position:read` reads `positions` and `perpPortfolio`; `trade:read` reads `orders` and
 * `perpOrders`; `quote:read` prices with `routeQuote` and `bridgeQuote` (a sell quote can reveal exact holdings);
 * `trade:prepare` allows `tradePreview`.
 */
export type GrantScope = components["schemas"]["WalletGrantScopes"][number];
export type WalletGrant = components["schemas"]["WalletGrant"];
/** What the wallet is asked to approve. It must be signed before `signBy` (five minutes). */
export type GrantChallenge = operations["challengeWalletGrant"]["responses"][200]["content"]["application/json"];

export interface GrantRequest {
  scopes: readonly GrantScope[];
  /** When access ends. `null` means it lasts until revoked, and has to be asked for explicitly. */
  expiresAt: Date | string | null;
}

/** What the grant must say before the wallet is asked to sign it. */
export interface ExpectedGrant extends GrantRequest {
  /** The partner the grant is for. Default: the client's `partnerId`, when it has one. */
  partnerId?: string;
}

const DOMAIN = { name: "Kairos Wallet Grants", version: "1", chainId: 137 };
const DOMAIN_FIELDS = [["name", "string"], ["version", "string"], ["chainId", "uint256"]] as const;
const GRANT_TYPES: TypeTable = {
  EIP712Domain: DOMAIN_FIELDS,
  WalletGrant: [
    ["wallet", "address"], ["environment", "string"], ["partnerId", "string"], ["partnerName", "string"], ["credentialId", "string"],
    ["scopes", "string"], ["notice", "string"], ["expiresAt", "string"], ["challengeId", "string"], ["signBy", "string"],
  ],
};
const MANAGE_TYPES: TypeTable = {
  EIP712Domain: DOMAIN_FIELDS,
  ManageGrant: [
    ["wallet", "address"], ["environment", "string"], ["operation", "string"], ["grantId", "string"], ["scopes", "string"],
    ["expiresAt", "string"], ["issuedAt", "uint256"],
  ],
};
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// The server refuses an `issuedAt` ahead of its own clock.
const CLOCK_SKEW_SECONDS = 5;

export interface GrantsClientOptions {
  provider: Eip1193Provider;
  /** Sends the partner's API key; absent in partner-id mode. */
  partner?: Http;
  /** Sends no credentials: the owner's signature is the only proof. */
  owner: Http;
  /** The execution host the wallet's signature is bound to. */
  environment: string;
  partnerId?: string;
  signal(opts?: CallOptions): AbortSignal | undefined;
}

export class GrantsClient {
  private readonly o: GrantsClientOptions;

  constructor(opts: GrantsClientOptions) {
    this.o = opts;
  }

  /** Server-side, with your API key: ask for access to `wallet`. Pass the result to `sign`, wherever the wallet is. */
  async challenge(wallet: string, request: GrantRequest, opts: CallOptions = {}): Promise<GrantChallenge> {
    const body = { wallet: lowerAddress(wallet, "wallet"), scopes: sortedScopes(request.scopes), expiresAt: expiry(request.expiresAt) };
    return this.partner().post("/v3/grants/challenge", body, undefined, this.o.signal(opts));
  }

  /**
   * Check that the challenge asks for exactly `expected`, for this wallet and environment, then have the wallet sign it.
   * Works without an API key. Anything else throws `SafetyCheckError` before the wallet is asked.
   */
  async sign(wallet: string, challenge: GrantChallenge, expected: ExpectedGrant, opts: CallOptions = {}): Promise<string> {
    const request = this.checked(lowerAddress(wallet, "wallet"), challenge, expected);
    return this.prompt(request, opts);
  }

  /** Server-side, with the same API key as `challenge`: turn the signature into a grant. Pass it to `wallet.useGrant`. */
  async create(challengeId: string, signature: string, opts: CallOptions = {}): Promise<WalletGrant> {
    return this.partner().post("/v3/grants", { challengeId, signature }, undefined, this.o.signal(opts));
  }

  /** `challenge`, `sign` and `create` in one call, for a process that holds both the API key and the wallet. */
  async request(wallet: string, request: ExpectedGrant, opts: CallOptions = {}): Promise<WalletGrant> {
    const challenge = await this.challenge(wallet, request, opts);
    return this.create(challenge.challengeId, await this.sign(wallet, challenge, request, opts), opts);
  }

  /** Every app the wallet has given access to, revoked ones included. One signature; no API key or login. */
  async list(wallet: string, opts: CallOptions = {}): Promise<WalletGrant[]> {
    return (await this.manage<{ grants: WalletGrant[] }>(wallet, "list", {}, opts)).grants;
  }

  /** Narrow a grant to `scopes` and an expiry no later than it has. Widening needs a new grant. One signature. */
  async reduce(wallet: string, grantId: string, to: GrantRequest, opts: CallOptions = {}): Promise<WalletGrant> {
    return this.manage(wallet, "reduce", { grantId: canonicalId(grantId), scopes: sortedScopes(to.scopes), expiresAt: expiry(to.expiresAt) }, opts);
  }

  /** End a grant. One signature. */
  async revoke(wallet: string, grantId: string, opts: CallOptions = {}): Promise<void> {
    await this.manage(wallet, "revoke", { grantId: canonicalId(grantId) }, opts);
  }

  private async manage<T>(
    wallet: string,
    operation: "list" | "reduce" | "revoke",
    fields: { grantId?: string; scopes?: GrantScope[]; expiresAt?: string | null },
    opts: CallOptions,
  ): Promise<T> {
    const body = { wallet: lowerAddress(wallet, "wallet"), operation, issuedAt: Math.floor(Date.now() / 1000) - CLOCK_SKEW_SECONDS, ...fields };
    const request = typedDataRequest(body.wallet, {
      domain: DOMAIN,
      primaryType: "ManageGrant",
      types: jsonTypes(MANAGE_TYPES),
      message: {
        wallet: body.wallet,
        environment: this.o.environment,
        operation,
        grantId: fields.grantId ?? "",
        scopes: fields.scopes?.join(",") ?? "",
        expiresAt: fields.expiresAt === undefined ? "" : (fields.expiresAt ?? "never"),
        issuedAt: body.issuedAt,
      },
    });
    const signature = await this.prompt(request, opts);
    return this.o.owner.post<T>("/v3/grants/manage", { ...body, signature }, undefined, this.o.signal(opts));
  }

  private prompt(request: Eip1193Request, opts: CallOptions): Promise<string> {
    return onChain(this.o.provider, "0x89", () => signWith(this.o.provider, request), this.o.signal(opts), { signatureOnly: true });
  }

  private partner(): Http {
    if (!this.o.partner) throw new Error("grants are requested with your API key, on your server: pass `apiKey` instead of `partnerId`");
    return this.o.partner;
  }

  /** The grant message rebuilt from what was asked for, or a refusal when the server's differs. */
  private checked(wallet: string, challenge: GrantChallenge, expected: ExpectedGrant): Eip1193Request {
    const refuse = (why: string): never => {
      throw new SafetyCheckError(`refusing to sign grant ${String(challenge?.challengeId ?? "")}: ${why}`, challenge);
    };
    if (!challenge || typeof challenge !== "object" || !challenge.typedData || typeof challenge.typedData !== "object" ||
      !challenge.typedData.message || typeof challenge.typedData.message !== "object" || Array.isArray(challenge.typedData.message) ||
      typeof challenge.challengeId !== "string" || !challenge.challengeId.trim()) {
      refuse("its typed data is malformed");
    }
    const got = challenge.typedData.message as Record<string, unknown>;
    const partnerId = expected.partnerId ?? this.o.partnerId;
    if (partnerId !== undefined && String(got.partnerId).toLowerCase() !== partnerId.toLowerCase()) refuse(`it is for partner ${String(got.partnerId)}`);
    for (const name of ["partnerId", "partnerName", "credentialId", "notice"]) {
      if (typeof got[name] !== "string" || !got[name].trim()) refuse(`its ${name} is missing`);
    }
    const signBy = Date.parse(challenge.signBy);
    if (!(signBy > Date.now())) refuse("its signing deadline has passed");
    const message = {
      wallet,
      environment: this.o.environment,
      // Who is asking, and the wording shown to the user, come from the server; neither changes what the grant allows.
      partnerId: got.partnerId,
      partnerName: got.partnerName,
      credentialId: got.credentialId,
      notice: got.notice,
      scopes: sortedScopes(expected.scopes).join(","),
      expiresAt: expiry(expected.expiresAt) ?? "never",
      challengeId: challenge.challengeId,
      signBy: new Date(signBy).toISOString(),
    };
    for (const [name, want] of Object.entries(message)) {
      const same = name === "wallet" ? String(got[name]).toLowerCase() === want : got[name] === want;
      if (!same) refuse(`${name} is ${JSON.stringify(got[name])}, not ${JSON.stringify(want)}`);
    }
    const request = typedDataRequest(wallet, { domain: DOMAIN, primaryType: "WalletGrant", types: jsonTypes(GRANT_TYPES), message });
    const asked = { ...challenge.typedData, message: { ...got, wallet } };
    if (!sameRequest(request, { method: request.method, params: [wallet, JSON.stringify(asked)] })) refuse("its signed structure differs");
    return request;
  }
}

function sortedScopes(scopes: readonly GrantScope[]): GrantScope[] {
  if (!scopes.length || new Set(scopes).size !== scopes.length) throw new Error("scopes must list each permission once");
  return [...scopes].sort();
}

/** RFC 3339 UTC with milliseconds, the form the signature commits to; null stays null. */
function expiry(at: Date | string | null): string | null {
  if (at === null) return null;
  const ms = typeof at === "string" ? Date.parse(at) : at instanceof Date ? at.getTime() : NaN;
  if (!Number.isFinite(ms)) throw new Error("expiresAt must be a date, or null for access until revoked");
  return new Date(ms).toISOString();
}

export function canonicalGrantId(id: string): string {
  const canonical = id.toLowerCase();
  if (!UUID.test(canonical)) throw new Error("grantId must be a grant's id");
  return canonical;
}

const canonicalId = canonicalGrantId;
