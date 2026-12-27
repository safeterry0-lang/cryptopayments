# Setup

Everything the Worker needs is configured with Wrangler secrets/vars and two D1
databases (`test` and `production`). Nothing secret belongs in this repository
or in `wrangler.toml`.

> **OS note**: `workerd` (and therefore `wrangler dev`, `wrangler deploy`,
> `wrangler d1 …` and the default Vitest pool) has no Android build. Run every
> `wrangler` command below on macOS, Linux, Windows/WSL or a CI runner. On
> Termux use `npm run test:node`, `npm run typecheck`, `npm run lint` and
> `npm run probe:bsc` only.

## 1. Prerequisites

- Cloudflare account (Workers Free is enough to start; D1 and Access have free
  tiers).
- Node.js >= 22 and npm.
- An **Alchemy** account/API key with access to Ethereum and BNB Smart Chain
  (mainnet for production, Sepolia + BNB testnet for the test environment).
- A **TronGrid** API key (recommended; without it TronGrid rate limits are
  much lower).
- Public receiving addresses you control:
  - one EVM address (EIP-55 checksummed, e.g. from MetaMask/your wallet UI),
    used for both Ethereum and BSC;
  - one TRON address (Base58Check, starts with `T`).
  **Never** put a private key or seed phrase in any secret, file or message.
  The Worker only needs the public addresses.
- Cloudflare Zero Trust (Access) to protect the admin page/API.
- Optional: an alert webhook URL (Slack/Discord/PagerDuty/n8n generic webhook).

## 2. Install and check

```bash
npm ci
npm run typecheck
npm run lint
npm run test:node       # works on Termux
npm test                # on macOS/Linux/CI: same suite under workerd
npx wrangler login
```

## 3. Create D1 databases and fill in `wrangler.toml`

```bash
npx wrangler d1 create stablecoin-checkout-test
npx wrangler d1 create stablecoin-checkout-prod
```

Copy each printed `database_id` into `wrangler.toml`:

- `[[env.test.d1_databases]]` → `database_id = "<test id>"`
- `[[env.production.d1_databases]]` → `database_id = "<prod id>"`

Replace the `REPLACE_WITH_*` placeholders. Everything else in `wrangler.toml`
(worker names, `ENVIRONMENT`, `MAX_REQUESTS_PER_RUN = "48"`,
`ALERT_STALE_MINUTES = "10"`, cron `* * * * *`) is ready as-is.

Apply the schema to each database:

```bash
npm run db:migrate:test:remote        # stablecoin-checkout-test --env test
npm run db:migrate:prod:remote        # stablecoin-checkout-prod --env production
```

(`db:migrate:test:local` applies to local `wrangler dev` storage.)

## 4. Secrets

Secrets are per environment. Set them with `wrangler secret put` (it prompts, so
the value never appears in shell history) or pipe it from your password manager.
Generate random values locally with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Worker environment (`--env test`, and separately `--env production`)

| Name | Environments | Format / notes |
| --- | --- | --- |
| `ALCHEMY_API_KEY` | both | Alchemy key. Test env must be enabled for Ethereum Sepolia + BNB testnet; production for Ethereum + BNB mainnet. |
| `TRONGRID_API_KEY` | both | Sent as `TRON-PRO-API-KEY`. Optional, strongly recommended. |
| `RECEIVING_ADDRESS_EVM` | production | EIP-55 checksummed (exact case is validated). Used for Ethereum **and** BSC. |
| `RECEIVING_ADDRESS_TRON` | production | Base58Check, starts with `T`, checksum validated. |
| `TEST_RECEIVING_ADDRESS_EVM` | test only | Sepolia + BSC Testnet receiving address (EIP-55). |
| `TEST_RECEIVING_ADDRESS_TRON` | test only | TRON Nile receiving address. |
| `TEST_ETH_USDT_CONTRACT` | test only | Token contract to accept on Sepolia. Put only contracts you can actually get faucet tokens for. |
| `TEST_ETH_USDC_CONTRACT` | test only | Optional; omit to disable that pair. |
| `TEST_ETH_PYUSD_CONTRACT` | test only | Optional; omit if no test token exists. |
| `TEST_BSC_USDT_CONTRACT` | test only | BSC Testnet token contract. |
| `TEST_BSC_USDC_CONTRACT` | test only | Optional. |
| `TEST_TRON_USDT_CONTRACT` | test only | Nile test token contract. |
| `WEBSITE_API_KEY` | both | Random ≥ 32 bytes hex. The website sends it as `Authorization: Bearer …` to `POST /api/orders`. |
| `WEBHOOK_SIGNING_SECRET` | both | Random ≥ 32 bytes (hex or base64). Shared HMAC-SHA256 key. |
| `WEBSITE_WEBHOOK_URL` | both | `https://<your-site>/api/webhooks/checkout`. |
| `ACCESS_TEAM_DOMAIN` | both | e.g. `myteam.cloudflareaccess.com` (`https://` optional). |
| `ACCESS_POLICY_AUD` | both | Audience (AUD) tag of the Access application protecting admin. |
| `ALERT_WEBHOOK_URL` | both | Optional generic JSON webhook; leave unset to disable alerts. |
| `CONFIRM_MAINNET_CONTRACTS` | production | Safety gate. Leave unset until the production checklist in [deployment.md](deployment.md#production-checklist) is done. |

Example for the test environment (repeat with `--env production` for the
production-only secrets):

```bash
npx wrangler secret put ALCHEMY_API_KEY --env test
npx wrangler secret put TRONGRID_API_KEY --env test
npx wrangler secret put TEST_RECEIVING_ADDRESS_EVM --env test
npx wrangler secret put TEST_RECEIVING_ADDRESS_TRON --env test
npx wrangler secret put TEST_ETH_USDT_CONTRACT --env test
npx wrangler secret put TEST_BSC_USDT_CONTRACT --env test
npx wrangler secret put TEST_TRON_USDT_CONTRACT --env test
npx wrangler secret put WEBSITE_API_KEY --env test
npx wrangler secret put WEBHOOK_SIGNING_SECRET --env test
npx wrangler secret put WEBSITE_WEBHOOK_URL --env test
npx wrangler secret put ACCESS_TEAM_DOMAIN --env test
npx wrangler secret put ACCESS_POLICY_AUD --env test
npx wrangler secret put ALERT_WEBHOOK_URL --env test
```

The Worker **refuses to create orders** (HTTP 503) if the receiving addresses
for the active environment are missing or invalid, if no pairs are configured,
or if `WEBSITE_API_KEY` is unset. In production, `getPairs()` returns an empty
list until `CONFIRM_MAINNET_CONTRACTS=true`, so order creation stays disabled
even though the checkout page still loads.

### Local development

```bash
cp .dev.vars.example .dev.vars
# fill in fake/test values; .dev.vars is gitignored
npm run db:migrate:test:local
npm run dev            # wrangler dev --env test
```

The cron trigger does not fire on its own in `wrangler dev`. To exercise the
watcher locally:

```bash
npx wrangler dev --env test --test-scheduled
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"
```

(Cloudflare's `--test-scheduled` development route; confirm the URL for your
installed Wrangler version.) Never commit `.dev.vars`; only `.dev.vars.example`
is tracked, and it contains no real values.

## 5. Cloudflare Access for admin

1. Cloudflare dashboard → **Zero Trust → Access → Applications → Add an
   application → Self-hosted**.
2. Create **one** application whose destination is the admin API path on the
   production Worker hostname:
   `https://stablecoin-checkout.<subdomain>.workers.dev/api/admin/*`
   (or the custom domain if you attach one).
3. Policy: **Allow** → specific emails (or your email OTP/SSO provider) only.
   Do not use "Bypass" or "Everyone".
4. Copy that application's **Audience (AUD)** tag into `ACCESS_POLICY_AUD` and
   your team domain (e.g. `myteam.cloudflareaccess.com`) into
   `ACCESS_TEAM_DOMAIN`.
5. The Worker verifies the `Cf-Access-Jwt-Assertion` header (API calls through
   Access) or the `CF_Authorization` cookie (browser navigation) against the
   team's JWKS, checking issuer, audience and expiry. Without a valid JWT every
   `/api/admin/*` route returns 401; if the two env values are missing it
   returns 503 `admin_disabled`.

The Worker keeps exactly **one** AUD value, so the application protecting
`/api/admin/*` is the one that matters. The `/admin` HTML page itself is static
and contains no data; it only calls `/api/admin/*`, which is why it is safe to
leave outside Access (and why the admin page is unusable without the API
application's session). If you also want the page itself hidden behind Access,
add a second application for `https://<worker-host>/admin` with the same
policy — the browser then holds an Access session for the host, and API calls
still go through the `/api/admin/*` application. When in doubt, check that
`curl https://<worker-host>/api/admin/overview` without a session redirects to
Access (or returns 401) rather than returning JSON.

Use a **separate** Access application on the test Worker hostname for the test
environment; its AUD goes into the test `ACCESS_POLICY_AUD` secret. Test and
production use the same team domain but different AUD tags, which is what the
Worker checks.

## 6. Alert webhook (optional)

When `ALERT_WEBHOOK_URL` is set the Worker POSTs JSON at most once per key per
30 minutes (review items once per transfer):

```json
{
  "type": "network_stale | webhook_failing | review_item",
  "key": "stale_network:tron | webhook_failing:12 | review:transfer:7",
  "message": "human readable summary",
  "at": 1767225600000,
  "data": { "...": "diagnostic fields (no secrets)" }
}
```

Slack/Discord incoming webhooks accept this shape or can be fronted by a tiny
adapter; any automation that reads JSON works. Delivery failures are swallowed
and retried on the next tick after the cooldown (the alert is only recorded as
sent when the POST succeeds).

## 7. Website side (Vercel + Supabase)

The website integration is on branch `feat/stablecoin-checkout` in the site
repository; details are in that repo's `docs/checkout.md`. Summary:

1. Apply `supabase/migrations/0001_checkout.sql` to the Supabase project.
2. Set Vercel environment variables (server-only): `CHECKOUT_API_URL`,
   `CHECKOUT_API_KEY`, `CHECKOUT_WEBHOOK_SECRET`,
   `SUPABASE_SERVICE_ROLE_KEY`. The public `VITE_SUPABASE_URL` and
   `VITE_SUPABASE_ANON_KEY` are reused.
3. Use the **same** random values on both sides:
   - `CHECKOUT_API_KEY` (Vercel) = `WEBSITE_API_KEY` (Worker)
   - `CHECKOUT_WEBHOOK_SECRET` (Vercel) = `WEBHOOK_SIGNING_SECRET` (Worker)
4. Set `WEBSITE_WEBHOOK_URL` (Worker) to
   `https://<site-domain>/api/webhooks/checkout`.
5. Deploy the site branch only with approval, then deploy the Worker with
   `WEBSITE_WEBHOOK_URL` pointing at the live site.

## 8. BNB data check (brief step 3) — do this before relying on BSC

The Watcher discovers EVM payments with Alchemy's
`alchemy_getAssetTransfers`. Whether that returns **incoming BEP-20** transfers
on BSC under the free plan had to be verified with your key:

```bash
ALCHEMY_API_KEY=... npm run probe:bsc
```

Optional overrides: `BSC_PROBE_ADDRESS` (recipient to query),
`BSC_PROBE_CONTRACT` (defaults to BSC-pegged USDT), `BSC_PROBE_BLOCKS`
(default 2000). Exit codes: `0` pass (at least one incoming transfer returned),
`1` check failed / RPC error, `2` missing key. If the probe fails, do **not**
enable BSC: tell the maintainer and switch to another data source before
production (do not guess).

## 9. Testnet contracts and faucets

Testnet pairs exist only for contracts you put in `TEST_*_CONTRACT`; the
decimals are fixed per network (6 on Ethereum testnets/TRON, 18 on BSC
testnet), matching the mainnet tokens they emulate. Get test tokens from the
official faucets and confirm each contract address on the faucet/explorer
before setting it:

- Sepolia: Circle USDC faucet / Aave or Uniswap test token lists as available.
- BNB Smart Chain Testnet: Binance faucet + the testnet token listed there.
- TRON Nile: Nile faucet USDT.

Labels in the UI include `(TEST)` so a test deployment cannot be mistaken for a
real one.
