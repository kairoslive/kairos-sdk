# Partner v3 Wallet Guide

The `/v3` Wallet API lets partners build non-custodial trading apps without holding user private keys. Kairos prepares every EIP-712 typed-data or `personal_sign` step; your app's EIP-1193 provider signs it; the SDK submits the signature back.

## Client Setup

```ts
import { createKairos } from "@kairos.trade/sdk";

const sdk = createKairos({
  wallet: {
    partnerId: "your-partner-id",
    provider: eip1193Provider,
  },
});
```

## Lifecycle

1. **Check status**: `await sdk.wallet.status(wallet)` reports whether the wallet is ready on each venue and returns deposit addresses.
2. **One-time setup**: `await sdk.wallet.setup(wallet)` walks through approvals and venue onboarding.
3. **SIWE login**: `await sdk.wallet.login(wallet)` obtains a session token for reads (`orders`, `ordersPage`, `positions`, `positionsPage`, `combos`, `perpOrders`, `perpPortfolio`, `fees.summary`). You can restore a cached token with `sdk.wallet.useCredentials(wallet, token)`.
4. **Place & cancel orders**:
   - Polymarket markets use their `condition_id` (`0x` + 64 hex).
   - Other venues use `venue:market_id` (e.g. `predictfun:1027194`).
   - Prices are decimal strings in `0–1` (`"0.01"` to `"0.99"`).
   - `sdk.wallet.cancel(wallet, [orderId])` cancels one or more open orders.
5. **Low-level action control**: `startAction`, `getAction`, `answerAction`, and `resumeAction` let you inspect or pause between signing steps.

## Typed Perps, Withdrawals & Bridge Quotes (since 0.7.0)

```ts
const perpOrders = await sdk.wallet.perpOrders(wallet, { venue: "hyperliquid_perps", open: true, limit: 20 });
const portfolio = await sdk.wallet.perpPortfolio(wallet, { venue: "hyperliquid_perps" });
const quote = await sdk.wallet.bridgeQuote(wallet, {
  sourceVenue: "polymarket",
  destinationVenue: "hyperliquid",
  amount: "100",
});
```

If `/v3/wallets/{address}/perp-orders` or `/perp-portfolio` returns `503` with `{ cell_url }`, validate that `new URL(cell_url).origin` is in `resolveTrustedCellOrigins(baseUrl)` (the exact HTTPS allowlist for your environment) before retrying against a `WalletClient` configured with `baseUrl: cell_url`. Never forward credentials to an unverified origin.
