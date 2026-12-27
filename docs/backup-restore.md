# Backup and restore

> Wrangler flags occasionally change between versions; the commands below follow
> Wrangler 4 (`wrangler@4.177.0`, the pinned version). Run
> `npx wrangler <command> --help` on the machine performing the restore. None of
> these commands were executed on Termux (no Android `workerd` build).

## What data exists, and where

| Data | Location | If lost |
| --- | --- | --- |
| Orders, amount locks, transfers, cursors, webhook outbox, audit log, alerts, lease, rate limits | Cloudflare D1 (`stablecoin-checkout-prod`) | System of record for payments and webhook retries. Recover from D1 Time Travel or export, then reconcile with on-chain transfers. |
| Worker code, `wrangler.toml`, schema migrations | Git (this repo) | Rebuildable. |
| Worker secrets, Vercel env vars | Cloudflare / Vercel + your password manager | Not recoverable from Cloudflare in plaintext (secrets are write-only). **Keep a copy in your password manager.** If lost, rotate them (see [secret-rotation.md](secret-rotation.md)). |
| Website orders, webhook events, entitlements | Supabase Postgres (`checkout_orders`, `checkout_webhook_events`, `checkout_entitlements`) | Recover from Supabase backups / `pg_dump`; last resort: rebuild from Worker D1 + on-chain data. |
| Website users/auth | Supabase Auth | Managed by Supabase; follow Supabase's own backup guidance. |
| Customer funds | The receiving addresses on-chain | Independent of this system. The Worker holds no keys and cannot move funds. |

Commands marked **prod** use `--env production`; swap in `--env test` and
`stablecoin-checkout-test` for the test environment.

## Cloudflare D1

### Built-in Time Travel

D1 keeps a rolling history of changes that you can inspect and restore to
(Wrangler `d1 time-travel`). Retention depends on your Cloudflare plan — check
the window shown in the dashboard.

```bash
# Current bookmark and history (prod)
npx wrangler d1 time-travel info stablecoin-checkout-prod --env production

# Restore to a point in time (timestamp or bookmark from the info output)
npx wrangler d1 time-travel restore stablecoin-checkout-prod --env production \
  --timestamp=2026-12-27T12:00:00Z
# or: --bookmark=<bookmark>
```

Restoring rewinds the **whole database** to that moment: anything written after
it (orders, outbox rows, delivered flags) disappears from D1. Before restoring:

1. Take a fresh export (below) so you can recover post-restore changes.
2. Note the timestamp just before the bad change. If the cause was a bad
   deploy, also roll back the Worker and pause order creation so nothing is
   written while you restore.
3. Restore, then reconcile: compare `orders`/`transfers`/`webhook_outbox`
   against your export and the chain, and re-credit anything legitimate that
   was written after the restore point. Admin "mark paid" or the website's
   `release_checkout_order` RPC can be used for individual orders.

Time Travel restores are themselves new bookmarks, so you can move forward
again to the export's content if needed.

### Scheduled logical exports

Time Travel protects against mistakes inside the retention window; keep your
own exports as well (for long-term retention, plan changes, or a corrupted
migration).

```bash
# prod: full schema + data
npx wrangler d1 export stablecoin-checkout-prod --env production --remote \
  --output="d1-prod-$(date -u +%Y%m%dT%H%M%SZ).sql"

# prod: data only
npx wrangler d1 export stablecoin-checkout-prod --env production --remote \
  --no-schema --output="d1-prod-data-$(date -u +%Y%m%dT%H%M%SZ).sql"
```

- `--remote` exports the deployed database; without it Wrangler exports local
  dev state. Confirm the flag with `wrangler d1 export --help` if unsure.
- Schedule this daily (cron on a laptop/CI, GitHub Actions scheduled workflow,
  etc.) and keep e.g. 30 daily copies in encrypted storage. Exports contain
  customer order IDs, tx hashes, admin email addresses in `audit_log`, so treat
  them as confidential.
- Check the export is non-empty and ends with a sanity `SELECT`:
  `grep -c "INSERT INTO" backup.sql`.

### Restoring from an export

For a full loss, restore into a **new** database and repoint the Worker rather
than overwriting a live one:

```bash
npx wrangler d1 create stablecoin-checkout-prod-restore
# put the new database_id into [env.production.d1_databases] in wrangler.toml
# (keep the database_name; Wrangler resolves the binding through the config ID)
npx wrangler d1 execute stablecoin-checkout-prod --env production --remote \
  --file=d1-prod-YYYYMMDDTHHMMSSZ.sql
npm run deploy:production
```

(The export includes the schema and data from the source database. If you
exported with `--no-schema`, create the schema first by applying
`migrations/0001_init.sql` to the new database, then import the data. Never
point `wrangler.toml` at the half-restored database until the import succeeds;
if it fails, fix the target and re-import.)

Restoring into an existing database with tables already present is not
recommended: the export's `CREATE`/`INSERT` statements will collide with
existing rows. Use Time Travel for in-place recovery instead.

### Backup health checks

Run these after any restore and periodically against prod:

```bash
npx wrangler d1 execute stablecoin-checkout-prod --env production --remote \
  --command "SELECT status, COUNT(*) AS n FROM orders GROUP BY status"

npx wrangler d1 execute stablecoin-checkout-prod --env production --remote \
  --command "SELECT status, COUNT(*) AS n FROM webhook_outbox GROUP BY status"

npx wrangler d1 execute stablecoin-checkout-prod --env production --remote \
  --command "SELECT network, cursor, last_success_at, last_error FROM scan_cursors"
```

Also run a restore drill at least quarterly against a scratch D1 database and a
scratch Worker so you know the restore actually works and how long it takes.

## Website database (Supabase Postgres)

Use whichever of these your Supabase plan provides, and verify the retention:

1. **Supabase automated backups** (Dashboard → Database → Backups). Restoring
   from a backup rewinds the whole Postgres database, which also affects
   non-checkout tables and auth-linked data created after the backup point —
   read Supabase's restore notes before using it on production.
2. **Logical dump of the checkout tables** (works even when no automated
   backup is available; needs `pg_dump`, e.g. on a laptop or CI):

   ```bash
   pg_dump "$SUPABASE_DB_URL" \
     -t public.checkout_orders \
     -t public.checkout_webhook_events \
     -t public.checkout_entitlements \
     -Fc --no-owner -f "website-checkout-$(date -u +%Y%m%d).dump"
   ```

   Restore into a fresh Supabase project (or scratch database) with
   `pg_restore --no-owner -d "$TARGET_DB_URL" website-checkout-YYYYMMDD.dump`;
   to repopulate only missing rows on an existing project, restore to a scratch
   database and `INSERT … ON CONFLICT DO NOTHING` from there.

3. The schema itself is reproducible from the repo:
   `supabase/migrations/0001_checkout.sql` (tables, RLS enablement, and the
   `release_checkout_order` function).

### Reconciling website state with the Worker

The Worker does not re-send webhooks that were already marked `delivered`. If
the website database was restored to a point before some webhooks arrived,
those orders will look `pending` (or be missing) in `checkout_orders` while
D1 shows them paid. To reconcile:

1. List paid Worker orders and their transfers:

   ```bash
   npx wrangler d1 execute stablecoin-checkout-prod --env production --remote \
     --command "SELECT o.id, o.website_order_id, o.price_units, o.amount_units, o.network, o.token, o.paid_at, t.tx_hash
                FROM orders o LEFT JOIN transfers t ON t.order_id = o.id AND t.status = 'paid'
                WHERE o.status = 'paid' ORDER BY o.id DESC LIMIT 50"
   ```

2. For each `website_order_id` whose website row is not `paid`, call the same
   atomic release function the webhook uses (service role key, server-side
   only; `price_units` must match what `checkout_orders` stores, and the order
   must still be `pending`):

   ```sql
   select public.release_checkout_order(
     '<website_order_id>'::uuid,
     199900,            -- price_units stored on the website order
     199942,            -- amount_units from D1
     '19.9942',         -- amount from D1
     'ethereum', 'USDT',
     '0x…tx hash',
     '2026-12-27T12:34:56Z'::timestamptz
   );
   ```

   `release_checkout_order` is idempotent: a `paid` order returns
   `{ok:true, released:false}` and grants nothing again.

3. If a website order is missing entirely (created on the Worker but the local
   insert was lost in the rewind), re-insert it as `pending` with the same UUID
   from D1's `website_order_id`, `plan` (from the price: 199900 = monthly,
   499900 = quarterly) and `price_units`, then call the function above.

The reverse gap (website shows paid, Worker has no record) cannot happen from
a webhook-only flow — the Worker only sends the event after its own order is
paid.

## Secrets and configuration backup

In your password manager (or an encrypted vault), keep a record of:

- every Worker secret name and value per environment;
- every Vercel env var for the site (including `SUPABASE_SERVICE_ROLE_KEY`);
- which Cloudflare account/worker/D1 IDs belong to test vs production
  (`wrangler.toml` also holds the non-secret IDs);
- Cloudflare and Supabase 2FA recovery codes.

Never store these in this repository or in D1/Supabase tables.

## What cannot be restored

- Crypto funds sent to a wrong address or wrong network (the system can only
  report and hold such transfers in review).
- Webhook deliveries already purged from the Worker outbox after 8 failed
  attempts (the events stay in `webhook_outbox` with status `failed`; recover
  by reconciling as above).
- Anything outside D1 Time Travel's window that was never exported.
