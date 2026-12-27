# Secret rotation

## Ground rules

- Test and production never share a secret value. Rotate them separately.
- Generate secrets with a CSPRNG:
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
- Store them in a password manager, set them with `wrangler secret put` (it
  prompts; nothing lands in shell history) and in Vercel's encrypted env
  settings. Never in git, chat, logs, screenshots or test fixtures.
- Keep a rotation log outside the repo: date, secret name, who rotated, why.
- After any rotation, do the verification listed for that secret.
- If a secret is **suspected compromised**, rotate immediately and follow the
  matching section in [incident-playbook.md](incident-playbook.md); do not wait
  for a quiet window.

## Shared secrets between Worker and website

The Worker and the Vercel functions share two values. Each side reads one env
name:

| Value | Worker secret | Vercel env (site) |
| --- | --- | --- |
| Order-creation API key | `WEBSITE_API_KEY` | `CHECKOUT_API_KEY` |
| Webhook signing key | `WEBHOOK_SIGNING_SECRET` | `CHECKOUT_WEBHOOK_SECRET` |

Changing a Vercel environment variable only affects **new** deployments, so
always update Vercel and redeploy the site, then update the Worker secret (or
the reverse where noted below). `wrangler secret put` rolls out a new Worker
version immediately.

### `WEBSITE_API_KEY` / `CHECKOUT_API_KEY`

Rotation causes a short window where the two sides disagree and new checkouts
fail with `502 checkout_unavailable` (existing checkout pages and in-flight
payments are unaffected).

1. Generate a new key.
2. Update `CHECKOUT_API_KEY` in Vercel **production** env and redeploy the site.
   The site now sends the new key; the Worker still expects the old one.
3. Immediately run `npx wrangler secret put WEBSITE_API_KEY --env production`
   with the new value.
4. Verify: create a test order through the site (or a direct `POST /api/orders`
   with the new key) → 201, and an old-key request → 401.
5. Do steps 2–3 back-to-back at low traffic. There is no dual-key overlap in
   this version.

### `WEBHOOK_SIGNING_SECRET` / `CHECKOUT_WEBHOOK_SECRET`

Webhook signatures are HMAC-SHA256 over `timestamp + "." + rawBody`; both sides
must hold the same key. A mismatch returns 401; the Worker retries with backoff
(1m, 5m, 15m, 1h, 3h, 6h, 12h; 8 attempts total) and signs each attempt with a
fresh timestamp, so a short mismatch only delays notifications.

1. Generate a new secret.
2. Update `CHECKOUT_WEBHOOK_SECRET` in Vercel and redeploy. Deliveries now fail
   signature verification and are retried.
3. Immediately run `npx wrangler secret put WEBHOOK_SIGNING_SECRET --env production`.
4. Verify in `/admin` that there are no new permanently failed webhooks and
   that pending events drain to `delivered`. If a test order is available, a
   small real payment confirms it end-to-end.
5. If a rotation gets stuck, setting both sides back to the previous value
   restores delivery of the queued events.

## Provider keys

### `ALCHEMY_API_KEY`

The key is part of the RPC URL (`https://…/v2/<key>`); Worker code never logs
request URLs, and Cloudflare's observability captures exceptions/tail events,
not outbound URLs.

1. In Alchemy create a new app/key with the same chains (Ethereum + BNB, or
   Sepolia + BNB testnet for the test environment).
2. `npx wrangler secret put ALCHEMY_API_KEY --env production`.
3. Check `/admin`: within a minute or two `last_success_at` for Ethereum and
   BSC should advance. If the new key lacks a chain, alerts fire for stale
   networks and `last_error` shows the provider error.
4. Delete the old key in Alchemy once the watcher is healthy.

TronGrid's key is only a header (`TRON-PRO-API-KEY`): create a new key in the
TronGrid dashboard, `wrangler secret put TRONGRID_API_KEY --env production`,
verify the TRON cursor advances, delete the old key.

## Receiving addresses

`RECEIVING_ADDRESS_EVM` and `RECEIVING_ADDRESS_TRON` are not secrets, but they
are integrity-critical: the checkout page displays the current value and the
watcher scans only the current address. Changing one while orders are open
would show the new address on existing checkout pages and leave late payments
to the old address unseen.

1. Pause new orders: `wrangler secret put CONFIRM_MAINNET_CONTRACTS --env production`
   with value `false`.
2. Wait until every open order is terminal: at least 30 minutes for the payment
   window to close, and clear the review queue so no `late_payment`/
   `wrong_amount` items still expect money at the old address. (Unpaid orders
   expire on their own; their amount locks remain reserved for 24 h but no
   longer accept payment.)
3. Set the new address secret. EVM addresses must be EIP-55 checksummed
   exactly; TRON must be Base58Check beginning with `T`.
4. Check a checkout page shows the new address, then re-enable with
   `CONFIRM_MAINNET_CONTRACTS=true`.

Payer funds go straight to the address; the Worker has no key and cannot move
or sweep anything.

## Cloudflare Access and admin

- `ACCESS_TEAM_DOMAIN`, `ACCESS_POLICY_AUD`: if you recreate the Access
  application, its AUD changes. Put the new AUD in `ACCESS_POLICY_AUD`
  (`wrangler secret put … --env production`). No downtime beyond the moment of
  change.
- Access signing keys (certificates) rotate on Cloudflare's side; the Worker
  fetches the team's JWKS and verifies whatever is published, so nothing to do.
- If someone with access leaves, remove them from the Access policy in the
  Cloudflare dashboard; no Worker change is needed. Review the Access audit
  log.
- To disable admin completely, delete the Access applications and delete the
  `ACCESS_TEAM_DOMAIN` and `ACCESS_POLICY_AUD` Worker secrets
  (`wrangler secret delete <NAME> --env production`); every admin API call
  then returns 503 `admin_disabled`.

## Alert webhook

`ALERT_WEBHOOK_URL` often embeds a token (Slack, Discord, etc.). Create a new
webhook in the provider, `wrangler secret put ALERT_WEBHOOK_URL --env production`,
trigger a test alert if the provider supports it (or wait for the next review
item), then delete the old webhook in the provider.

## Website-side secrets (Vercel, website repo)

- **`SUPABASE_SERVICE_ROLE_KEY`**: bypasses row-level security, so treat it as
  the most sensitive key. Rotate in Supabase Dashboard → Project Settings →
  API. If your project still uses the legacy JWT-based keys, rotating the JWT
  secret invalidates existing user sessions (users sign in again) and any other
  integration using that secret; update all of them. Update the Vercel env
  variable, redeploy, then create one order and confirm webhook release still
  works (both paths use the service role key).
- **`CHECKOUT_API_KEY` / `CHECKOUT_WEBHOOK_SECRET`**: see above.
- **`VITE_SUPABASE_ANON_KEY`**: public by design. Rotate only together with the
  Supabase JWT secret, and redeploy the site.
- **Cloudflare API tokens / Wrangler login** (deploy-time only): create a new
  token scoped to Workers Scripts + D1 edit for the needed account, use it in
  CI/secrets, revoke the old one.

## Cloudflare account-level

The Worker has no long-lived Cloudflare API token at runtime; `wrangler` uses
your login/OAuth token or a scoped API token on the machine or CI that deploys.
Revoke lost laptops' sessions in the Cloudflare dashboard (My Profile → API
Tokens / Sessions) and rotate any `CLOUDFLARE_API_TOKEN` stored in CI.
