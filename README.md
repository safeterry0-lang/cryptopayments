# Stablecoin Checkout (Cloudflare Worker)

Self-hosted stablecoin checkout for subscription payments. A Cloudflare Worker
creates orders, serves the checkout page, watches six on-chain payment pairs,
confirms payments and sends a signed webhook to your website. No hosted payment
gateway, no private keys and no card data are involved: the Worker only ever
sees **public receiving addresses**.

Supported pairs (matched by contract address, never by symbol):

| Network | Tokens | Decimals |
| --- | --- | --- |
| Ethereum | USDT, USDC, PYUSD | 6 |
| BNB Smart Chain | USDT, USDC (Binance-pegged) | 18 |
| TRON | USDT (TRC-20) | 6 |

Testnets (Sepolia, BSC Testnet, TRON Nile) use token contracts supplied through
environment variables; nothing testnet-specific is hardcoded.

## How it works

```
website server ──POST /api/orders (API key)──▶ Worker ──▶ D1
     ▲                                          │
     │  unguessable checkout URL                │ serves /checkout/<token>
     │                                          ▼
customer browser ──────────────────────▶ checkout page (static, strict CSP)
                                                │ picks network + token
                                                ▼
                                     unique amount like 19.9937, address, QR

cron every minute ──▶ watcher (D1 lease, request budget)
     │  1. discover incoming transfers since cursor (Alchemy / TronGrid)
     │  2. verify each candidate (receipt / solidified tx info)
     │  3. match exact amount against open orders, block time within 30 min
     │  4. keep scanning; credits each transfer to at most one order
     ▼
webhook outbox ──signed order.paid──▶ website ──▶ order released, subscription active
```

- **Order rules**: a website order ID maps to one Worker order (idempotent).
  Each order gets a random unused 0.0001–0.0099 offset on top of the price
  (`amount_locks` primary key prevents collisions). The customer chooses one
  network/token at a time; changing the choice keeps the old lock for 24 hours.
  Payment is judged by the **transfer's block timestamp**, within 30 minutes of
  order creation, and only an exact amount credits the order. Anything else
  (short, over, late, replaced choice, second payment, unmatched) goes to
  **review**, never to paid.
- **Statuses** (`created → awaiting_payment → confirming → paid`, plus `expired`
  and `review`) live in `src/status.ts`; every change is a compare-and-set
  `UPDATE` so concurrent runs cannot both win.
- **Money** is stored as integers in units of 0.0001 (4 decimals). No floating
  point is used for prices, amounts or token conversions.
- **Checkout page**: mobile-first static HTML/CSS/JS. QR is generated locally by
  a bundled copy of `qrcode-generator` (`public/vendor/qr.js`); the QR encodes
  only the receiving address. Strict CSP (`default-src 'none'`, no framing, no
  external scripts).
- **Webhooks**: transactional outbox, retries at 1m, 5m, 15m, 1h, 3h, 6h, 12h
  (max 8 attempts). Signature is hex HMAC-SHA256 of `timestamp + "." + rawBody`
  with headers `X-Webhook-Timestamp`, `X-Webhook-Signature`,
  `X-Webhook-Event-Id` (stable `order.paid:<order id>`), `X-Webhook-Event-Type`.
- **Admin**: `/admin` page and `/api/admin/*` API protected by Cloudflare Access;
  the Worker verifies the Access JWT itself (JWKS from the team domain). Review
  queue, notes, resolve as paid/expired, watcher lease and cursor health,
  webhook status and audit log. Every write is recorded in `audit_log`.
- **Alerts**: optional webhook for a network with no successful scan for 10
  minutes, failing webhook deliveries, and new review items (30-minute cooldown
  per alert key).

## Repository layout

```
src/
  index.ts       Hono app: routes, security headers, rate limits, scheduled handler
  config.ts      Pairs, contracts, env bindings, constants
  address.ts     EVM/TRON address validation and conversion
  money.ts       Integer price/amount parsing and formatting (units of 0.0001)
  status.ts      Order state machine and atomic transitions
  orders.ts      Order creation, idempotency, amount locks, choice, expiry
  transfers.ts   Transfer ingestion, matching rules, review routing, webhook enqueue
  providers.ts   Alchemy (EVM) and TronGrid (TRON) clients
  watcher.ts     Lease-protected cron: scanning, cursors, webhooks, alerts
  budget.ts      Per-run and per-network request budgets
  webhook.ts     Outbox signing and delivery with backoff
  alerts.ts      Alert evaluation and cooldown
  admin.ts       Cloudflare Access JWT verification, overview, audit
  ratelimit.ts   D1-backed fixed-window rate limits
  crypto.ts      HMAC/hash helpers, constant-time compare
migrations/0001_init.sql   D1 schema
public/                    checkout page, admin page, headers, bundled QR library
scripts/                   probe-bsc.ts (BNB data check), build-qr.mjs
tests/                     Vitest suite (61 tests) with a sql.js D1 shim + fakes
docs/                      setup, deployment, rotation, backup/restore, incidents
```

## Commands

```bash
npm run typecheck          # tsc --noEmit
npm run lint               # eslint .
npm run test:node          # VITEST_POOL=node vitest run  (works on Termux)
npm test                   # vitest run (needs workerd; use on macOS/Linux/CI)
npm run probe:bsc          # Alchemy BSC data check (needs ALCHEMY_API_KEY)
npm run build:qr           # rebuild public/vendor/qr.js from qrcode-generator
```

Wrangler/workerd has no Android build, so on this Termux machine the Worker was
tested only through `npm run test:node` (Node 24 + sql.js in place of D1) — see
[Status and known gaps](#status-and-known-gaps).

## Documentation

- [docs/setup.md](docs/setup.md) — local setup, Cloudflare resources, D1, secrets, Access, alerts, website config
- [docs/deployment.md](docs/deployment.md) — testnet run, production checklist, deploy/rollback, usage, provider notes
- [docs/secret-rotation.md](docs/secret-rotation.md) — rotating every secret with as little downtime as possible
- [docs/backup-restore.md](docs/backup-restore.md) — D1 and website database backup/restore
- [docs/incident-playbook.md](docs/incident-playbook.md) — what to do when something breaks

Website integration (Vercel Functions + Supabase) lives in the website repo on
the `feat/stablecoin-checkout` branch, documented in that repo's
`docs/checkout.md`. It was not merged or deployed.

## API summary

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/healthz` | none | Liveness `{ ok: true }`. |
| `POST` | `/api/orders` | `WEBSITE_API_KEY` (Bearer or `X-Api-Key`) | Create/idempotent-get an order: `{ order_id, price }` → `{ order_id, status, price, price_units, checkout_url, expires_at }` (201 new, 200 existing). |
| `GET` | `/api/checkout/:token` | none (unguessable token) | Checkout view JSON. Rate limited. |
| `POST` | `/api/checkout/:token/choice` | none | Lock an amount on a network/token: `{ network, token }`. Changes keep the old lock for 24h. |
| `GET` | `/checkout/:token` | none | Static checkout page. |
| `GET` | `/admin` | Cloudflare Access | Static admin page. |
| `GET` | `/api/admin/overview` | Access JWT | Orders, review transfers, cursors/lease, webhooks, audit. |
| `POST` | `/api/admin/orders/:id/notes` | Access JWT | Add an audit note. |
| `POST` | `/api/admin/orders/:id/resolve` | Access JWT | `{ outcome: "paid" \| "expired", note? }` for an order in review. Marking paid enqueues the webhook. |
| `POST` | `/api/admin/transfers/:id/resolve` | Access JWT | Resolve a transfer held in review. |

## Status and known gaps

Verified on this machine (Termux, Node 24.17):

- `npm run typecheck` and `npm run lint` pass.
- 61 tests pass with `VITEST_POOL=node npx vitest run`: orders/rules/amount
  locking, status transitions, watcher matching rules (exact/short/over/late/
  duplicate/same hash twice/wrong contract/failed tx/reorg before finality/two
  orders same price/amount exhaustion/provider outage + recovery/pagination/
  18-decimal conversion/overlapping cron runs), webhook signature + retries +
  alerts, admin, and rate limits.
- Website side: 27 node tests, lint, typecheck and build pass in the website
  repo (on the feature branch).
- All six mainnet contract addresses pass format validation.

**Not yet verified — needs your credentials or approval:**

1. **Alchemy on BSC (brief step 3)**: whether `alchemy_getAssetTransfers`
   returns incoming BEP-20 transfers on the free plan. Run
   `ALCHEMY_API_KEY=... npm run probe:bsc`; the watcher assumes it works.
2. **A real testnet payment on each network** (Sepolia, BSC Testnet, TRON Nile)
   against a deployed Worker, including one real webhook to the website.
3. **Deployed runtime**: `workerd` cannot run on Android, so `npm test` under
   the Workers pool and `wrangler dev` were not run here. Run both on a
   laptop/CI before deploying.
4. **D1 behaviour under concurrency**: atomicity is enforced by SQL
   (`UPDATE … WHERE`), unique indexes and a lease row; tests use a sql.js shim
   and exercise overlapping runs, but not real D1 contention.
5. **Mainnet token contracts on-chain**: BSC USDT/USDC are Binance-pegged, not
   issuer-listed. Production order creation stays disabled (empty pair list)
   until `CONFIRM_MAINNET_CONTRACTS=true` is set *after* checking each contract
   against the issuer and reading `decimals()`.
6. **Browser rendering of the checkout page** was not opened in a real mobile
   browser here; it is plain static HTML with an inline-tested CSP-compatible
   script and a prebuilt QR bundle.
7. **Cloudflare Access / JWKS flow** is unit-tested with generated keys and a
   fake JWKS endpoint, not against a live Access application.
8. **Alerts delivery** is tested against a fake webhook, not Slack/Discord/
   PagerDuty specifically (payload is generic JSON).

Nothing was deployed to Cloudflare, and the website feature branch was not
merged.
# cryptopayments
