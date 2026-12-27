# Deployment, testnet run and production checklist

Nothing in this repository has been deployed. Run the steps in
[setup.md](setup.md) first; this file covers the order of operations, how to
prove the system on testnets, what must be true before mainnet, and how to roll
back.

Wrangler commands must run on macOS, Linux, Windows/WSL or CI (no Android
`workerd` build).

## Deploy the test environment

```bash
npm run typecheck
npm run lint
npm test                         # full suite under workerd, run off-Termux
npm run deploy:test
```

`deploy:test` runs `wrangler deploy --env test` → worker
`stablecoin-checkout-test` with its own D1, its own `test` vars/cron and
testnet-only secrets. Checkout coin labels include `(TEST)` on testnets.

Smoke checks:

```bash
curl -s https://stablecoin-checkout-test.<subdomain>.workers.dev/healthz
# {"ok":true,"service":"stablecoin-checkout"}

curl -s -X POST https://stablecoin-checkout-test.<subdomain>.workers.dev/api/orders \
  -H "Authorization: Bearer $TEST_WEBSITE_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"order_id":"smoke-testnet-001","price":"19.99"}'
# 201 {"order_id":"smoke-testnet-001","status":"created","price":"19.9900", ...,
#      "checkout_url":"https://.../checkout/<token>","expires_at":...}

curl -s https://stablecoin-checkout-test.<subdomain>.workers.dev/api/checkout/<token>
```

Repeating the same `POST /api/orders` returns `200` with the same order. Open
`checkout_url` on a phone; the page should show the price, six (or fewer, if you
only configured some test contracts) network/token buttons, and after choosing
one, a 4-decimal amount, the receiving address, a locally generated QR and a
countdown.

## Testnet run (all three networks)

Goal: prove the full path with real testnet transactions before touching
mainnet. Do each network once as a happy path and once with a wrong amount.

For each network in turn (Sepolia, BSC Testnet, TRON Nile):

1. Create an order (`POST /api/orders` with a fresh `order_id`, price
   `19.99`).
2. On the checkout page pick the network/token whose faucet tokens you hold.
   Note the exact amount (e.g. `19.9937`) and the address.
3. Send **exactly** that amount from a wallet/faucet. Do not subtract fees.
4. Watch the page and the admin overview:
   - EVM: status goes `awaiting_payment → confirming` when the transfer is
     discovered in a block, then `paid` once the block is finalized
     (`finalized` tag via Alchemy; BSC falls back to `latest - 15` if the tag
     is unsupported). Then the webhook is delivered and the website order flips
     to paid with subscription time granted.
   - TRON: TronGrid returns only confirmed TRC-20 transfers and the Worker
     verifies them against solidified transaction info, so the order goes
     `awaiting_payment → paid` directly.
5. Negative check on one network: create a second order, choose a pair, send
   an amount 1 unit smaller (e.g. `19.9936` instead of `19.9937`). The order
   should move to `review` with reason `wrong_amount`, the transfer appears in
   the admin review list, and the alert webhook (if configured) fires once.
   Resolve it from `/admin` (or leave it) — nothing is credited automatically.

Also worth exercising once on testnet:

- **Choice change**: choose pair A, then pair B on the same order, then pay the
  amount shown for A (which is no longer displayed). It must land in `review`
  (`replaced_choice` on the order, old amount still reserved for 24h).
- **Late payment**: pay the exact amount after the 30-minute window expires →
  `review` (`late_payment`).
- **Expiry**: leave an order unpaid for 30+ minutes; it becomes `expired`; its
  page stops accepting choices (the amount lock stays until 24h after expiry).
- **Webhook failure**: temporarily unset/point `WEBSITE_WEBHOOK_URL` at a
  failing URL on the test worker and confirm the outbox retries with backoff
  and the admin view shows it pending/failed.

Write down what you observed (tx hashes, timings, any provider quirks) before
promoting anything to production.

## Production checklist

Only after the testnet run is clean **and the owner has explicitly approved a
production deploy**:

- [ ] **BSC data check passed** with the production Alchemy key:
      `ALCHEMY_API_KEY=... npm run probe:bsc` exits 0.
- [ ] **Alchemy plan capacity** confirmed for two EVM networks polled every
      minute plus verification calls (see [Usage](#usage-and-limits)).
- [ ] **All six mainnet contracts verified against issuer sources**, and
      `decimals()` read on-chain for each:

      | Network | Token | Contract | Expected decimals |
      | --- | --- | --- | --- |
      | Ethereum | USDT | `0xdAC17F958D2ee523a2206206994597C13D831ec7` | 6 |
      | Ethereum | USDC | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` | 6 |
      | Ethereum | PYUSD | `0x6c3ea9036406852006290770BEdFcAbA0e23A0e8` | 6 |
      | BSC | USDT (Binance-pegged) | `0x55d398326f99059fF775485246999027B3197955` | 18 |
      | BSC | USDC (Binance-pegged) | `0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d` | 18 |
      | TRON | USDT | `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t` | 6 |

      The two BSC tokens are **Binance-pegged** assets: they are not on
      Tether's or Circle's official multi-chain lists. Confirm on Binance's
      official listing that these are the contracts Binance issues/uses, and
      understand that paying fees in BNB and receiving a Binance-pegged USD
      differs from native USDT/USDC. If you are not comfortable with that,
      remove BSC pairs from `MAINNET_PAIRS` in `src/config.ts` before launch.
- [ ] **Production D1** created and migrated (`npm run db:migrate:prod:remote`),
      and an initial export taken (see [backup-restore.md](backup-restore.md)).
- [ ] **Production secrets set** for `--env production` (see the table in
      [setup.md](setup.md#4-secrets)): Alchemy, TronGrid, receiving addresses,
      website API key, webhook secret + URL, Access team domain/AUD, alert
      webhook. `CONFIRM_MAINNET_CONTRACTS` is still **unset**.
- [ ] **Receiving addresses double-checked character by character** (EVM
      checksum validated by the Worker; TRON Base58Check validated). Ideally do
      one small real transfer to each address outside the system first.
- [ ] **Cloudflare Access** applications created for the production
      `/admin*` and `/api/admin/*` with a strict allow policy; verify that
      `curl https://<prod-worker>/api/admin/overview` without a JWT returns
      `401` and the browser through Access can load `/admin`.
- [ ] **Website integration approved and deployed** with production env vars
      (`CHECKOUT_API_URL` = production Worker origin, matching API key and
      webhook secret, Supabase service role key), and `supabase/migrations/0001_checkout.sql`
      applied to the production Supabase project. `WEBSITE_WEBHOOK_URL` on the
      Worker is `https://<site-domain>/api/webhooks/checkout`.
- [ ] **Rollout order** (no user can pay against an unverified setup):
      1. Deploy the Worker with `CONFIRM_MAINNET_CONTRACTS` unset. Order
         creation returns 503 (`No payment coins are configured`), so the site
         cannot start a payment yet; `/admin`, `/healthz` and the cron watcher
         are live.
      2. Confirm the site's plan buttons show the friendly "temporarily
         unavailable" message, which proves the two sides can reach each other
         and share the API key.
      3. Set the gate: `npx wrangler secret put CONFIRM_MAINNET_CONTRACTS --env production`
         with value `true`. Updating a secret rolls out a new Worker version
         immediately.
      4. Create one real order on the website and pay it end-to-end with a
         small amount; confirm the page reaches `paid`, the webhook arrives,
         and the website shows the active subscription.
- [ ] **Alerts arrive** on your alert channel (e.g. temporarily set
      `ALERT_STALE_MINUTES=1` or trigger a review item), and you know who
      watches them.
- [ ] **Backups scheduled** (D1 export + Supabase backup) and restore tested
      at least once on the test project.

To pause sales without an emergency: set `CONFIRM_MAINNET_CONTRACTS` to
anything other than `true` (e.g. `false`) with `wrangler secret put`; new orders
stop immediately. Existing orders still in `awaiting_payment` can still be
paid and credited — the watcher keeps scanning and the page still renders.
To stop webhook deliveries, unset `WEBSITE_WEBHOOK_URL`; events stay queued in
the outbox and are delivered when you restore it.

## Rolling back a deployment

```bash
npx wrangler deployments list --name stablecoin-checkout
npx wrangler rollback <deployment-id> --name stablecoin-checkout
# or simply redeploy the previous commit:
npm run deploy:production
```

Rollbacks revert Worker code only. Secrets, vars, D1 schema and queued payments
are unchanged. The schema is additive (`0001_init.sql`), and no code in this
release removes columns, so rolling back one version is safe for existing
orders. If a rollback is needed because payments are being credited
incorrectly, also pause order creation (gate above) and stop webhook deliveries
until the data is reconciled — see [incident-playbook.md](incident-playbook.md).

`public/` assets are uploaded with each deploy; the CSP headers come from both
the Worker middleware and `public/_headers`.

## Usage and limits

All numbers below are estimates from the code, not production measurements.

**Worker request budget.** Every cron run (once per minute) creates a shared
budget of `MAX_REQUESTS_PER_RUN` (default 48) external requests, below the
Cloudflare Free plan's 50-subrequest invocation limit. Each network gets at
most `PER_NETWORK_REQUEST_CAP = 14` of those, leaving 6 for webhook deliveries
and alerts. A network that hits its cap simply ends the run `incomplete`; its
cursor only advances to the last fully paged position, so the next minute
resumes without gaps.

**External calls per idle minute** (no new payments):

| Source | Calls |
| --- | --- |
| Ethereum: `eth_blockNumber`, `alchemy_getAssetTransfers` page, `finalized` block | 3 |
| BSC: same | 3 |
| TRON: TronGrid `transactions/trc20` page | 1 |
| **Idle total** | **7** |

≈ 10,000 provider calls/day (≈ 300k/month) when idle. Each newly seen candidate
transfer adds 2 EVM calls (receipt + block) or 1 TRON call (solidified tx
info); confirming transfers are re-verified once per tick. `alchemy_getAssetTransfers`
is the expensive call in Alchemy compute units and its price varies by plan —
check your plan's current CU table and billing alerts before launch.

**D1.** Roughly 8–12 writes per minute when idle (lease acquire/release, cursor
updates, alert bookkeeping) ≈ 12–18k row writes/day, plus rate-limit counters
per checkout page request and whatever the order/transfer volume adds. Reads
are a handful per run plus admin page loads. This is comfortably inside D1's
free daily limits for a small subscription business, but verify against current
Cloudflare limits.

**Workers invocations.** 1,440 cron invocations/day plus API calls and asset
requests. Static pages are served through the same Worker (assets binding) and
pass through the header middleware.

**Rate limits (D1-backed, per Worker).** `POST /api/orders` 300/min per IP;
`GET /api/checkout/:token` 180/min per IP; `POST /api/checkout/:token/choice`
30/min per IP and 20/min per order token.

## Provider behaviour notes (where implementation had to be specific)

- **EVM discovery** uses Alchemy `alchemy_getAssetTransfers` with
  `toAddress`, `contractAddresses`, category `erc20`, ascending order,
  `withContext` pagination; the raw integer amount comes from
  `rawContract.value` (hex). Every candidate is then verified with
  `eth_getTransactionReceipt` (status `0x1`, log address, topics, index,
  block number) and `eth_getBlockByNumber` for block time. Amounts with a
  remainder below 0.0001 (or above 4 decimals) never credit an order — they go
  to review as `wrong_amount`/`unmatched`.
- **EVM finality**: Ethereum uses the `finalized` block tag. BSC uses
  `finalized` when available and falls back to `latest - 15`
  (`BSC_FINALITY_FALLBACK_BLOCKS`, about 45 s). Confirm on the testnet run
  which path BSC takes with your Alchemy plan.
- **TRON discovery** uses TronGrid `/v1/accounts/{address}/transactions/trc20`
  with `only_to=true`, `only_confirmed=true`, `contract_address`,
  `min_timestamp`, ascending order and `fingerprint` pagination. Each transfer
  is verified with `POST /walletsolidity/gettransactioninfobyid` (receipt
  result, log address, topics, contract/value); solidified TRON transactions
  are final, so they are credited as `paid` directly.
- **Testnet contracts** come only from env vars (`TEST_*_CONTRACT`) with test
  labels; production contracts are hardcoded in `src/config.ts` and gated by
  `CONFIRM_MAINNET_CONTRACTS=true`.
- **Alchemy on BSC free plan** still has to be proven with the probe command;
  the watcher assumes it works.
