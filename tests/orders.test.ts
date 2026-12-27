import { describe, expect, it, afterEach } from 'vitest';
import { app } from '../src/index';
import { MAINNET_PAIRS, OFFSET_MAX_UNITS, OFFSET_MIN_UNITS, PAYMENT_WINDOW_MS, LOCK_RETENTION_MS } from '../src/config';
import { isValidEvmAddress, isValidTronAddress, toChecksumEvmAddress, tronHex20ToBase58 } from '../src/address';
import { formatUnits4, parseRawAmount, parseUsdToUnits, rawToUnits, unitsToRaw } from '../src/money';
import { cleanupLocks, createOrder, expireOrders, selectPair, type OrderRow, type LockRow } from '../src/orders';
import { canTransition, transitionOrder, TransitionError } from '../src/status';
import {
  TEST_ENV_CONTRACTS,
  TEST_WEBSITE_API_KEY,
  callApp,
  createOrderHttp,
  createTestEnv,
} from './helpers';

afterEach(() => {
  // nothing global to restore in these tests
});

describe('money (integer units of 0.0001)', () => {
  it('parses and formats USD decimal strings without floating point', () => {
    expect(parseUsdToUnits('19.99')).toBe(199_900);
    expect(parseUsdToUnits('0.0001')).toBe(1);
    expect(parseUsdToUnits('1234')).toBe(12_340_000);
    expect(formatUnits4(199_923)).toBe('19.9923');
    expect(formatUnits4(1)).toBe('0.0001');
    expect(formatUnits4(10_000)).toBe('1.0000');
  });

  it('rejects invalid prices', () => {
    expect(() => parseUsdToUnits('0')).toThrow();
    expect(() => parseUsdToUnits('-5')).toThrow();
    expect(() => parseUsdToUnits('1.23456')).toThrow();
    expect(() => parseUsdToUnits('19.99abc')).toThrow();
    expect(() => parseUsdToUnits('')).toThrow();
    expect(() => parseUsdToUnits('1e3')).toThrow();
  });

  it('converts 6-decimal and 18-decimal raw amounts exactly', () => {
    // 6 decimals: 1 unit (0.0001) = 100 raw
    expect(unitsToRaw(199_923, 6)).toBe('19992300');
    expect(rawToUnits(19_992_300n, 6)).toEqual({ units: 199_923, exact: true });
    // 18 decimals: 1 unit = 10^14 raw
    const raw18 = unitsToRaw(1_999_923, 18);
    expect(raw18).toBe('199992300000000000000');
    expect(rawToUnits(BigInt(raw18), 18)).toEqual({ units: 1_999_923, exact: true });
    // Sub-0.0001 remainder is detected (rounded payment)
    expect(rawToUnits(19_992_301n, 6)).toEqual({ units: 199_923, exact: false });
    expect(rawToUnits(BigInt(raw18) + 1n, 18)).toEqual({ units: 1_999_923, exact: false });
    expect(parseRawAmount('0xff')).toBe(255n);
    expect(parseRawAmount('123')).toBe(123n);
    expect(parseRawAmount('-1')).toBeNull();
  });
});

describe('configuration and address validation', () => {
  it('all six mainnet contracts are valid and have the configured decimals', () => {
    expect(MAINNET_PAIRS).toHaveLength(6);
    for (const pair of MAINNET_PAIRS) {
      if (pair.network === 'tron') {
        expect(isValidTronAddress(pair.contract)).toBe(true);
        expect(pair.decimals).toBe(6);
      } else {
        expect(isValidEvmAddress(pair.contract)).toBe(true);
        expect(toChecksumEvmAddress(pair.contract)).toBe(pair.contract);
        expect(pair.decimals).toBe(pair.network === 'bsc' ? 18 : 6);
      }
    }
  });

  it('refuses to take orders when receiving addresses are invalid', async () => {
    const { env } = await createTestEnv({ TEST_RECEIVING_ADDRESS_EVM: '0x1234' });
    const res = await createOrderHttp(app, env, 'order-1', '10.00');
    expect(res.status).toBe(503);
  });

  it('refuses testnet orders when a receiving address is missing', async () => {
    const { env } = await createTestEnv({ TEST_RECEIVING_ADDRESS_TRON: 'not-a-tron-address' });
    const res = await createOrderHttp(app, env, 'order-1', '10.00');
    expect(res.status).toBe(503);
  });
});

describe('order creation API', () => {
  it('requires the website API key', async () => {
    const { env } = await createTestEnv();
    const noKey = await callApp(app, env, '/api/orders', { body: { order_id: 'a', price: '1.00' } });
    expect(noKey.status).toBe(401);
    const badKey = await createOrderHttp(app, env, 'a', '1.00', 'wrong-key');
    expect(badKey.status).toBe(401);
  });

  it('creates an order idempotently on the website order ID', async () => {
    const { env } = await createTestEnv();
    const first = await createOrderHttp(app, env, 'site-order-1', '19.99');
    expect(first.status).toBe(201);
    expect(first.data.status).toBe('created');
    expect(first.data.price).toBe('19.9900');
    expect(first.data.price_units).toBe(199_900);
    expect(typeof first.data.checkout_url).toBe('string');
    expect(String(first.data.checkout_url)).toContain('/checkout/');

    const again = await createOrderHttp(app, env, 'site-order-1', '19.99');
    expect(again.status).toBe(200);
    expect(again.data.checkout_url).toBe(first.data.checkout_url);

    const conflict = await createOrderHttp(app, env, 'site-order-1', '20.00');
    expect(conflict.status).toBe(409);
  });

  it('rejects malformed requests', async () => {
    const { env } = await createTestEnv();
    const badPrice = await createOrderHttp(app, env, 'site-order-2', '12.34567');
    expect(badPrice.status).toBe(400);
    const badId = await createOrderHttp(app, env, 'bad id with spaces', '12.00');
    expect(badId.status).toBe(400);
    const numberPrice = await callApp(app, env, '/api/orders', {
      method: 'POST',
      headers: { authorization: `Bearer ${TEST_WEBSITE_API_KEY}` },
      body: { order_id: 'x', price: 12 },
    });
    expect(numberPrice.status).toBe(400);
  });
});

describe('checkout choice and amount locks', () => {
  it('picks a random offset in 0.0001..0.0099 and shows a checkout view', async () => {
    const { env } = await createTestEnv();
    const created = await createOrderHttp(app, env, 'order-a', '19.99');
    const url = new URL(String(created.data.checkout_url));
    const token = url.pathname.split('/').pop()!;

    const view = await callApp(app, env, `/api/checkout/${token}`);
    expect(view.status).toBe(200);
    const data = view.data as { status: string; choice: unknown; pairs: unknown[]; warnings: string[] };
    expect(data.status).toBe('created');
    expect(data.choice).toBeNull();
    expect(data.pairs.length).toBe(6);
    expect(data.warnings.join(' ')).toContain('exact');

    const choice = await callApp(app, env, `/api/checkout/${token}/choice`, {
      body: { network: 'bsc', token: 'USDT' },
    });
    expect(choice.status).toBe(200);
    const chosen = choice.data as {
      status: string;
      choice: { amount: string; amount_units: number; address: string; network: string; token: string };
    };
    expect(chosen.status).toBe('awaiting_payment');
    expect(chosen.choice.network).toBe('bsc');
    expect(chosen.choice.token).toBe('USDT');
    expect(chosen.choice.address).toBeTruthy();
    expect(chosen.choice.amount_units).toBeGreaterThanOrEqual(199_900 + OFFSET_MIN_UNITS);
    expect(chosen.choice.amount_units).toBeLessThanOrEqual(199_900 + OFFSET_MAX_UNITS);
    expect(chosen.choice.amount).toMatch(/^19\.99\d\d$/);

    // Selecting the same pair again keeps the same amount (idempotent).
    const same = await callApp(app, env, `/api/checkout/${token}/choice`, {
      body: { network: 'bsc', token: 'USDT' },
    });
    expect((same.data as typeof chosen).choice.amount).toBe(chosen.choice.amount);

    // Changing choice keeps the old lock and reserves a new amount.
    const changed = await callApp(app, env, `/api/checkout/${token}/choice`, {
      body: { network: 'ethereum', token: 'USDC' },
    });
    expect(changed.status).toBe(200);
    const changedData = changed.data as typeof chosen;
    expect(changedData.choice.network).toBe('ethereum');
    expect(changedData.choice.token).toBe('USDC');
    const locks = await env.DB.prepare('SELECT * FROM amount_locks ORDER BY choice_version').all<LockRow>();
    expect(locks.results).toHaveLength(2);
    expect(locks.results[0]!.network).toBe('bsc');
    expect(locks.results[1]!.network).toBe('ethereum');
  });

  it('rejects unknown pairs and coins that are not configured on a network', async () => {
    const { env } = await createTestEnv();
    const created = await createOrderHttp(app, env, 'order-b', '10.00');
    const token = String(created.data.checkout_url).split('/').pop()!;
    const unknown = await callApp(app, env, `/api/checkout/${token}/choice`, {
      body: { network: 'tron', token: 'USDC' },
    });
    expect(unknown.status).toBe(400);
    expect((unknown.data as { error: { code: string } }).error.code).toBe('unknown_pair');
  });

  it('gives two orders at the same price different amounts', async () => {
    const { env } = await createTestEnv();
    const now = Date.now();
    const a = await createOrder(env.DB, { websiteOrderId: 'same-price-a', priceUnits: 500_000, now, windowMs: PAYMENT_WINDOW_MS });
    const b = await createOrder(env.DB, { websiteOrderId: 'same-price-b', priceUnits: 500_000, now, windowMs: PAYMENT_WINDOW_MS });
    const ra = await selectPair(env.DB, env, a.order.checkout_token, 'ethereum', 'USDT', now);
    const rb = await selectPair(env.DB, env, b.order.checkout_token, 'ethereum', 'USDT', now);
    expect(ra.order.amount_units).not.toBe(rb.order.amount_units);
    expect(ra.order.choice_version).toBe(1);
    expect(rb.order.choice_version).toBe(1);
    expect(ra.order.amount_raw).toBe(unitsToRaw(ra.order.amount_units!, 6));
  });

  it('reports amount exhaustion after all 99 offsets are locked, and frees offsets only after retention', async () => {
    const { env } = await createTestEnv();
    const now = 1_800_000_000_000;
    const priceUnits = 100_000;
    const tokens: string[] = [];
    for (let i = 0; i < 99; i++) {
      const created = await createOrder(env.DB, {
        websiteOrderId: `exhaust-${i}`,
        priceUnits,
        now,
        windowMs: PAYMENT_WINDOW_MS,
      });
      const chosen = await selectPair(env.DB, env, created.order.checkout_token, 'tron', 'USDT', now);
      tokens.push(chosen.order.checkout_token);
    }
    const amounts = await env.DB.prepare('SELECT amount_units FROM amount_locks ORDER BY amount_units').all<{ amount_units: number }>();
    expect(amounts.results).toHaveLength(99);
    expect(amounts.results[0]!.amount_units).toBe(priceUnits + 1);
    expect(amounts.results[98]!.amount_units).toBe(priceUnits + 99);

    const extra = await createOrder(env.DB, { websiteOrderId: 'exhaust-99', priceUnits, now, windowMs: PAYMENT_WINDOW_MS });
    await expect(selectPair(env.DB, env, extra.order.checkout_token, 'tron', 'USDT', now + 1000)).rejects.toMatchObject({
      code: 'no_amount_available',
      httpStatus: 409,
    });

    // After expiry but within 24h retention, offsets are still held.
    const afterExpiry = now + PAYMENT_WINDOW_MS + 1000;
    await expect(
      selectPair(env.DB, env, extra.order.checkout_token, 'tron', 'USDT', afterExpiry),
    ).rejects.toMatchObject({ code: 'order_expired' });
    expect(await cleanupLocks(env.DB, now + PAYMENT_WINDOW_MS + LOCK_RETENTION_MS - 1)).toBe(0);
    // A fresh order at the same price still cannot reuse them until retention passes.
    const fresh = await createOrder(env.DB, {
      websiteOrderId: 'exhaust-new',
      priceUnits,
      now: now + PAYMENT_WINDOW_MS + 1000,
      windowMs: PAYMENT_WINDOW_MS,
    });
    await expect(
      selectPair(env.DB, env, fresh.order.checkout_token, 'tron', 'USDT', now + PAYMENT_WINDOW_MS + 2000),
    ).rejects.toMatchObject({ code: 'no_amount_available' });

    const afterRetention = now + PAYMENT_WINDOW_MS + LOCK_RETENTION_MS + 1;
    expect(await cleanupLocks(env.DB, afterRetention)).toBe(99);
    const reuseOrder = await createOrder(env.DB, {
      websiteOrderId: 'exhaust-reuse',
      priceUnits,
      now: afterRetention - 1000,
      windowMs: PAYMENT_WINDOW_MS,
    });
    const reused = await selectPair(env.DB, env, reuseOrder.order.checkout_token, 'tron', 'USDT', afterRetention);
    expect(reused.order.amount_units).toBeGreaterThanOrEqual(priceUnits + 1);
  });

  it('cannot change choice after the window expires or once confirming/paid', async () => {
    const { env } = await createTestEnv();
    const now = 1_800_000_000_000;
    const created = await createOrder(env.DB, { websiteOrderId: 'late-change', priceUnits: 10_000, now, windowMs: PAYMENT_WINDOW_MS });
    await selectPair(env.DB, env, created.order.checkout_token, 'ethereum', 'USDT', now);
    await expect(
      selectPair(env.DB, env, created.order.checkout_token, 'ethereum', 'USDC', now + PAYMENT_WINDOW_MS + 1),
    ).rejects.toMatchObject({ code: 'order_expired' });
    await env.DB.prepare("UPDATE orders SET status = 'confirming' WHERE id = ?").bind(created.order.id).run();
    await expect(
      selectPair(env.DB, env, created.order.checkout_token, 'ethereum', 'USDC', now + 1000),
    ).rejects.toMatchObject({ code: 'order_not_editable' });
  });

  it('expires open orders past their window but keeps confirming orders', async () => {
    const { env } = await createTestEnv();
    const now = 1_800_000_000_000;
    const a = await createOrder(env.DB, { websiteOrderId: 'exp-a', priceUnits: 10_000, now, windowMs: PAYMENT_WINDOW_MS });
    const b = await createOrder(env.DB, { websiteOrderId: 'exp-b', priceUnits: 10_000, now, windowMs: PAYMENT_WINDOW_MS });
    await env.DB.prepare("UPDATE orders SET status = 'confirming' WHERE id = ?").bind(b.order.id).run();
    expect(await expireOrders(env.DB, now + PAYMENT_WINDOW_MS)).toBe(0);
    expect(await expireOrders(env.DB, now + PAYMENT_WINDOW_MS + 1)).toBe(1);
    const ra = await env.DB.prepare('SELECT status FROM orders WHERE id = ?').bind(a.order.id).first<{ status: string }>();
    const rb = await env.DB.prepare('SELECT status FROM orders WHERE id = ?').bind(b.order.id).first<{ status: string }>();
    expect(ra?.status).toBe('expired');
    expect(rb?.status).toBe('confirming');
  });
});

describe('order status transitions', () => {
  it('allows only the declared transitions and applies them atomically', async () => {
    const { env } = await createTestEnv();
    expect(canTransition('created', 'awaiting_payment')).toBe(true);
    expect(canTransition('created', 'paid')).toBe(false);
    expect(canTransition('paid', 'review')).toBe(false);
    expect(canTransition('review', 'paid')).toBe(true);
    expect(canTransition('confirming', 'awaiting_payment')).toBe(true);

    const created = await createOrder(env.DB, { websiteOrderId: 'trans-1', priceUnits: 10_000, now: 1000, windowMs: PAYMENT_WINDOW_MS });
    await transitionOrder(env.DB, created.order.id, 'created', 'awaiting_payment', { updated_at: 2000 });
    await expect(transitionOrder(env.DB, created.order.id, 'created', 'expired')).rejects.toBeInstanceOf(TransitionError);
    await expect(transitionOrder(env.DB, created.order.id, 'awaiting_payment', 'bogus' as never)).rejects.toBeInstanceOf(TransitionError);
    const row = await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(created.order.id).first<OrderRow>();
    expect(row?.status).toBe('awaiting_payment');
    expect(row?.updated_at).toBe(2000);
  });

  it('rejects concurrent conflicting transitions (one wins)', async () => {
    const { env } = await createTestEnv();
    const created = await createOrder(env.DB, { websiteOrderId: 'trans-2', priceUnits: 10_000, now: 1000, windowMs: PAYMENT_WINDOW_MS });
    const results = await Promise.allSettled([
      transitionOrder(env.DB, created.order.id, 'created', 'awaiting_payment'),
      transitionOrder(env.DB, created.order.id, 'created', 'expired'),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });
});

describe('checkout page and security headers', () => {
  it('serves the checkout page with strict CSP and frame denial', async () => {
    const { env } = await createTestEnv();
    const created = await createOrderHttp(app, env, 'page-1', '5.00');
    const token = String(created.data.checkout_url).split('/').pop()!;
    const res = await callApp(app, env, `/checkout/${token}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('checkout.js');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('serves the admin page', async () => {
    const { env } = await createTestEnv();
    const res = await callApp(app, env, '/admin');
    expect(res.status).toBe(200);
    expect(res.text).toContain('admin.js');
  });

  it('returns 404 for unknown or malformed checkout tokens without leaking details', async () => {
    const { env } = await createTestEnv();
    const bad = await callApp(app, env, '/api/checkout/not-a-token');
    expect(bad.status).toBe(404);
    expect(JSON.stringify(bad.data)).not.toContain('Error');
    const missing = await callApp(app, env, `/api/checkout/${'ab'.repeat(24)}`);
    expect(missing.status).toBe(404);
  });
});

describe('testnet pairs are labelled as test tokens', () => {
  it('exposes clearly labelled test pairs from environment variables', async () => {
    const { env } = await createTestEnv();
    const created = await createOrderHttp(app, env, 'labels-1', '1.00');
    const token = String(created.data.checkout_url).split('/').pop()!;
    const view = await callApp(app, env, `/api/checkout/${token}`);
    const pairs = (view.data as { pairs: Array<{ network: string; token: string; label: string }> }).pairs;
    const ethUsdt = pairs.find((p) => p.network === 'ethereum' && p.token === 'USDT');
    expect(ethUsdt?.label).toContain('TEST');
    expect(pairs.find((p) => p.network === 'bsc')?.label).toContain('TEST');
    expect(pairs.find((p) => p.network === 'tron')?.label).toContain('TEST');
    expect(TEST_ENV_CONTRACTS.ethereum.USDT).toMatch(/^0x[0-9a-f]{40}$/);
    expect(tronHex20ToBase58('0x' + 'c1'.repeat(20))).toBe(TEST_ENV_CONTRACTS.tron.USDT);
  });
});
