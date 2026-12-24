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

## Handling an unavailable balance

If `status.balanceUnavailable` is true, check `status.venues` for the affected venue and retry the status read before prompting for a deposit there. For example, use `sdk.wallet.status(wallet, { venue: "polymarket" })` to retry only Polymarket. A venue with a confirmed zero balance can still report its own `next: "fund"`.

## Perps reads, withdrawals and bridge prices

```ts
const perpOrders = await sdk.wallet.perpOrders(wallet, { venue: "hyperliquid_perps", open: true, limit: 20 });
const portfolio = await sdk.wallet.perpPortfolio(wallet, { venue: "hyperliquid_perps" });
const prices = await sdk.wallet.bridgeQuote(wallet, {
  sourceVenue: "polymarket",
  destinationVenue: "hyperliquid",
  amount: "100",
});
```

Polymarket Perps is served by a regional executor. When the base URL names one, perp reads and moves go there by themselves, but only to an origin on your environment's allowlist (`resolveTrustedCellOrigins(baseUrl)`). For a custom base URL, pass `trustedCellOrigins`.

`bridgeQuote` only compares prices. To transfer collateral, use a move.

## Move collateral

A move takes collateral from one of the wallet's venue accounts to another, or out to the wallet itself.

```ts
const quote = await sdk.wallet.quoteMove(wallet, {
  from: { venue: "hyperliquid", asset: "USDC" },
  to: { venue: "predictfun", asset: "USDT" },
  amount: "50",
});
// Show quote.amountIn, quote.minimumReceived and quote.feeUsd, then:
const moved = await sdk.wallet.move(wallet, quote);
```

| Venue | Asset | |
| --- | --- | --- |
| `polymarket`, `polymarket_perps` | `pUSD` | |
| `predictfun` | `USDT` | As a source, the wallet sends the transactions and pays BNB gas |
| `hyperliquid` | `USDC` | |
| `tempo` | `USDC.e` | As a source, needs a one-time approval (below) |
| `polygon` | `pUSD`, `USDC.e` | Destination only: the wallet's own address |

- `amount` is what leaves the source. With `deliverExactly: true` it is the least that must arrive; `maxAmount` then caps what may leave.
- A quote lasts about three minutes and works once. It is plain JSON, so one process can price it and another can run it.
- A bridge (`moved.type === "move"`) has arrived when `move` returns. Within Polymarket the transfer was only submitted: follow `moved.id` with `perpTransfer` (`perpDeposit`, `perpWithdraw`) or `withdrawal` (`withdraw`) until it is `confirmed`.
- Before each signature the SDK checks that the request moves no more than the quote allows, only into the bridge's contracts or the wallet's own accounts. Otherwise it throws `SafetyCheckError` and nothing is signed. The bridge's order id is opaque, so the check cannot prove where the bridge will deliver.
- If a move fails with `outcomeUnknown`, or the connection drops, read `getAction(error.step.id)` or call `move` again with the same quote. Never start with a new quote.

**pUSD going from Polymarket to another venue** is paid to a single-use address that the bridge picks. The SDK cannot tell whose address it is, so it refuses until you vouch for it:

```ts
await sdk.wallet.move(wallet, quote, {
  // Look providerRequestId up with the bridge and compare its deposit address with `to`.
  approveDeposit: async ({ to, amountRaw, providerRequestId }) => isRelayDepositAddress(providerRequestId, to, amountRaw),
});
```

## Tempo balances

`status(wallet, { include: "tempo" })` adds the wallet's USDC.e on Tempo as `fundingSources`. It can fund moves and routed buys once the wallet has approved Permit2. Until then those calls throw `TempoApprovalRequiredError`:

```ts
try {
  quote = await sdk.wallet.quoteMove(wallet, input);
} catch (error) {
  if (!(error instanceof TempoApprovalRequiredError)) throw error;
  await sdk.wallet.approveTempo(wallet, error.approvals); // one or two transactions, once per wallet
  quote = await sdk.wallet.quoteMove(wallet, input);
}
```

`move` can throw it too; ask for a new quote after approving.

## Routed orders

`routedOrder` splits a buy across every venue the market is linked on, or a sell across every venue that holds the outcome.

```ts
await sdk.wallet.routedOrder(wallet, {
  market, outcome: "Yes", side: "buy", size: 100,
  limitPrice: 0.55,       // worst price of any order, before fees
  maxPrice: 0.56,         // worst price with fees
  timeInForce: "GTD",     // what does not fill at once rests, as one more signature
  expiresAt,
}, { approveRoute: (route) => confirm(route) });
```

Default `timeInForce` is `FAK`. `GTC` and `GTD` need `limitPrice`; `postOnly` needs one of them. The SDK refuses a plan that breaks your price, size, side or expiry before the wallet signs. `routeQuote` prices the same input without placing anything.

- A venue that is not set up is left out of the plan: see `route.notes`. If its setup lapses while the route runs, that leg throws `SafetyCheckError` instead of signing setup. Run `setup`, read `orders` for any leg already placed, then route what is left.
- Pass `resumeAction` the same step object `prepareRoutedOrder` returned. A copy, or a step read by id in another process, is not checked against your order unless you pass `checkStep`.

## Buy with balances held elsewhere

`tradePlans.prepareRouted` routes a buy and bridges what each venue is short of, from the balances you list. Each source carries the user's own cap.

```ts
const input = {
  wallet, market, outcome: "Yes", size: 50, maxPrice: "0.6",
  funding: [
    { sourceChainId: "4217", sourceToken: TEMPO_USDCE, maxAmountRaw: "30000000", slippageBps: 50 },
    { sourceChainId: "137", sourceToken: PUSD, maxAmountRaw: "30000000", slippageBps: 50 },
  ],
  tradeSubmitBefore,
};
const { route, legs } = await sdk.wallet.tradePlans.prepareRouted(input, { idempotencyKey });
// Show `route`. Then, for each leg the user approved:
for (const { index, plan } of legs) {
  if (!plan) continue;
  await sdk.wallet.tradePlans.runPrepared(plan, {
    wallet, order: route.legs[index], funding: input.funding, tradeSubmitBefore,
  }, { approveDeposit });
}
```

- A plan may bridge from two sources at once (`plan.funding` and `plan.secondFunding`). Both must be on your list, within their caps, and pass the same checks. The order is placed once both arrive; if one does not, what arrived stays in `plan.tradingWallet`.
- A leg with `status: "waiting_for_prior_funding"` gets its plan when you call `prepareRouted` again with the same input and `idempotencyKey`.
- USDT on BNB Chain is sent by the wallet's own transactions. `runPrepared` refuses those plans: use `answer`, `execute` and `report`.
- An immediate Polymarket buy costs whole cents, so its plan may order slightly fewer shares than its leg: `plan.order.size` has the size.
- `completed` means a resting order is on the venue, or an immediate one filled at least partly: read `execution.filledSize`.

## Trading fees

Read what a wallet owes with `fees.summary`, and pay it with `fees.settleAll(wallet)`. Some partners are billed per venue. Others have one USD total (`unifiedOwedMicroUsd`) that can be paid on any of `availableRails`:

```ts
await sdk.wallet.fees.settle(wallet, "polymarket");                             // one venue's debt
await sdk.wallet.fees.settle(wallet, { rail: "base:usdc" }, { maxUsd: 25 });    // the USD total
```

The SDK asks the wallet only for a single transfer of the settled amount to Kairos's fee treasury (`KAIROS_FEE_TREASURY`). It refuses `relay_bridge`, whose payment cannot be checked before signing.

## Keep reading a wallet between visits

A login lasts a day and needs the wallet present. With a grant, the wallet signs once and your API key can keep reading it. A grant can never trade or move funds.

```ts
// Your server, with `apiKey`:
const challenge = await server.wallet.grants.challenge(wallet, { scopes: ["position:read", "trade:read"], expiresAt });
// The user's browser, with `partnerId`. It refuses a challenge that differs from what you say it should be:
const signature = await browser.wallet.grants.sign(wallet, challenge, { scopes: ["position:read", "trade:read"], expiresAt });
// Your server, within five minutes:
const grant = await server.wallet.grants.create(challenge.challengeId, signature);
server.wallet.useGrant(wallet, grant);
await server.wallet.positions(wallet); // no login
```

| Scope | Calls |
| --- | --- |
| `balance:read` | `status` |
| `position:read` | `positions`, `perpPortfolio` |
| `trade:read` | `orders`, `perpOrders` |
| `quote:read` | `routeQuote`, `bridgeQuote` (a sell quote can reveal exact holdings: tell the user) |
| `trade:prepare` | `tradePreview`: the unsigned orders a routed buy would place |

Store the grant with the user it belongs to, and never let a client choose which grant to use. `expiresAt: null` means access until revoked; ask for it only when the user has agreed to that. A server that only reads through grants can leave `provider` out. Use your environment's central base URL.

The wallet can review and end access itself, with no API key or login: `grants.list(wallet)`, `grants.reduce(wallet, id, { scopes, expiresAt })` and `grants.revoke(wallet, id)`.

## Kalshi

Kalshi orders and cancels are signed with a Kalshi trading key, not by the wallet. The key stays with you: pass a function that signs with it. Kairos must first have your partner's read-only Kalshi key.

```ts
import { constants, sign } from "node:crypto";

const kairos = createKairos({
  wallet: {
    baseUrl, partnerId, provider,
    // An RSA key. For Ed25519: sign(null, Buffer.from(message), key).toString("base64").
    kalshiSigner: ({ message }) => sign("sha256", Buffer.from(message), {
      key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32,
    }).toString("base64"),
  },
});
await kairos.wallet.setup(wallet, { venues: ["kalshi"], kalshi: { tradingKeyId, publicKeyPem } });
await kairos.wallet.order(wallet, { market: "kalshi:KXBTCD-26DEC3117-T100000", outcome: "Yes", side: "buy", price: "0.40", size: "5" });
await kairos.wallet.cancelAll(wallet, { venue: "kalshi" }); // cancelAll(wallet) without `venue` covers EVM venues only
```

- The SDK builds `message` itself, and only for placing an order in an order action or cancelling in a cancel action. Any other Kalshi call is refused.
- **Kalshi's signature covers only `<timestampMs><httpMethod><path>` — neither the request body nor the query string.** Kalshi accepts signatures for about 30 seconds (Kairos pre-checks within 25 seconds). Within that window, a compromised server or anyone holding a `POST` signature can place **any** order — any market, side, price, or size — or multiple orders on that key, and a batch `DELETE` signature can cancel any orders on that key. `body` shows what Kairos says it will send, so you can check or log it, but it is not cryptographically bound to the signature. Keep `kalshiSigner` on a trusted backend (never in a browser or app) and isolate funds on a dedicated trading key whose account holds only what you mean to risk.
- Keep the clock of the machine that signs within 25 seconds of real time.
- Without `kalshiSigner`, any Kalshi order, Kalshi cancel, or routed order with a Kalshi leg is refused before any signature (`setup` only binds the public key id with an EVM `personal_sign`).
- To cancel raw Kalshi venue order ids, pass `cancel(wallet, [], { venue: "kalshi", venueOrderIds })`.

## Split, merge and redeem

`onchain.split`, `merge` and `redeem` work on Polymarket positions without gas. Before signing, the SDK checks that the batch does only that, on that market, for that amount.

- **Splits** may include an unlimited pUSD approval, but only for the two Polymarket contracts that trading needs it for. Any other approval must be for exactly the amount.
- **Redeeming a V1 (CTF) market** settles the whole position. `amountRaw` must be the full balance of the winning outcome, and any tokens of the other outcome are burned with it. The SDK derives both token ids from the condition id, so tokens of another market cannot be moved.

## Reconcile after an outage

`orderRecovery(wallet, { from, until })` returns every Polymarket order and fill recorded in a past window of up to 24 hours, from one consistent snapshot. A fill's `fillId` equals `data.id` of its `trade.executed` webhook, so you can skip the ones you already have. Fills can be recorded late: ask for the same window again to find them. A window with more than 1,000 records answers `409`; use a shorter one.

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
