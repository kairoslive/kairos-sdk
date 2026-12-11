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

## Recover a single-venue order

Store the venue, order terms and `clientOrderId` before placing the order. If the response is lost or the outcome is unknown, read the existing action when you have its ID, then look up the order using the original venue and client order ID.

```ts
const order = await sdk.wallet.orderByClientId(wallet, "polymarket", storedClientOrderId);
// Inspect order.status and order.terminalFillVerification when an order is returned.
```

A `null` result or an unavailable venue leaves the outcome unresolved. Retry the lookup and preserve the original ID and order terms if you retry placement. For a routed order, read the action and reconcile each leg using its own ID.

For external signing, pass the same ID as `client_order_id` when creating the intent and as `clientOrderId` when submitting it. If submission is uncertain, call `client.getOrderByClientId("polymarket", clientOrderId)` with `trade:read`. It includes terminal orders.

## Handling an unavailable balance

If `status.balanceUnavailable` is true, check `status.venues` for the affected venue and retry the status read before prompting for a deposit there. For example, use `sdk.wallet.status(wallet, { venue: "polymarket" })` to retry only Polymarket. A venue with a confirmed zero balance can still report its own `next: "fund"`.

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

## Privy and other embedded wallets

Pass the embedded wallet's provider (`await wallet.getEthereumProvider()`) and its own address, not a smart-wallet address: Kairos accepts only the wallet key's 65-byte signatures. Add Polygon, BNB Chain and Arbitrum One to the app's supported chains. A wallet that cannot switch still signs, because every signature names its own chain, but transactions (Predict.fun approvals and fee payments, BNB funding) need the wallet on BNB Chain or Polygon. When the wallet has no `wallet_sendCalls`, the SDK sends the same calls one transaction at a time.

## Paying your users' gas

By default the wallet sends its own transactions and pays their gas. To pay it yourself, pass `sponsorTransaction`. That can be your wallet provider's sponsorship or your own relayer: any function that sends the call and resolves to its on-chain transaction hash. The SDK then sends every transaction through it, and the wallet only signs. It also tells Kairos (`X-Kairos-Gas: sponsored`), which then never asks the wallet to hold BNB or POL.

```ts
import { useSendTransaction } from "@privy-io/react-auth";

const { sendTransaction } = useSendTransaction();
const kairos = createKairos({
  wallet: {
    baseUrl, partnerId, provider,
    // Privy reads a string `value` as text, so pass it as a bigint.
    sponsorTransaction: ({ value, ...tx }) => sendTransaction({ ...tx, value: BigInt(value) }, { sponsor: true }).then((r) => r.hash),
  },
});
```

Each call arrives as `{ chainId, from, to, data, value }` (`value` is wei as a hex string), and the sponsor sets gas, fees and nonce. Calls go one at a time. In an approvals batch, when the sponsor refuses a call for arriving too fast (HTTP `429`, or Privy's `too_many_requests`), the SDK waits and asks for the same call again, so a 12-approval Predict.fun setup gets through a provider's rate limit. A single transaction, such as a funding deposit, is never sent twice: its error is yours to handle. The sponsor must pay gas in BNB or POL (not in the wallet's USDT), resolve to the mined transaction hash (not a user-operation hash), and never send a call after its step expires. Privy's sponsorship upgrades the wallet with EIP-7702, and USDC then refuses the wallet's permit signatures. Fund sponsored wallets from USDT on BNB Chain, pUSD or Hyperliquid spot USDC instead.
