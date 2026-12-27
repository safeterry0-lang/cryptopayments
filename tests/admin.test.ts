import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';
import { clearJwksCache } from '../src/admin';
import { PAYMENT_WINDOW_MS } from '../src/config';
import { createOrder, selectPair, type OrderRow } from '../src/orders';
import { transitionOrder } from '../src/status';
import type { TransferRow } from '../src/transfers';
import type { WebhookOutboxRow } from '../src/webhook';
import {
  TEST_ACCESS_AUD,
  TEST_ACCESS_TEAM_DOMAIN,
  TEST_EVM_RECEIVING,
  callApp,
  createTestEnv,
  installFetchMock,
  type FakeNet,
} from './helpers';
import { app } from '../src/index';

const BASE = 1_800_000_000_000;

let net: FakeNet;
let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;
let jwk: JWK;

beforeEach(async () => {
  net = installFetchMock();
  clearJwksCache();
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey as unknown as CryptoKey;
  const other = await generateKeyPair('RS256');
  otherPrivateKey = other.privateKey as unknown as CryptoKey;
  const exported = await exportJWK(pair.publicKey);
  jwk = { ...exported, kid: 'test-key', alg: 'RS256', use: 'sig' } as JWK;
  net.jwksHandler = (url) => {
    if (url === `${TEST_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'content-type': 'application/json' } });
    }
    return null;
  };
});

afterEach(() => {
  clearJwksCache();
  vi.unstubAllGlobals();
});

async function makeToken(
  options: { email?: string; aud?: string; issuer?: string; key?: CryptoKey; expiresIn?: string | number } = {},
): Promise<string> {
  return new SignJWT({ email: options.email ?? 'admin@example.test' })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(options.issuer ?? TEST_ACCESS_TEAM_DOMAIN)
    .setAudience(options.aud ?? TEST_ACCESS_AUD)
    .setSubject('user-123')
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? '5m')
    .sign(options.key ?? privateKey);
}

function adminEnvOptions() {
  return {
    ACCESS_TEAM_DOMAIN: TEST_ACCESS_TEAM_DOMAIN,
    ACCESS_POLICY_AUD: TEST_ACCESS_AUD,
  };
}

async function makeOrder(env: Awaited<ReturnType<typeof createTestEnv>>['env'], orderId: string): Promise<OrderRow> {
  const created = await createOrder(env.DB, {
    websiteOrderId: orderId,
    priceUnits: 100_000,
    now: BASE,
    windowMs: PAYMENT_WINDOW_MS,
  });
  const chosen = await selectPair(env.DB, env, created.order.checkout_token, 'ethereum', 'USDT', BASE);
  return chosen.order;
}

async function insertReviewTransfer(
  env: Awaited<ReturnType<typeof createTestEnv>>['env'],
  orderId: number | null,
  reason: string,
  txHash: string,
): Promise<number> {
  const res = await env.DB.prepare(
    `INSERT INTO transfers (network, tx_hash, log_index, block_number, block_time, token_contract, token, from_address,
       to_address, raw_value, amount_units, has_remainder, status, order_id, review_reason, seen_at, updated_at)
     VALUES ('ethereum', ?, 0, 960, ?, '0xcontract', 'USDT', '0xfrom', ?, '5000000', 50000, 0, 'review', ?, ?, ?, ?)`,
  )
    .bind(txHash, BASE, TEST_EVM_RECEIVING, orderId, reason, BASE, BASE)
    .run();
  return Number(res.meta.last_row_id);
}

describe('admin authentication (Cloudflare Access JWT verified by the Worker)', () => {
  it('disables admin endpoints when Access settings are not configured', async () => {
    const { env } = await createTestEnv();
    const res = await callApp(app, env, '/api/admin/overview');
    expect(res.status).toBe(503);
    expect((res.data as { error: { code: string } }).error.code).toBe('admin_disabled');
  });

  it('rejects missing, malformed, wrongly signed and wrongly addressed tokens', async () => {
    const { env } = await createTestEnv(adminEnvOptions());
    const missing = await callApp(app, env, '/api/admin/overview');
    expect(missing.status).toBe(401);

    const badToken = await callApp(app, env, '/api/admin/overview', { headers: { 'cf-access-jwt-assertion': 'not-a-jwt' } });
    expect(badToken.status).toBe(401);

    const wrongKey = await makeToken({ key: otherPrivateKey });
    const badSig = await callApp(app, env, '/api/admin/overview', { headers: { 'cf-access-jwt-assertion': wrongKey } });
    expect(badSig.status).toBe(401);

    const wrongAud = await makeToken({ aud: 'someone-else' });
    const badAud = await callApp(app, env, '/api/admin/overview', { headers: { 'cf-access-jwt-assertion': wrongAud } });
    expect(badAud.status).toBe(401);

    const wrongIssuer = await makeToken({ issuer: 'https://other-team.cloudflareaccess.com' });
    const badIssuer = await callApp(app, env, '/api/admin/overview', { headers: { 'cf-access-jwt-assertion': wrongIssuer } });
    expect(badIssuer.status).toBe(401);

    const expired = await makeToken({ expiresIn: Math.floor(Date.now() / 1000) - 60 });
    const expiredRes = await callApp(app, env, '/api/admin/overview', { headers: { 'cf-access-jwt-assertion': expired } });
    expect(expiredRes.status).toBe(401);
  });

  it('accepts a valid Access JWT header or CF_Authorization cookie', async () => {
    const { env } = await createTestEnv(adminEnvOptions());
    await makeOrder(env, 'admin-order-1');
    const token = await makeToken({ email: 'owner@example.test' });
    const viaHeader = await callApp(app, env, '/api/admin/overview', { headers: { 'cf-access-jwt-assertion': token } });
    expect(viaHeader.status).toBe(200);
    const data = viaHeader.data as {
      orders: OrderRow[];
      review_transfers: TransferRow[];
      watcher: { cursors: unknown[]; lease: unknown };
      webhooks: { pending: number; failed: number; recent: WebhookOutboxRow[] };
      audit: unknown[];
    };
    expect(data.orders).toHaveLength(1);
    expect(data.orders[0]!.website_order_id).toBe('admin-order-1');
    expect(Array.isArray(data.review_transfers)).toBe(true);
    expect(data.watcher.lease).toBeTruthy();
    expect(data.webhooks.pending).toBe(0);

    const viaCookie = await callApp(app, env, '/api/admin/overview', {
      headers: { cookie: `other=1; CF_Authorization=${token}` },
    });
    expect(viaCookie.status).toBe(200);
  });
});

describe('admin actions are logged', () => {
  it('adds a note to an order and writes an audit row', async () => {
    const { env } = await createTestEnv(adminEnvOptions());
    const order = await makeOrder(env, 'admin-note-1');
    const token = await makeToken({ email: 'owner@example.test' });

    const empty = await callApp(app, env, `/api/admin/orders/${order.id}/notes`, {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': token },
      body: { note: '   ' },
    });
    expect(empty.status).toBe(400);

    const res = await callApp(app, env, `/api/admin/orders/${order.id}/notes`, {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': token },
      body: { note: 'Customer called about a bank delay.' },
    });
    expect(res.status).toBe(201);
    const audit = await env.DB.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 1').first<{
      actor: string;
      action: string;
      entity_type: string;
      entity_id: string;
      details: string;
    }>();
    expect(audit?.actor).toBe('owner@example.test');
    expect(audit?.action).toBe('note');
    expect(audit?.entity_type).toBe('order');
    expect(audit?.entity_id).toBe(String(order.id));
    expect(JSON.parse(audit!.details).note).toBe('Customer called about a bank delay.');

    const missingOrder = await callApp(app, env, '/api/admin/orders/9999/notes', {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': token },
      body: { note: 'hello' },
    });
    expect(missingOrder.status).toBe(404);
  });

  it('resolves an order in review as paid, resolves its review transfer, logs it and enqueues the webhook', async () => {
    const { env } = await createTestEnv(adminEnvOptions());
    const order = await makeOrder(env, 'admin-resolve-paid');
    const transferId = await insertReviewTransfer(env, order.id, 'wrong_amount', '0xtxresolve01');
    await env.DB.prepare("UPDATE orders SET status = 'review', review_reason = 'wrong_amount' WHERE id = ?").bind(order.id).run();
    const token = await makeToken({ email: 'owner@example.test' });

    const res = await callApp(app, env, `/api/admin/orders/${order.id}/resolve`, {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': token },
      body: { outcome: 'paid', note: 'Top-up received off-platform.' },
    });
    expect(res.status).toBe(200);
    const fresh = await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(order.id).first<OrderRow>();
    expect(fresh?.status).toBe('paid');
    expect(fresh?.paid_at).toBeGreaterThan(0);
    const transfer = await env.DB.prepare('SELECT * FROM transfers WHERE id = ?').bind(transferId).first<TransferRow>();
    expect(transfer?.status).toBe('resolved');
    expect(transfer?.resolved_action).toBe('order_marked_paid');
    const outbox = await env.DB.prepare('SELECT * FROM webhook_outbox').all<WebhookOutboxRow>();
    expect(outbox.results).toHaveLength(1);
    expect(outbox.results![0]!.event_id).toBe(`order.paid:${order.id}`);
    const audit = await env.DB.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 1').first<{ action: string; details: string }>();
    expect(audit?.action).toBe('resolve_order');
    expect(JSON.parse(audit!.details).outcome).toBe('paid');

    // Resolving again is rejected: no longer in review.
    const again = await callApp(app, env, `/api/admin/orders/${order.id}/resolve`, {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': token },
      body: { outcome: 'expired' },
    });
    expect(again.status).toBe(409);
  });

  it('resolves an order in review as expired and resolves unmatched review transfers', async () => {
    const { env } = await createTestEnv(adminEnvOptions());
    const order = await makeOrder(env, 'admin-resolve-expired');
    await transitionOrder(env.DB, order.id, 'awaiting_payment', 'review', { review_reason: 'late_payment', updated_at: BASE });
    const token = await makeToken({ email: 'owner@example.test' });

    const res = await callApp(app, env, `/api/admin/orders/${order.id}/resolve`, {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': token },
      body: { outcome: 'expired', note: 'Refunded manually.' },
    });
    expect(res.status).toBe(200);
    const fresh = await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(order.id).first<OrderRow>();
    expect(fresh?.status).toBe('expired');
    expect(fresh?.paid_at).toBeNull();
    const noWebhook = await env.DB.prepare('SELECT * FROM webhook_outbox').all();
    expect(noWebhook.results).toHaveLength(0);

    const transferId = await insertReviewTransfer(env, null, 'unmatched', '0xtxunmatched');
    const resolveTransfer = await callApp(app, env, `/api/admin/transfers/${transferId}/resolve`, {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': token },
      body: { note: 'Stray payment noted.' },
    });
    expect(resolveTransfer.status).toBe(200);
    const transfer = await env.DB.prepare('SELECT * FROM transfers WHERE id = ?').bind(transferId).first<TransferRow>();
    expect(transfer?.status).toBe('resolved');
    expect(transfer?.resolved_action).toBe('resolved');
    expect(transfer?.resolved_note).toBe('Stray payment noted.');

    const badOutcome = await callApp(app, env, `/api/admin/orders/${order.id}/resolve`, {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': token },
      body: { outcome: 'refunded' },
    });
    expect(badOutcome.status).toBe(400);
  });
});
