# Live Conformance Testing

`test/live/bench.test.ts` exercises every live-eligible SDK method and generated OpenAPI operation against a real Kairos environment and asserts in `after()` that no `live-*` entry in `test/live/coverage-manifest.ts` was left unexercised.

## Environment Variables

| Variable | Description |
| --- | --- |
| `KAIROS_ENV` | `production` (default) or `staging` |
| `KAIROS_CREDENTIALS_FILE` | Path to JSON `{ client_id, api_key, api_secret }` (or set `KAIROS_CLIENT_ID`, `KAIROS_API_KEY`, `KAIROS_API_SECRET`) |
| `KAIROS_PARTNER_ID` | Partner ID for `/v3` wallet routes |
| `KAIROS_LIVE_WRITES` | Set to `1` (staging only) to run safe resting-order place + cancel tests |
| `KAIROS_TEST_WALLET_KEY_FILE` | Path to a `0600` hex private key file for staging write tests |

## Running

```bash
# Public read-only bench against production
KAIROS_ENV=production pnpm test:live

# Full authenticated read-only bench against staging
KAIROS_ENV=staging \
  KAIROS_CREDENTIALS_FILE=~/.config/kairos/staging-api-key.json \
  KAIROS_PARTNER_ID=your-partner-id \
  pnpm test:live

# Full read + safe write bench against staging (places a 0.01 resting limit and cancels it)
KAIROS_ENV=staging \
  KAIROS_CREDENTIALS_FILE=~/.config/kairos/staging-api-key.json \
  KAIROS_PARTNER_ID=your-partner-id \
  KAIROS_LIVE_WRITES=1 \
  KAIROS_TEST_WALLET_KEY_FILE=/path/to/staging-wallet.key \
  pnpm test:live
```
