import { CollateralClient } from "./collateral.ts";
import type { CallOptions } from "./common.ts";
import { extractCellUrl, resolveTrustedCellOrigins } from "./perps.ts";
import { RestClient, type ExecutionPaths, type RestOptions } from "./rest.ts";
import type { components as ExecutionComponents } from "./openapi/execution.ts";

export const EXECUTION_URL = "https://execution.kairos.trade";

type Exec = ExecutionComponents["schemas"];
type GetQuery<P extends keyof ExecutionPaths> = NonNullable<NonNullable<ExecutionPaths[P]["get"]>["parameters"]["query"]>;
type PostBody<P extends keyof ExecutionPaths> = NonNullable<NonNullable<ExecutionPaths[P]["post"]>["requestBody"]>["content"]["application/json"];

type RouteBuyDefaulted = "ceiling_all_in" | "collateral" | "post_only";
type RouteCloseDefaulted = "post_only" | "slippage_cents";

export type RouteQuoteQuery = GetQuery<"/orders/route-quote">;
export type RouteQuoteResult = Exec["OrderRouteQuoteResponse"];
export type RouteQuoteLeg = Exec["OrderRouteQuoteLeg"];
/** `POST /orders/route-buy`. The handler defaults `ceiling_all_in` and `post_only` to `false`, and omits `collateral` when unset. */
export type RouteBuyInput = Omit<PostBody<"/orders/route-buy">, RouteBuyDefaulted> & Partial<Pick<PostBody<"/orders/route-buy">, RouteBuyDefaulted>>;
export type RouteBuyResult = Exec["OrderRouteBuyResponse"];
/** `POST /orders/route-close`. The handler defaults `post_only` to `false` and `slippage_cents` to `5`. */
export type RouteCloseInput = Omit<PostBody<"/orders/route-close">, RouteCloseDefaulted> & Partial<Pick<PostBody<"/orders/route-close">, RouteCloseDefaulted>>;
export type RouteCloseResult = Exec["OrderRouteCloseResponse"];
export type RouteView = Exec["OrderRouteView"];
export type RouteCancelResult = ExecutionPaths["/orders/routes/{id}/cancel"]["post"]["responses"][200]["content"]["application/json"];
export type RouteLinkInput = PostBody<"/orders/market-links">;
export type SorFeeEstimate = Exec["SorFeeEstimate"];

export interface ExecutionOptions extends RestOptions {
  /**
   * Exact HTTPS origins allowed when following `cell_url` on `503 CELL_UNAVAILABLE` (combo calls on a host that does not
   * serve Polymarket). Defaults to the Kairos cells for the standard hosts; none for a custom `baseUrl`.
   */
  trustedCellOrigins?: readonly string[];
}

/** Trading API for authenticated accounts. Partner wallets use WalletClient instead. */
export class ExecutionClient extends RestClient<ExecutionPaths> {
  /** Collateral moves between this account's ledgers (`/v1/collateral/*`). */
  readonly collateral: CollateralClient;
  private readonly options: RestOptions;
  private readonly trustedCellOrigins: ReadonlySet<string>;
  private readonly cells = new Map<string, RestClient<ExecutionPaths>>();

  constructor(options: ExecutionOptions = {}) {
    const baseUrl = options.baseUrl ?? EXECUTION_URL;
    super({ ...options, baseUrl });
    this.options = { auth: options.auth, fetch: options.fetch };
    this.collateral = new CollateralClient({ ...this.options, baseUrl });
    this.trustedCellOrigins = resolveTrustedCellOrigins(baseUrl, options.trustedCellOrigins);
  }

  /** Runs `call` here, then once on the regional cell this host names when it answers `503 CELL_UNAVAILABLE`. */
  private async onOwner<T>(call: (client: RestClient<ExecutionPaths>) => Promise<T>): Promise<T> {
    try {
      return await call(this);
    } catch (err) {
      const cellUrl = extractCellUrl(err, "CELL_UNAVAILABLE");
      if (!cellUrl || !this.trustedCellOrigins.has(cellUrl)) throw err;
      let cell = this.cells.get(cellUrl);
      if (!cell) {
        cell = new RestClient<ExecutionPaths>({ ...this.options, baseUrl: cellUrl });
        this.cells.set(cellUrl, cell);
      }
      return await call(cell);
    }
  }

  routeFees(query: GetQuery<"/orders/route-fees">, opts: CallOptions = {}) {
    return this.request("GET", "/orders/route-fees", { query, signal: opts.signal });
  }

  routeQuote(query: RouteQuoteQuery, opts: CallOptions = {}) {
    return this.request("GET", "/orders/route-quote", { query, signal: opts.signal });
  }

  routeBuy(body: RouteBuyInput, opts: CallOptions = {}) {
    return this.request("POST", "/orders/route-buy", { body: body as PostBody<"/orders/route-buy">, signal: opts.signal });
  }

  routeClose(body: RouteCloseInput, opts: CallOptions = {}) {
    return this.request("POST", "/orders/route-close", { body: body as PostBody<"/orders/route-close">, signal: opts.signal });
  }

  routes(query?: GetQuery<"/orders/routes">, opts: CallOptions = {}) {
    return this.request("GET", "/orders/routes", { query, signal: opts.signal });
  }

  /** `POST /orders/routes/{id}/cancel`: requests cancellation of a resting routed order and its outstanding legs. */
  routeCancel(id: string, opts: CallOptions = {}) {
    const routeId = typeof id === "string" ? id.trim() : "";
    if (!routeId) throw new TypeError("route id is required");
    return this.request("POST", "/orders/routes/{id}/cancel", { path: { id: routeId }, signal: opts.signal });
  }

  routeLink(body: RouteLinkInput, opts: CallOptions = {}) {
    return this.request("POST", "/orders/market-links", { body, signal: opts.signal });
  }

  comboQuote(body: PostBody<"/combo/quote">, opts: CallOptions = {}) {
    return this.onOwner((c) => c.request("POST", "/combo/quote", { body, signal: opts.signal }));
  }

  comboBuy(body: PostBody<"/combo/execute">, opts: CallOptions = {}) {
    return this.onOwner((c) => c.request("POST", "/combo/execute", { body, signal: opts.signal }));
  }

  comboPositions(opts: CallOptions = {}) {
    return this.onOwner((c) => c.request("GET", "/combo/positions", opts));
  }

  comboCashOutQuote(body: PostBody<"/combo/cash-out-quote">, opts: CallOptions = {}) {
    return this.onOwner((c) => c.request("POST", "/combo/cash-out-quote", { body, signal: opts.signal }));
  }

  comboCashOut(body: PostBody<"/combo/cash-out">, opts: CallOptions = {}) {
    return this.onOwner((c) => c.request("POST", "/combo/cash-out", { body, signal: opts.signal }));
  }

  comboRedeem(body: PostBody<"/combo/redeem">, opts: CallOptions = {}) {
    return this.onOwner((c) => c.request("POST", "/combo/redeem", { body, signal: opts.signal }));
  }
}
