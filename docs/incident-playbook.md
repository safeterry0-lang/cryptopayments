# Incident playbook

What to do when something breaks. Keep this open during an incident and write
down times, commands and decisions; add an admin note (or audit entry) for every
manual money decision.

## Golden rules

- **Never mark an order paid from the browser or by trusting a screenshot.**
  Verify the transaction on-chain (contract address, recipient address, exact
  amount, block time, success) before resolving anything as paid.
- **No private keys or seed phrases** in chats, tickets, config or this repo.
  The system never needs them.
- **Pause first, diagnose second, when money may be mis-credited:** set
  `CONFIRM_MAINNET_CONTRACTS=false` (`wrangler secret put CONFIRM_MAINNET_CONTRACTS --env production`)
  to stop new orders, and remember existing checkout pages keep working.
  Deleting/blanking `WEBSITE_WEBHOOK_URL` stops webhook deliveries without
  losing events (they stay queued in the outbox).
- Do not edit D1 rows by hand unless the runbook below says so; the order state
  machine and unique indexes are what prevent double credits.
- Rotate any secret you suspect leaked **first**, then investigate (see
  [secret-rotation.md](secret-rotation.md)).

## Triage table

| Symptom | First look | Likely cause → action |
| --- | --- | --- |
| Alert `network_stale` / cursor `last_success_at` old | `/admin` watcher panel, Cloudflare cron logs, `scan_cursors.last_error` | Provider outage/rate limit, bad API key, cron not running, budget too low → sections 1–2 |
| Customer paid, order still `awaiting_payment` | `/admin` order + transfers; explorer | Not yet scanned / below finality / amount differs / wrong network / late → sections 1–3 |
| Transfer in **review** | `/admin` review list and reason | Wrong amount, late, replaced choice, second payment, unmatched → section 3 |
| Alert `webhook_failing` / site not released | `/admin` webhooks (`last_error`, attempts) | Site error, secret mismatch, wrong URL, DB error → section 4 |
| No alerts received at all | `alerts` table, `ALERT_WEBHOOK_URL` | URL wrong/removed, provider issue → section 5 |
| Admin page 401/503 | Access policy, `ACCESS_*` secrets | JWT invalid, AUD/team domain mismatch, Access app deleted → section 6 |
| `429 rate_limited` for real customers | Worker logs | Abuse from an IP, or limits too tight for traffic → section 7 |
| Alerts about website showing paid with no Worker order | `checkout_orders` vs D1 | Possible forged webhook or service-role key leak → section 8 |
| Site/checkout 5xx spike right after deploy | `/healthz`, deploy history | Bad release → roll back (section 9) |
| D1 errors / timeouts | Cloudflare status, Worker errors | Platform issue → section 10 |

## 1. Watcher stopped or a network is stale

The cron runs every minute under a D1 lease (`watcher_lease`, 3-minute lease).
A run that dies frees the lease automatically after 3 minutes; a second
overlapping tick just skips.

1. **Open `/admin`** (through Access). Check `watcher.cursors` and
   `watcher.lease`:
   - `lease.expires_at` is in the past for a live tick? The holder crashed;
     the next tick takes over. No action.
   - `lease.expires_at` is far in the future? Something is very wrong (e.g.
     clock skew or manual edit). Reset with
     `UPDATE watcher_lease SET holder='', expires_at=0 WHERE id=1;` via
     `wrangler d1 execute … --remote` and watch the next tick.
2. **Check Cloudflare → Workers → stablecoin-checkout → Logs / Cron events**
   (or `wrangler tail --name stablecoin-checkout`). A missing schedule means
   the cron trigger was lost — compare `wrangler.toml` with the dashboard and
   redeploy.
3. **Read `last_error`** in `scan_cursors`:
   - `*_http_401/403` or provider "invalid key": the API key expired/rotated on
     the provider side → set the new key (rotation doc).
   - `*_http_429` or quota/credit errors: provider rate limit or plan quota →
     wait for the next tick if transient; if persistent, reduce polling pressure
     (e.g. temporarily raise the cron interval to every 2–5 minutes in
     `wrangler.toml`, redeploy) or upgrade the provider plan. The overlap and
     cursor logic handles slower polling; orders paid in between are matched by
     block time, not scan time.
   - `budget_exceeded`: the network backlog exceeded its 14-request per-run cap.
     It catches up over several ticks; if it never does, there is an abnormal
     transfer volume at the receiving address.
   - Other errors: read the message (URLs are not logged, only status/type).
4. **After the provider recovers**, the cursor resumes from the last successful
   point with overlap (EVM 10 blocks, TRON 5 minutes), so no transfer is
   skipped. No manual action needed unless the provider was down longer than
   the cursor's paging window — in that case the scan still pages forward from
   its old cursor as fast as the budget allows.
5. **Incoming payments during an outage** are safe: transfers sit on-chain;
   once scanning resumes, exact matches within each order's 30-minute window
   are still credited (block time decides lateness, not discovery time).

## 2. Provider outage or key failure (Alchemy / TronGrid)

- Check the provider status page and Cloudflare status page.
- The Worker already isolates failures per network: a failing provider only
  affects its networks, cursors do not advance for it, and `network_stale`
  fires after `ALERT_STALE_MINUTES`.
- Do **not** manually move cursors. Do **not** switch providers under pressure
  without the maintainer: matching rules depend on the verification steps.
- If the failure is a key/quota problem, fix the key or plan; no code change.

## 3. Review queue: deciding a payment

Every review transfer has a `review_reason`. The choice changes the transfer
or order; it never happens automatically.

| Reason | Meaning | What to do |
| --- | --- | --- |
| `wrong_amount` | A transfer in the same coin reached the address while exactly one open order on that coin/network was inside its window, but the amount differs (short, over, or more than 4 decimals). | Confirm on-chain. Short by a dust amount? Decide whether to accept (resolve order **paid**) or let the customer pay the difference out-of-band (there is no automated top-up) or mark **expired**. Overpayment: accept and note the extra; refunds are manual sends from your wallet. |
| `late_payment` | Exact amount matched an order's choice, but the transfer block time was after `expires_at` (or before creation − 60 s). | Check block time on-chain. Decide goodwill **paid** or **expired**. |
| `replaced_choice` | The customer changed network/token; someone paid the old choice's reserved amount within the 24 h retention. | The displayed choice is the new one. Accept as **paid** if you want to honour it, otherwise **expired**; refund manually if needed. |
| `second_payment` | Order already has a credit (`confirming`/`paid`), and another transfer arrived with the same amount. | Order stays credited once. Resolve the **transfer** after deciding (refund manually, or note it as a tip/credit). Resolving a transfer does not change the order. |
| `unmatched` | No open order matches (late beyond 24 h retention, unknown payer, dust, etc.). | Identify the payer from your own records if possible; refund manually if appropriate; resolve the transfer with a note. |

How to resolve (as an admin through Access at `/admin`, which calls the same
API):

- **Order → paid** (`POST /api/admin/orders/:id/resolve {outcome:"paid", note}`):
  allowed only from `review`. Marks the order paid, resolves its review
  transfers, enqueues the signed `order.paid` webhook using the latest transfer,
  writes the audit log. Do this only after verifying the transfer on-chain.
- **Order → expired** (`outcome:"expired"`): allowed only from `review`. Marks
  it expired and resolves its review transfers; no webhook.
- **Transfer → resolved** (`POST /api/admin/transfers/:id/resolve {note}`):
  only from `review`; removes it from the queue without touching any order.

Refunds are manual: send from the receiving wallet to the payer's address and
record the tx hash in the note. The system never moves funds.

## 4. Webhooks failing (site not released)

1. `/admin` → webhooks shows `pending`, `failed`, and the 20 most recent rows
   with `attempts` and `last_error` (e.g. `HTTP 401`, `HTTP 500`, `HTTP 404`,
   network error).
2. Check the site first: open `https://<site>/api/webhooks/checkout` health
   (a GET will be 405/404, which is fine) and the Vercel function logs.
3. Map `last_error`:
   - `HTTP 401` → signature/timestamp rejected: the two secrets differ
     (check `WEBHOOK_SIGNING_SECRET` on the Worker vs `CHECKOUT_WEBHOOK_SECRET`
     on Vercel, including whitespace) or the site clock is off. Fix the secret
     (rotation doc); queued events are retried and signed with a fresh
     timestamp on every attempt.
   - `HTTP 404 unknown_order` → the site has no order with that UUID (wrong
     database/env, or site DB restored). Reconcile as described in
     [backup-restore.md](backup-restore.md#reconciling-website-state-with-the-worker).
   - `HTTP 409 price_mismatch` → the plan price changed between order creation
     and payment. Check both repos' plan catalogs (`api/_lib/plans.js` vs
     `src/config.ts` vs Worker order price). Resolve manually only after
     verifying on-chain.
   - `HTTP 500`/503 → site storage/Supabase problem; fix that, retries resume.
   - `HTTP 404` on the path → `WEBSITE_WEBHOOK_URL` wrong or site not deployed.
4. Retry schedule is 1m, 5m, 15m, 1h, 3h, 6h, 12h. After 8 failed attempts the
   row becomes `failed` and `webhook_failing` alerts. To retry a permanently
   failed event after the fix is deployed:

   ```sql
   UPDATE webhook_outbox
   SET status = 'pending', attempts = 0, next_attempt_at = 0, last_error = NULL
   WHERE event_id = 'order.paid:<order id>';
   ```

   via `npx wrangler d1 execute stablecoin-checkout-prod --env production --remote --command "…"`.
   The next cron tick picks it up. The website ignores duplicate event IDs and
   the release RPC is idempotent, so a retry cannot double-grant time.
5. If the customer is blocked and the site cannot be fixed quickly: verify the
   transfer on-chain and run the release SQL (see
   [backup-restore.md](backup-restore.md#reconciling-website-state-with-the-worker))
   as a manual bridge; mark the event noted.

## 5. Alerts not arriving

- Alerts are best-effort: `ALERT_WEBHOOK_URL` must be set (secret), the POST
  must return any response (failures are not recorded and are retried on later
  ticks), and each key has a 30-minute cooldown after a **successful** send
  (review items have no cooldown but only one alert per transfer id ever).
- `SELECT * FROM alerts ORDER BY last_sent_at DESC LIMIT 20;` shows what was
  sent and when.
- Review items alert once via `review:transfer:<id>`; a review item resolved and
  re-created never re-alerts — check `/admin` for the queue regardless of alerts.

## 6. Admin access broken

- `401 unauthorized` with Access in front: check that the Worker's
  `ACCESS_TEAM_DOMAIN` and `ACCESS_POLICY_AUD` match the Access application
  protecting `/api/admin/*`. AUD is per application: if you created a second
  application just for the `/admin` page, the Worker must hold the AUD of the
  **API** application, not the page one. Also check that the Access session
  actually belongs to the API application (sign out/in to refresh it) and that
  the Worker version has the latest secret (a `wrangler secret put` deploys
  automatically).
- `503 admin_disabled`: the two secrets are missing/unset; set them.
- If the Access policy itself is broken, there is no built-in bypass token.
  Use D1 read-only queries for status and the documented SQL/Worker endpoints
  for actions. Do not disable Access.
- Access outage: Cloudflare status page; wait. The watcher and payments do not
  depend on Access.

## 7. Rate limits and abuse

- Limits are fixed in `src/index.ts` (orders create 300/min/IP, checkout view
  180/min/IP, choice 30/min/IP and 20/min/order). If legitimate traffic is
  hitting 429, change the constants, add tests, and deploy; or add a Cloudflare
  WAF rate-limit rule for abusive IPs.
- An attacker with the website API key can create orders (consuming amount
  locks and filling the admin list). Rotate the key and use admin resolve/ignore
  or SQL to expire junk orders:

  ```sql
  UPDATE orders SET status = 'expired', updated_at = <now_ms>
  WHERE website_order_id LIKE 'suspicious-prefix%' AND status IN ('created','awaiting_payment');
  ```

  Amount locks expire on their own 24 h after order expiry and are then cleaned
  up. Never delete orders/transfers that have payment history.

## 8. Suspected key compromise

| Secret | What an attacker can do | Immediate actions |
| --- | --- | --- |
| `WEBSITE_API_KEY` | Create orders via `POST /api/orders` (needs the Worker URL too; orders are created on the real address, so funds sent by tricking your own customers would still arrive at your address — the risk is junk orders and amount-lock exhaustion). | Rotate on both sides now. Audit recent orders you did not create; expire them; check alerts/review for odd activity. |
| `WEBHOOK_SIGNING_SECRET` | Forge `order.paid` webhooks to the site (grant free subscriptions) **if** they also know the webhook URL. | Rotate the Worker + Vercel secrets now so forged signatures fail. On the site: compare recent `checkout_orders` with `status='paid'` against Worker D1 (`orders` with status paid and a matching `website_order_id`); for any paid row with no Worker order/transfer, revoke the extra entitlement time and mark the order `failed` with a note (Supabase SQL), then check the event log. |
| `ALCHEMY_API_KEY` / `TRONGRID_API_KEY` | Spend your provider quota. | Rotate at the provider and on the Worker. |
| `SUPABASE_SERVICE_ROLE_KEY` | Full read/write on the Supabase database, bypassing RLS. | Rotate in Supabase, update Vercel, redeploy. Audit `checkout_entitlements`/`checkout_orders` for unauthorized changes; inspect Supabase logs. |
| Receiving address secret or Cloudflare account | Redirect future checkout pages to an attacker address, or alter the Worker. | Rotate Cloudflare credentials/2FA, check who changed what in the Cloudflare audit log, verify the address shown on new orders matches your wallet, review recent orders (D1 does not store the address shown at the time, so act fast), consider pausing orders (`CONFIRM_MAINNET_CONTRACTS=false`) until contained. Funds already sent to an attacker address cannot be recovered by the system. |

After any compromise, export D1 and take a Supabase backup so investigation
starts from a fixed snapshot.

## 9. Bad deploy / Worker errors

1. `curl https://<worker>/healthz`; check Cloudflare Workers logs.
2. Roll back: `npx wrangler deployments list --name stablecoin-checkout`, then
   `npx wrangler rollback <deployment-id> --name stablecoin-checkout` (or
   redeploy the last good commit). See [deployment.md](deployment.md#rolling-back-a-deployment).
3. Rollback does not revert secrets. If the incident involves secrets, follow
   section 8.
4. If payments were credited wrongly by the bad version: set
   `CONFIRM_MAINNET_CONTRACTS=false`, stop webhooks by removing
   `WEBSITE_WEBHOOK_URL`, roll back, then reconcile D1 and website state before
   re-enabling.

## 10. D1 or Cloudflare platform problems

- Check Cloudflare's status page. During a D1 outage the Worker fails closed:
  order creation returns errors without creating orders, the watcher cannot
  credit anything, and nothing is double-credited when service returns.
- After recovery, confirm cursors advance and the webhook outbox drains, and
  run the sanity queries in [backup-restore.md](backup-restore.md#backup-health-checks).
- If data is corrupted (e.g. a bad migration or manual SQL), use D1 Time
  Travel to the moment before the damage, take an export first, then reconcile
  as described in [backup-restore.md](backup-restore.md).

## 11. Customer disputes and refunds

- Payments are on-chain and final; there are no chargebacks. Refunds are manual
  transfers from the receiving wallet.
- Before any refund: find the order by website order ID in `/admin` or D1,
  confirm the tx on-chain, resolve any review item with a note (tx hash of the
  refund), and if the subscription should end, adjust the customer's
  entitlement in Supabase (`checkout_entitlements.active_until`) and record why
  in the admin note.
- Never refund to an address that did not send the funds without extra
  verification.

## 12. After the incident

- Write a short timeline: detection, impact (orders, amounts, customers),
  actions, root cause, follow-ups (tests, alerts, docs).
- Add regression tests for any matching/validation bug; the suite in `tests/`
  should encode the rule that was violated.
- Update this playbook if a step was missing or wrong.
