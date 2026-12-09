import type { CallOptions } from "./common.ts";
import { extractCellUrl, resolveTrustedCellOrigins } from "./perps.ts";
import { RestClient, type ExecutionPaths, type RestOptions } from "./rest.ts";

export const EXECUTION_URL = "https://execution.kairos.trade";

type GetQuery<P extends keyof ExecutionPaths> = NonNullable<NonNullable<ExecutionPaths[P]["get"]>["parameters"]["query"]>;
type PostBody<P extends keyof ExecutionPaths> = NonNullable<NonNullable<ExecutionPaths[P]["post"]>["requestBody"]>["content"]["application/json"];

export type RouteQuoteQuery = GetQuery<"/orders/route-quote">;
export type RouteBuyInput = PostBody<"/orders/route-buy">;
export type RouteCloseInput = PostBody<"/orders/route-close">;
export type RouteLinkInput = PostBody<"/orders/market-links">;

export interface ExecutionOptions extends RestOptions {
  /**
   * Exact HTTPS origins allowed when following `cell_url` on `503 CELL_UNAVAILABLE` (combo calls on a host that does not
   * serve Polymarket). Defaults to the Kairos cells for the standard staging and production hosts; none for a custom `baseUrl`.
   */
  trustedCellOrigins?: readonly string[];
}

/** Trading API for authenticated accounts. Partner wallets use WalletClient instead. */
export class ExecutionClient extends RestClient<ExecutionPaths> {
  private readonly options: RestOptions;
  private readonly trustedCellOrigins: ReadonlySet<string>;
  private readonly cells = new Map<string, RestClient<ExecutionPaths>>();

  constructor(options: ExecutionOptions = {}) {
    const baseUrl = options.baseUrl ?? EXECUTION_URL;
    super({ ...options, baseUrl });
    this.options = { auth: options.auth, fetch: options.fetch };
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
    return this.request("POST", "/orders/route-buy", { body, signal: opts.signal });
  }

  routeClose(body: RouteCloseInput, opts: CallOptions = {}) {
    return this.request("POST", "/orders/route-close", { body, signal: opts.signal });
  }

  routes(query?: GetQuery<"/orders/routes">, opts: CallOptions = {}) {
    return this.request("GET", "/orders/routes", { query, signal: opts.signal });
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
