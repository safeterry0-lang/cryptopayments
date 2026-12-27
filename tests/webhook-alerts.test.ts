import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAYMENT_WINDOW_MS } from '../src/config';
import { createOrder, selectPair, type OrderRow } from '../src/orders';
import { runCron } from '../src/watcher';
import { WEBHOOK_MAX_ATTEMPTS, signWebhook, type WebhookOutboxRow } from '../src/webhook';
import {
  TEST_EVM_RECEIVING,
  TEST_TRON_RECEIVING,
  TEST_WEBHOOK_SECRET,
  TEST_WEBHOOK_URL,
  createTestEnv,
  fakeEvmAddress,
  fakeTxHash,
  getPair,
  installFetchMock,
  type FakeNet,
} from './helpers';

const BASE = 1_800_000_000_000;
const MINUTE = 60_000;

let net: FakeNet;

beforeEach(() => {
  net = installFetchMock();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function paidOrder(env: Awaited<ReturnType<typeof createTestEnv>>['env'], orderId: string): Promise<OrderRow> {
  const created = await createOrder(env.DB, {
    websiteOrderId: orderId,
    priceUnits: 199_900,
    now: BASE,
    windowMs: PAYMENT_WINDOW_MS,
  });
  const chosen = await selectPair(env.DB, env, created.order.checkout_token, 'ethereum', 'USDT', BASE);
  const order = chosen.order;
  const pair = getPair(env, 'ethereum', 'USDT');
  net.sepolia.finalized = 970;
  net.sepolia.latest = 1000;
  net.sepolia.addTransfer({
    hash: fakeTxHash(1),
    blockNumber: 960,
    blockTime: BASE + 30_000,
    contract: pair.contract,
    from: fakeEvmAddress('ab'),
    to: TEST_EVM_RECEIVING,
    rawValue: order.amount_raw!,
    logIndex: 0,
  });
  return order;
}

async function outboxRows(env: Awaited<ReturnType<typeof createTestEnv>>['env']): Promise<WebhookOutboxRow[]> {
  const rows = await env.DB.prepare('SELECT * FROM webhook_outbox ORDER BY id').all<WebhookOutboxRow>();
  return rows.results ?? [];
}

async function orderStatus(env: Awaited<ReturnType<typeof createTestEnv>>['env'], id: number): Promise<OrderRow> {
  const row = await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first<OrderRow>();
  if (!row) throw new Error('order missing');
  return row;
}

describe('webhook outbox', () => {
  it('signs timestamp + "." + raw body with HMAC-SHA256 and includes a stable event ID', async () => {
    const { env } = await createTestEnv();
    const order = await paidOrder(env, 'hook-sign-1');
    await runCron(env, BASE + MINUTE);
    expect(net.website.received).toHaveLength(1);
    const hook = net.website.received[0]!;
    const timestamp = hook.headers['x-webhook-timestamp']!;
    const expected = createHmac('sha256', TEST_WEBHOOK_SECRET).update(`${timestamp}.${hook.body}`).digest('hex');
    expect(hook.headers['x-webhook-signature']).toBe(expected);
    expect(hook.headers['x-webhook-event-id']).toBe(`order.paid:${order.id}`);
    expect(hook.headers['x-webhook-event-type']).toBe('order.paid');

    // The same signature helper is deterministic.
    expect(await signWebhook(TEST_WEBHOOK_SECRET, 123, '{"a":1}')).toBe(await signWebhook(TEST_WEBHOOK_SECRET, 123, '{"a":1}'));

    const payload = JSON.parse(hook.body) as {
      id: string;
      type: string;
      data: { order_id: string; price: string; price_units: number; amount: string; network: string; token: string };
    };
    expect(payload.id).toBe(`order.paid:${order.id}`);
    expect(payload.type).toBe('order.paid');
    expect(payload.data.order_id).toBe('hook-sign-1');
    expect(payload.data.price).toBe('19.9900');
    expect(payload.data.price_units).toBe(199_900);
    expect(payload.data.network).toBe('ethereum');
    expect(payload.data.token).toBe('USDT');

    // Repeated cron runs do not send the notification again (stable event ID, delivered row).
    await runCron(env, BASE + 2 * MINUTE);
    expect(net.website.received).toHaveLength(1);
    const rows = await outboxRows(env);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('delivered');
  });

  it('retries with increasing delays and alerts when notifications keep failing', async () => {
    const { env } = await createTestEnv();
    await paidOrder(env, 'hook-retry-1');
    net.website.failTimes = 3; // first three delivery attempts fail, fourth succeeds

    const t0 = BASE + MINUTE;
    await runCron(env, t0);
    let rows = await outboxRows(env);
    expect(rows[0]!.status).toBe('pending');
    expect(rows[0]!.attempts).toBe(1);
    expect(rows[0]!.next_attempt_at).toBe(t0 + 60_000);
    expect(net.website.received).toHaveLength(1);

    // Before the delay elapses, nothing is retried.
    await runCron(env, t0 + 30_000);
    expect(net.website.received).toHaveLength(1);

    // Second attempt at +1m fails → next delay 5m.
    await runCron(env, t0 + 60_000);
    rows = await outboxRows(env);
    expect(rows[0]!.attempts).toBe(2);
    expect(rows[0]!.next_attempt_at).toBe(t0 + 60_000 + 5 * MINUTE);
    expect(net.website.received).toHaveLength(2);
    expect(net.alerts.received.filter((a) => JSON.parse(a.body).type === 'webhook_failing')).toHaveLength(0);

    // Third attempt at +5m fails → next delay 15m, and a webhook_failing alert is sent.
    await runCron(env, t0 + 60_000 + 5 * MINUTE);
    rows = await outboxRows(env);
    expect(rows[0]!.attempts).toBe(3);
    expect(rows[0]!.next_attempt_at).toBe(t0 + 60_000 + 5 * MINUTE + 15 * MINUTE);
    const failingAlerts = net.alerts.received.filter((a) => JSON.parse(a.body).type === 'webhook_failing');
    expect(failingAlerts).toHaveLength(1);
    expect(JSON.parse(failingAlerts[0]!.body).data.event_id).toBe(`order.paid:${1}`);

    // Fourth attempt at +15m succeeds.
    await runCron(env, t0 + 60_000 + 5 * MINUTE + 15 * MINUTE);
    rows = await outboxRows(env);
    expect(rows[0]!.status).toBe('delivered');
    expect(rows[0]!.attempts).toBe(4);
    expect(rows[0]!.delivered_at).toBe(t0 + 60_000 + 5 * MINUTE + 15 * MINUTE);
    expect(net.website.received).toHaveLength(4);
    const eventIds = new Set(net.website.received.map((r) => r.headers['x-webhook-event-id']));
    expect(eventIds.size).toBe(1); // stable event ID across retries
  });

  it('marks a notification failed after the maximum number of attempts', async () => {
    const { env } = await createTestEnv();
    const order = await paidOrder(env, 'hook-fail-1');
    net.website.failTimes = 1000;
    let now = BASE + MINUTE;
    await runCron(env, now);
    for (let i = 1; i < WEBHOOK_MAX_ATTEMPTS; i++) {
      const rows = await outboxRows(env);
      now = rows[0]!.next_attempt_at;
      await runCron(env, now);
    }
    const rows = await outboxRows(env);
    expect(rows[0]!.status).toBe('failed');
    expect(rows[0]!.attempts).toBe(WEBHOOK_MAX_ATTEMPTS);
    expect(net.website.received).toHaveLength(WEBHOOK_MAX_ATTEMPTS);
    expect(new Set(net.website.received.map((r) => r.headers['x-webhook-event-id']))).toEqual(new Set([`order.paid:${order.id}`]));
    const failingAlerts = net.alerts.received.filter((a) => JSON.parse(a.body).type === 'webhook_failing');
    expect(failingAlerts.length).toBeGreaterThanOrEqual(1);
    // No more deliveries are attempted once failed.
    await runCron(env, now + 24 * 60 * MINUTE);
    expect(net.website.received).toHaveLength(WEBHOOK_MAX_ATTEMPTS);
  });

  it('skips webhook delivery without errors when webhook configuration is missing', async () => {
    const { env } = await createTestEnv({ WEBSITE_WEBHOOK_URL: '', WEBHOOK_SIGNING_SECRET: '' });
    await paidOrder(env, 'hook-missing-config');
    const report = await runCron(env, BASE + MINUTE);
    expect(report.networks.ethereum?.status).toBe('ok');
    expect((await orderStatus(env, 1)).status).toBe('paid');
    expect(net.website.received).toHaveLength(0);
    const rows = await outboxRows(env);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('pending');
  });

  it('does not deliver to an unexpected URL origin', async () => {
    // The webhook URL comes only from configuration; the payload never contains secrets.
    const { env } = await createTestEnv();
    await paidOrder(env, 'hook-payload-1');
    await runCron(env, BASE + MINUTE);
    const hook = net.website.received[0]!;
    expect(hook.url).toBe(TEST_WEBHOOK_URL);
    expect(hook.body).not.toContain(TEST_WEBHOOK_SECRET);
    expect(hook.body).not.toContain('test-alchemy-key');
    expect(hook.body).not.toContain('test-website-api-key');
  });
});

describe('alerts', () => {
  it('alerts once when a transfer enters review', async () => {
    const { env } = await createTestEnv();
    const created = await createOrder(env.DB, {
      websiteOrderId: 'alert-review-1',
      priceUnits: 100_000,
      now: BASE,
      windowMs: PAYMENT_WINDOW_MS,
    });
    const chosen = await selectPair(env.DB, env, created.order.checkout_token, 'ethereum', 'USDT', BASE);
    const pair = getPair(env, 'ethereum', 'USDT');
    net.sepolia.finalized = 970;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer({
      hash: fakeTxHash(300),
      blockNumber: 960,
      blockTime: BASE + 15_000,
      contract: pair.contract,
      from: fakeEvmAddress('ab'),
      to: TEST_EVM_RECEIVING,
      rawValue: (BigInt(100_000) * 100n).toString(), // wrong amount (no offset)
      logIndex: 0,
    });
    await runCron(env, BASE + MINUTE);
    expect(chosen.order.id).toBeGreaterThan(0);
    const reviewAlerts = net.alerts.received.filter((a) => JSON.parse(a.body).type === 'review_item');
    expect(reviewAlerts).toHaveLength(1);
    const body = JSON.parse(reviewAlerts[0]!.body) as { type: string; key: string; message: string; data: { review_reason: string } };
    expect(body.key).toMatch(/^review:transfer:/);
    expect(body.data.review_reason).toBe('wrong_amount');

    // Re-running does not alert about the same review item again.
    await runCron(env, BASE + 2 * MINUTE);
    expect(net.alerts.received.filter((a) => JSON.parse(a.body).type === 'review_item')).toHaveLength(1);
  });

  it('alerts when a network has not scanned successfully for the stale threshold, with cooldown', async () => {
    const { env } = await createTestEnv({ ALERT_STALE_MINUTES: '10' });
    await runCron(env, BASE); // all networks succeed at BASE
    expect(net.alerts.received).toHaveLength(0);

    // Ethereum provider goes down for more than 10 minutes.
    net.sepolia.fail = true;
    const t1 = BASE + 11 * MINUTE;
    await runCron(env, t1);
    const stale = net.alerts.received.filter((a) => JSON.parse(a.body).type === 'network_stale');
    expect(stale).toHaveLength(1);
    const staleBody = JSON.parse(stale[0]!.body) as { key: string; data: { network: string } };
    expect(staleBody.key).toBe('stale_network:ethereum');
    expect(staleBody.data.network).toBe('ethereum');
    const cursor = await env.DB.prepare("SELECT last_success_at, last_error FROM scan_cursors WHERE network = 'ethereum'").first<{ last_success_at: number; last_error: string }>();
    expect(cursor?.last_success_at).toBe(BASE);
    expect(cursor?.last_error).toContain('alchemy_http_503');

    // Cooldown: another failing run within 30 minutes does not resend the stale alert.
    await runCron(env, t1 + MINUTE);
    expect(net.alerts.received.filter((a) => JSON.parse(a.body).type === 'network_stale')).toHaveLength(1);

    // Recovery clears the error and updates last_success_at; no new alerts.
    net.sepolia.fail = false;
    await runCron(env, t1 + 2 * MINUTE);
    const recovered = await env.DB.prepare("SELECT last_success_at, last_error FROM scan_cursors WHERE network = 'ethereum'").first<{ last_success_at: number; last_error: string | null }>();
    expect(recovered?.last_error).toBeNull();
    expect(recovered?.last_success_at).toBe(t1 + 2 * MINUTE);
    await runCron(env, t1 + 3 * MINUTE);
    expect(net.alerts.received.filter((a) => JSON.parse(a.body).type === 'network_stale')).toHaveLength(1);
  });

  it('still records scan failures when no alert webhook is configured', async () => {
    const { env } = await createTestEnv({ ALERT_WEBHOOK_URL: '' });
    net.sepolia.fail = true;
    const report = await runCron(env, BASE + MINUTE);
    expect(report.networks.ethereum?.status).toBe('error');
    expect(net.alerts.received).toHaveLength(0);
  });

  it('isolates TRON provider failures and checks all three networks every run', async () => {
    const { env } = await createTestEnv();
    net.tron.fail = true;
    const report = await runCron(env, BASE + MINUTE);
    expect(report.networks.tron?.status).toBe('error');
    expect(report.networks.bsc?.status).toBe('ok');
    expect(report.networks.ethereum?.status).toBe('ok');
    // TRON receiving address was configured in the test env.
    expect(TEST_TRON_RECEIVING.startsWith('T')).toBe(true);
  });
});
