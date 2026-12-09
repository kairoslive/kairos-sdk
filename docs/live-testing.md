# Live Testing Against Kairos

The SDK includes a live conformance test bench under `test/live/` that exercises the real Kairos APIs and enforces a coverage manifest (`test/live/coverage-manifest.ts`) against every generated OpenAPI operation and public SDK method.

## Running read-only checks (default)

Public unauthenticated read checks run against production by default:

```bash
pnpm test:live
```

To target staging with an API key and partner ID:

```bash
KAIROS_ENV=staging \
KAIROS_PARTNER_ID=your-partner-id \
KAIROS_CREDENTIALS_FILE=/path/to/api-key.json \
pnpm test:live
```

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `KAIROS_ENV` | `production` | Target environment (`production` or `staging`). |
| `KAIROS_MARKET_DATA_URL` | `https://[staging-]md.kairos.trade` | Override Market Data API base URL. |
| `KAIROS_DATA_URL` | `https://[staging-]data.kairos.trade` | Override Data API base URL. |
| `KAIROS_EXECUTION_URL` | `https://[staging-]execution.kairos.trade` | Override Execution API base URL. |
| `KAIROS_STREAM_URL` | `wss://[staging-]stream.kairos.trade` | Override Market Stream WebSocket URL. |
| `KAIROS_PARTNER_ID` | — | Partner ID for `/v3` wallet routes (`X-Kairos-Partner-Id`). |
| `KAIROS_CREDENTIALS_FILE` | — | Path to JSON file `{ client_id, api_key, api_secret }`. |
| `KAIROS_CLIENT_ID`, `KAIROS_API_KEY`, `KAIROS_API_SECRET` | — | Inline API key credentials (alternative to `KAIROS_CREDENTIALS_FILE`). |
| `KAIROS_LIVE_WRITES` | `0` | Set to `1` (staging only) to opt in to safe write tests. |

## Safety rules

- Missing credentials always **skip with an explicit reason** rather than silently passing.
- `KAIROS_LIVE_WRITES=1` is rejected unless `KAIROS_ENV=staging`.
- Every run prints a per-endpoint summary table (`STATUS`, `LATENCY`, `ENDPOINT`, `DETAIL`).
