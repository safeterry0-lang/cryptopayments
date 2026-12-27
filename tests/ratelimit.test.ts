import { describe, expect, it } from 'vitest';
import { checkRateLimit } from '../src/ratelimit';
import { app } from '../src/index';
import { callApp, createOrderHttp, createTestEnv } from './helpers';

describe('rate limiting', () => {
  it('allows requests up to the limit per window and resets afterwards', async () => {
    const { env } = await createTestEnv();
    const now = 1_800_000_000_000;
    expect((await checkRateLimit(env.DB, 'k', 2, 60_000, now)).allowed).toBe(true);
    expect((await checkRateLimit(env.DB, 'k', 2, 60_000, now + 10)).allowed).toBe(true);
    const blocked = await checkRateLimit(env.DB, 'k', 2, 60_000, now + 20);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    // A different key is independent.
    expect((await checkRateLimit(env.DB, 'other', 2, 60_000, now + 20)).allowed).toBe(true);
    // After the window passes the counter resets.
    expect((await checkRateLimit(env.DB, 'k', 2, 60_000, now + 60_000)).allowed).toBe(true);
  });

  it('rate limits public checkout choice requests', async () => {
    const { env } = await createTestEnv();
    const created = await createOrderHttp(app, env, 'ratelimit-1', '10.00');
    const token = String(created.data.checkout_url).split('/').pop()!;
    let lastStatus = 0;
    let blockedStatus = 0;
    for (let i = 0; i < 21; i++) {
      const res = await callApp(app, env, `/api/checkout/${token}/choice`, {
        headers: { 'cf-connecting-ip': '203.0.113.5' },
        body: { network: 'ethereum', token: 'USDT' },
      });
      lastStatus = res.status;
      if (res.status === 429) {
        blockedStatus = res.status;
        expect(res.headers.get('retry-after')).toBeTruthy();
        break;
      }
    }
    expect(blockedStatus).toBe(429);
    expect(lastStatus).toBe(429);
  });
});
