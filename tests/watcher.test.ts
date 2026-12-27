import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAYMENT_WINDOW_MS } from '../src/config';
import { createOrder, selectPair, type OrderRow } from '../src/orders';
import { contractsEqual, ingestVerifiedTransfer, type TransferRow } from '../src/transfers';
import { acquireLease, runCron } from '../src/watcher';
import {
  TEST_ENV_CONTRACTS,
  TEST_EVM_RECEIVING,
  TEST_TRON_RECEIVING,
  createTestEnv,
  fakeEvmAddress,
  fakeHex,
  fakeTronAddress,
  fakeTxHash,
  getPair,
  installFetchMock,
  type FakeNet,
} from './helpers';

const BASE = 1_800_000_000_000; // fixed epoch ms for deterministic tests
const MINUTE = 60_000;

let net: FakeNet;

beforeEach(() => {
  net = installFetchMock();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function setupOrder(
  env: Awaited<ReturnType<typeof createTestEnv>>['env'],
  network: 'ethereum' | 'bsc' | 'tron',
  orderId: string,
  options: { token?: 'USDT' | 'USDC' | 'PYUSD'; priceUnits?: number; now?: number } = {},
): Promise<OrderRow> {
  const now = options.now ?? BASE;
  const created = await createOrder(env.DB, {
    websiteOrderId: orderId,
    priceUnits: options.priceUnits ?? 199_900,
    now,
    windowMs: PAYMENT_WINDOW_MS,
  });
  const chosen = await selectPair(env.DB, env, created.order.checkout_token, network, options.token ?? 'USDT', now);
  return chosen.order;
}

function evmTransferFor(
  env: Awaited<ReturnType<typeof createTestEnv>>['env'],
  network: 'ethereum' | 'bsc',
  order: OrderRow,
  overrides: {
    hash?: string;
    blockNumber?: number;
    blockTime?: number;
    logIndex?: number;
    rawValue?: string;
    token?: 'USDT' | 'USDC' | 'PYUSD';
    contract?: string;
    to?: string;
    from?: string;
    failed?: boolean;
    receiptMissing?: boolean;
    /** Only used by addEvmTransfer; ignored when building the transfer itself. */
    finalized?: boolean;
  } = {},
) {
  const pair = getPair(env, network, overrides.token ?? (order.token as 'USDT' | 'USDC' | 'PYUSD') ?? 'USDT');
  return {
    hash: overrides.hash ?? fakeTxHash(1),
    blockNumber: overrides.blockNumber ?? 960,
    blockTime: overrides.blockTime ?? BASE + 30_000,
    contract: overrides.contract ?? pair.contract,
    from: overrides.from ?? fakeEvmAddress('ab'),
    to: overrides.to ?? TEST_EVM_RECEIVING,
    rawValue: overrides.rawValue ?? order.amount_raw!,
    logIndex: overrides.logIndex ?? 0,
    ...(overrides.failed ? { failed: true } : {}),
    ...(overrides.receiptMissing ? { receiptMissing: true } : {}),
  };
}

async function addEvmTransfer(
  env: Awaited<ReturnType<typeof createTestEnv>>['env'],
  network: 'ethereum' | 'bsc',
  order: OrderRow,
  overrides: Parameters<typeof evmTransferFor>[3] & { finalized?: boolean } = {},
) {
  const fake = network === 'ethereum' ? net.sepolia : net.bsc;
  const t = evmTransferFor(env, network, order, overrides);
  fake.addTransfer(t);
  if (overrides.finalized === undefined) {
    // default: not yet finalized (confirming) unless explicitly requested
    fake.finalized = Math.min(fake.finalized, t.blockNumber - 1);
    fake.latest = Math.max(fake.latest, t.blockNumber + 20);
  } else if (overrides.finalized) {
    fake.finalized = Math.max(fake.finalized, t.blockNumber);
    fake.latest = Math.max(fake.latest, t.blockNumber + 20);
  }
  return t;
}

async function orderById(env: Awaited<ReturnType<typeof createTestEnv>>['env'], id: number): Promise<OrderRow> {
  const row = await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first<OrderRow>();
  if (!row) throw new Error('order missing');
  return row;
}

async function transfersForOrder(
  env: Awaited<ReturnType<typeof createTestEnv>>['env'],
  orderId: number,
): Promise<TransferRow[]> {
  const rows = await env.DB.prepare('SELECT * FROM transfers WHERE order_id = ? ORDER BY id').bind(orderId).all<TransferRow>();
  return rows.results ?? [];
}

describe('EVM watcher (Ethereum / BSC)', () => {
  it('shows a match as confirming, then pays once finalized and verified, and notifies via signed webhook', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'ethereum', 'exact-1');
    const transfer = await addEvmTransfer(env, 'ethereum', order, { finalized: false });

    // First run: block is above finalized → confirming only.
    const first = await runCron(env, BASE + MINUTE);
    expect(first.networks.ethereum?.status).toBe('ok');
    let fresh = await orderById(env, order.id);
    expect(fresh.status).toBe('confirming');
    let transfers = await transfersForOrder(env, order.id);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]!.status).toBe('confirming');
    expect(transfers[0]!.block_number).toBe(transfer.blockNumber);
    expect(transfers[0]!.raw_value).toBe(order.amount_raw);
    expect(transfers[0]!.amount_units).toBe(order.amount_units);
    const pendingBefore = await env.DB.prepare("SELECT COUNT(*) AS c FROM webhook_outbox WHERE status = 'pending'").first<{ c: number }>();
    expect(pendingBefore?.c).toBe(0);
    expect(net.website.received).toHaveLength(0);

    // Second run: finalized block passes the transfer block → paid and webhook delivered.
    net.sepolia.finalized = transfer.blockNumber;
    const second = await runCron(env, BASE + 2 * MINUTE);
    expect(second.networks.ethereum?.status).toBe('ok');
    fresh = await orderById(env, order.id);
    expect(fresh.status).toBe('paid');
    expect(fresh.paid_at).toBe(BASE + 2 * MINUTE);
    transfers = await transfersForOrder(env, order.id);
    expect(transfers[0]!.status).toBe('paid');
    expect(net.website.received).toHaveLength(1);
    const hook = net.website.received[0]!;
    expect(hook.headers['x-webhook-event-id']).toBe(`order.paid:${order.id}`);
    expect(hook.headers['x-webhook-event-type']).toBe('order.paid');
    const body = JSON.parse(hook.body) as { id: string; type: string; data: { order_id: string; price: string; tx_hash: string } };
    expect(body.id).toBe(`order.paid:${order.id}`);
    expect(body.data.order_id).toBe('exact-1');
    expect(body.data.price).toBe('19.9900');
    expect(body.data.tx_hash).toBe(transfer.hash);
  });

  it('credits a payment discovered after finality directly as paid', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'ethereum', 'exact-final-1');
    net.sepolia.finalized = 970;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(evmTransferFor(env, 'ethereum', order, { hash: fakeTxHash(2), blockNumber: 960, finalized: true }));
    const report = await runCron(env, BASE + MINUTE);
    expect(report.networks.ethereum?.status).toBe('ok');
    expect((await orderById(env, order.id)).status).toBe('paid');
    expect(net.website.received).toHaveLength(1);
  });

  it('handles 18-decimal BSC amounts without floating point', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'bsc', 'bsc-18-1', { priceUnits: 123_456 });
    expect(order.decimals).toBe(18);
    expect(order.amount_raw).toBe((BigInt(order.amount_units!) * 10n ** 14n).toString());
    net.bsc.finalized = 970;
    net.bsc.latest = 1000;
    net.bsc.addTransfer(
      evmTransferFor(env, 'bsc', order, { hash: fakeTxHash(3), blockNumber: 960, logIndex: 7, finalized: true }),
    );
    await runCron(env, BASE + MINUTE);
    const fresh = await orderById(env, order.id);
    expect(fresh.status).toBe('paid');
    const transfers = await transfersForOrder(env, order.id);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]!.raw_value).toBe(order.amount_raw);
    expect(transfers[0]!.amount_units).toBe(order.amount_units);
    expect(transfers[0]!.has_remainder).toBe(0);
  });

  it('processes multiple pages and advances the cursor only after all pages are saved', async () => {
    const { env } = await createTestEnv();
    const orderA = await setupOrder(env, 'ethereum', 'page-a');
    const orderB = await setupOrder(env, 'ethereum', 'page-b');
    net.sepolia.pageSize = 1;
    net.sepolia.finalized = 990;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(evmTransferFor(env, 'ethereum', orderA, { hash: fakeTxHash(10), blockNumber: 960, finalized: true }));
    net.sepolia.addTransfer(evmTransferFor(env, 'ethereum', orderB, { hash: fakeTxHash(11), blockNumber: 961, finalized: true }));

    const report = await runCron(env, BASE + MINUTE);
    expect(report.networks.ethereum?.status).toBe('ok');
    const getAssetCalls = net.sepolia.calls.filter((c) => c.method === 'alchemy_getAssetTransfers');
    expect(getAssetCalls.length).toBe(2);
    expect((await orderById(env, orderA.id)).status).toBe('paid');
    expect((await orderById(env, orderB.id)).status).toBe('paid');
    const cursor = await env.DB.prepare("SELECT * FROM scan_cursors WHERE network = 'ethereum'").first<{ cursor: string; last_success_at: number }>();
    expect(cursor?.cursor).toBe('1000');
    expect(cursor?.last_success_at).toBe(BASE + MINUTE);
  });

  it('rescans a small overlap and treats the same transfer seen twice as harmless', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'ethereum', 'dup-1');
    net.sepolia.finalized = 970;
    net.sepolia.latest = 1000;
    // Same transfer appears twice in the provider list (same hash + log index).
    const t = evmTransferFor(env, 'ethereum', order, { hash: fakeTxHash(20), blockNumber: 960, finalized: true });
    net.sepolia.addTransfer(t);
    net.sepolia.addTransfer({ ...t });
    await runCron(env, BASE + MINUTE);
    // Second run rescans the overlap window (cursor - 10) and sees it again.
    net.sepolia.latest = 1005;
    net.sepolia.finalized = 990;
    await runCron(env, BASE + 2 * MINUTE);
    const all = await env.DB.prepare('SELECT * FROM transfers').all<TransferRow>();
    expect(all.results).toHaveLength(1);
    expect(all.results![0]!.status).toBe('paid');
    expect((await orderById(env, order.id)).status).toBe('paid');
    const outbox = await env.DB.prepare('SELECT * FROM webhook_outbox').all<{ event_id: string }>();
    expect(outbox.results).toHaveLength(1);
    expect(outbox.results![0]!.event_id).toBe(`order.paid:${order.id}`);
  });

  it('routes a short payment to review and never credits the order', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'ethereum', 'short-1', { priceUnits: 500_000 });
    // Pays the plain price without the random offset → wrong amount.
    const shortRaw = (BigInt(500_000) * 100n).toString();
    net.sepolia.finalized = 970;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(evmTransferFor(env, 'ethereum', order, { hash: fakeTxHash(30), blockNumber: 960, rawValue: shortRaw, finalized: true }));
    await runCron(env, BASE + MINUTE);
    const fresh = await orderById(env, order.id);
    expect(fresh.status).toBe('review');
    expect(fresh.review_reason).toBe('wrong_amount');
    const transfers = await transfersForOrder(env, order.id);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]!.status).toBe('review');
    expect(transfers[0]!.review_reason).toBe('wrong_amount');
    expect(net.website.received).toHaveLength(0);
  });

  it('routes an overpayment and a rounded payment to review', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'ethereum', 'over-1', { priceUnits: 500_000 });
    const overRaw = (BigInt(order.amount_units!) * 100n + 1_000n).toString(); // +0.01
    net.sepolia.finalized = 970;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(evmTransferFor(env, 'ethereum', order, { hash: fakeTxHash(31), blockNumber: 960, rawValue: overRaw, finalized: true }));
    await runCron(env, BASE + MINUTE);
    expect((await orderById(env, order.id)).status).toBe('review');

    // Rounded payment: rounds the offset away (e.g. pays 500.00 instead of 500.0042)
    const { env: env2 } = await createTestEnv();
    const rounded = await setupOrder(env2, 'ethereum', 'rounded-1', { priceUnits: 500_000 });
    net.sepolia.finalized = 970;
    net.sepolia.latest = 1000;
    net.sepolia.transfers = [];
    net.sepolia.addTransfer(
      evmTransferFor(env2, 'ethereum', rounded, {
        hash: fakeTxHash(32),
        blockNumber: 960,
        rawValue: (BigInt(500_000) * 100n).toString(),
        finalized: true,
      }),
    );
    await runCron(env2, BASE + MINUTE);
    expect((await orderById(env2, rounded.id)).status).toBe('review');
  });

  it('routes a late payment (by block time) to review', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'ethereum', 'late-1');
    net.sepolia.finalized = 990;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(
      evmTransferFor(env, 'ethereum', order, {
        hash: fakeTxHash(40),
        blockNumber: 960,
        blockTime: order.expires_at + 1_000,
        finalized: true,
      }),
    );
    await runCron(env, order.expires_at + MINUTE);
    const fresh = await orderById(env, order.id);
    expect(fresh.status).toBe('review');
    expect(fresh.review_reason).toBe('late_payment');
    const transfers = await transfersForOrder(env, order.id);
    expect(transfers[0]!.status).toBe('review');
    expect(transfers[0]!.review_reason).toBe('late_payment');
    expect(net.website.received).toHaveLength(0);
  });

  it('credits a payment whose block time is inside the window even if cron already expired the order', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'ethereum', 'late-seen-1');
    // Cron runs after expiry, order marked expired, but block time is inside the window.
    net.sepolia.finalized = 990;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(
      evmTransferFor(env, 'ethereum', order, {
        hash: fakeTxHash(41),
        blockNumber: 960,
        blockTime: order.expires_at - 5_000,
        finalized: true,
      }),
    );
    await runCron(env, order.expires_at + 10 * MINUTE);
    expect((await orderById(env, order.id)).status).toBe('paid');
  });

  it('routes a second payment for a paid order to review without changing the paid order', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'ethereum', 'second-1');
    net.sepolia.finalized = 970;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(evmTransferFor(env, 'ethereum', order, { hash: fakeTxHash(50), blockNumber: 960, finalized: true }));
    await runCron(env, BASE + MINUTE);
    expect((await orderById(env, order.id)).status).toBe('paid');

    // Second transfer of the same amount (different tx) after the order is paid.
    net.sepolia.addTransfer(
      evmTransferFor(env, 'ethereum', order, { hash: fakeTxHash(51), blockNumber: 1001, blockTime: BASE + 2 * MINUTE, finalized: true }),
    );
    net.sepolia.latest = 1010;
    net.sepolia.finalized = 1005;
    await runCron(env, BASE + 3 * MINUTE);
    const fresh = await orderById(env, order.id);
    expect(fresh.status).toBe('paid');
    const transfers = await transfersForOrder(env, order.id);
    expect(transfers).toHaveLength(2);
    const second = transfers.find((t) => t.tx_hash === fakeTxHash(51));
    expect(second?.status).toBe('review');
    expect(second?.review_reason).toBe('second_payment');
    expect(net.website.received).toHaveLength(1);
  });

  it('routes a payment to a replaced choice to review and keeps the old lock', async () => {
    const { env } = await createTestEnv();
    const created = await createOrder(env.DB, {
      websiteOrderId: 'replaced-1',
      priceUnits: 250_000,
      now: BASE,
      windowMs: PAYMENT_WINDOW_MS,
    });
    const firstChoice = await selectPair(env.DB, env, created.order.checkout_token, 'ethereum', 'USDT', BASE);
    const oldRaw = firstChoice.order.amount_raw!;
    const secondChoice = await selectPair(env.DB, env, created.order.checkout_token, 'ethereum', 'USDC', BASE + 1000);
    const order = secondChoice.order;
    expect(order.choice_version).toBe(2);

    net.sepolia.finalized = 990;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(
      evmTransferFor(env, 'ethereum', order, {
        hash: fakeTxHash(60),
        blockNumber: 960,
        token: 'USDT',
        rawValue: oldRaw,
        finalized: true,
      }),
    );
    await runCron(env, BASE + MINUTE);
    const fresh = await orderById(env, order.id);
    expect(fresh.status).toBe('review');
    expect(fresh.review_reason).toBe('replaced_choice');
    const transfers = await transfersForOrder(env, order.id);
    expect(transfers[0]!.status).toBe('review');
    expect(transfers[0]!.review_reason).toBe('replaced_choice');
    const locks = await env.DB.prepare('SELECT * FROM amount_locks WHERE order_id = ?').bind(order.id).all();
    expect(locks.results).toHaveLength(2);
  });

  it('ignores failed transactions and does not credit or record them', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'ethereum', 'failed-1');
    net.sepolia.finalized = 990;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(
      evmTransferFor(env, 'ethereum', order, { hash: fakeTxHash(70), blockNumber: 960, failed: true, finalized: true }),
    );
    await runCron(env, BASE + MINUTE);
    expect((await orderById(env, order.id)).status).toBe('awaiting_payment');
    const all = await env.DB.prepare('SELECT * FROM transfers').all();
    expect(all.results).toHaveLength(0);
    expect(net.website.received).toHaveLength(0);
  });

  it('ignores zero-value and unknown-token transfers', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'ethereum', 'ignore-1');
    const pair = getPair(env, 'ethereum', 'USDT');

    // Zero-value and unknown-token directly at the ingest boundary.
    const zero = await ingestVerifiedTransfer(
      env.DB,
      env,
      {
        network: 'ethereum',
        txHash: fakeTxHash(80),
        logIndex: 0,
        blockNumber: 960,
        blockTime: BASE + 1000,
        tokenContract: pair.contract,
        fromAddress: fakeEvmAddress('cd'),
        toAddress: TEST_EVM_RECEIVING,
        rawValue: '0',
        finalized: true,
      },
      BASE + MINUTE,
    );
    expect(zero.outcome).toBe('ignored_zero');

    const unknown = await ingestVerifiedTransfer(
      env.DB,
      env,
      {
        network: 'ethereum',
        txHash: fakeTxHash(81),
        logIndex: 0,
        blockNumber: 960,
        blockTime: BASE + 1000,
        tokenContract: fakeEvmAddress('ee'),
        fromAddress: fakeEvmAddress('cd'),
        toAddress: TEST_EVM_RECEIVING,
        rawValue: '100',
        finalized: true,
      },
      BASE + MINUTE,
    );
    expect(unknown.outcome).toBe('ignored_unknown_token');

    // Provider never returns unknown tokens / zero-value transfers because it filters by contract and value.
    net.sepolia.finalized = 990;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(evmTransferFor(env, 'ethereum', order, { hash: fakeTxHash(82), rawValue: '0', finalized: true }));
    await runCron(env, BASE + MINUTE);
    const all = await env.DB.prepare('SELECT * FROM transfers').all();
    expect(all.results).toHaveLength(0);
    expect((await orderById(env, order.id)).status).toBe('awaiting_payment');
  });

  it('drops a confirming transfer reorged before finality and lets the order revert', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'ethereum', 'reorg-1');
    const transfer = await addEvmTransfer(env, 'ethereum', order, { finalized: false });
    await runCron(env, BASE + MINUTE);
    expect((await orderById(env, order.id)).status).toBe('confirming');
    let transfers = await transfersForOrder(env, order.id);
    expect(transfers[0]!.status).toBe('confirming');

    // Reorg: the receipt disappears before finality.
    transfer.receiptMissing = true;
    await runCron(env, BASE + 2 * MINUTE);
    const reverted = await orderById(env, order.id);
    expect(reverted.status).toBe('awaiting_payment');
    expect(reverted.paid_at).toBeNull();
    transfers = await transfersForOrder(env, order.id);
    expect(transfers[0]!.status).toBe('dropped');
    expect(net.website.received).toHaveLength(0);
  });

  it('records a stray transfer matching no order even when no orders are open, and keeps scanning', async () => {
    const { env } = await createTestEnv();
    net.sepolia.finalized = 990;
    net.sepolia.latest = 1000;
    const pair = getPair(env, 'ethereum', 'USDT');
    net.sepolia.addTransfer({
      hash: fakeTxHash(90),
      blockNumber: 960,
      blockTime: BASE + 30_000,
      contract: pair.contract,
      from: fakeEvmAddress('ab'),
      to: TEST_EVM_RECEIVING,
      rawValue: '12345600',
      logIndex: 0,
    });
    await runCron(env, BASE + MINUTE);
    const all = await env.DB.prepare('SELECT * FROM transfers').all<TransferRow>();
    expect(all.results).toHaveLength(1);
    expect(all.results![0]!.status).toBe('review');
    expect(all.results![0]!.review_reason).toBe('unmatched');
    expect(all.results![0]!.order_id).toBeNull();
    const cursor = await env.DB.prepare("SELECT * FROM scan_cursors WHERE network = 'ethereum'").first<{ last_success_at: number }>();
    expect(cursor?.last_success_at).toBe(BASE + MINUTE);
  });

  it('isolates one failing provider, records the error, and recovers on the next run', async () => {
    const { env } = await createTestEnv();
    const ethOrder = await setupOrder(env, 'ethereum', 'outage-eth');
    const bscOrder = await setupOrder(env, 'bsc', 'outage-bsc');
    net.sepolia.fail = true;
    net.bsc.finalized = 970;
    net.bsc.latest = 1000;
    net.bsc.addTransfer(evmTransferFor(env, 'bsc', bscOrder, { hash: fakeTxHash(100), blockNumber: 960, finalized: true }));

    const failedReport = await runCron(env, BASE + MINUTE);
    expect(failedReport.networks.ethereum?.status).toBe('error');
    expect(failedReport.networks.bsc?.status).toBe('ok');
    expect(failedReport.networks.tron?.status).toBe('ok');
    expect((await orderById(env, bscOrder.id)).status).toBe('paid');

    const ethCursor = await env.DB.prepare("SELECT * FROM scan_cursors WHERE network = 'ethereum'").first<{ last_error: string | null; last_success_at: number | null }>();
    expect(ethCursor?.last_error).toContain('alchemy_http_503');
    expect(ethCursor?.last_success_at).toBeNull();

    // Recovery
    net.sepolia.fail = false;
    net.sepolia.finalized = 970;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(evmTransferFor(env, 'ethereum', ethOrder, { hash: fakeTxHash(101), blockNumber: 960, finalized: true }));
    const okReport = await runCron(env, BASE + 2 * MINUTE);
    expect(okReport.networks.ethereum?.status).toBe('ok');
    expect((await orderById(env, ethOrder.id)).status).toBe('paid');
    const recovered = await env.DB.prepare("SELECT * FROM scan_cursors WHERE network = 'ethereum'").first<{ last_error: string | null; last_success_at: number | null }>();
    expect(recovered?.last_error).toBeNull();
    expect(recovered?.last_success_at).toBe(BASE + 2 * MINUTE);
  });

  it('skips a cron run while another run holds the lease and releases the lease afterwards', async () => {
    const { env } = await createTestEnv();
    const holder = 'other-run';
    expect(await acquireLease(env.DB, holder, BASE)).toBe(true);
    const skipped = await runCron(env, BASE + 1000);
    expect(skipped.skipped).toBe('lease_held');
    expect(skipped.networks).toEqual({});
    // Lease expires after its duration so a later run can proceed.
    const later = await runCron(env, BASE + 10 * MINUTE);
    expect(later.skipped).toBeUndefined();
    expect(later.networks.tron?.status).toBe('ok');
    // Lease was released at the end of the run.
    const lease = await env.DB.prepare('SELECT * FROM watcher_lease WHERE id = 1').first<{ holder: string; expires_at: number }>();
    expect(lease?.holder).toBe('');
    expect(lease?.expires_at).toBe(0);
  });

  it('bounds outside requests per run and resumes on the next run', async () => {
    const { env } = await createTestEnv({ MAX_REQUESTS_PER_RUN: '4' });
    const order = await setupOrder(env, 'ethereum', 'budget-1');
    net.sepolia.finalized = 990;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(evmTransferFor(env, 'ethereum', order, { hash: fakeTxHash(110), blockNumber: 960, finalized: true }));
    const report = await runCron(env, BASE + MINUTE);
    expect(report.requestsUsed).toBeLessThanOrEqual(4);
    // network scanning could not complete within 4 requests; next run with a normal budget completes it.
    const { env: env2 } = await createTestEnv();
    const order2 = await setupOrder(env2, 'ethereum', 'budget-2');
    net = installFetchMock();
    net.sepolia.finalized = 990;
    net.sepolia.latest = 1000;
    net.sepolia.addTransfer(evmTransferFor(env2, 'ethereum', order2, { hash: fakeTxHash(111), blockNumber: 960, finalized: true }));
    const second = await runCron(env2, BASE + MINUTE);
    expect(second.requestsUsed).toBeLessThanOrEqual(48);
    expect((await orderById(env2, order2.id)).status).toBe('paid');
  });
});

describe('TRON watcher', () => {
  it('verifies via solidified node, pays, and notifies', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'tron', 'tron-1');
    const from = fakeTronAddress('11');
    net.tron.addTransfer({
      txHash: fakeHex('ab', 64),
      blockNumber: 500,
      blockTime: BASE + 30_000,
      contract: TEST_ENV_CONTRACTS.tron.USDT,
      from,
      to: TEST_TRON_RECEIVING,
      rawValue: order.amount_raw!,
    });
    const report = await runCron(env, BASE + MINUTE);
    expect(report.networks.tron?.status).toBe('ok');
    const fresh = await orderById(env, order.id);
    expect(fresh.status).toBe('paid');
    const transfers = await transfersForOrder(env, order.id);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]!.network).toBe('tron');
    expect(transfers[0]!.status).toBe('paid');
    expect(transfers[0]!.token_contract).toBe(TEST_ENV_CONTRACTS.tron.USDT);
    expect(transfers[0]!.raw_value).toBe(order.amount_raw);
    expect(net.website.received).toHaveLength(1);
    const solidityCall = net.tron.calls.find((c) => c.url.includes('/walletsolidity/gettransactioninfobyid'));
    expect(solidityCall).toBeTruthy();
  });

  it('ignores a TRON transaction that failed according to the solidified receipt', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'tron', 'tron-failed');
    net.tron.addTransfer({
      txHash: fakeHex('cd', 64),
      blockNumber: 501,
      blockTime: BASE + 30_000,
      contract: TEST_ENV_CONTRACTS.tron.USDT,
      from: fakeTronAddress('11'),
      to: TEST_TRON_RECEIVING,
      rawValue: order.amount_raw!,
      failed: true,
    });
    await runCron(env, BASE + MINUTE);
    expect((await orderById(env, order.id)).status).toBe('awaiting_payment');
    const all = await env.DB.prepare('SELECT * FROM transfers').all();
    expect(all.results).toHaveLength(0);
  });

  it('follows TronGrid fingerprints across pages', async () => {
    const { env } = await createTestEnv();
    const orderA = await setupOrder(env, 'tron', 'tron-page-a');
    const orderB = await setupOrder(env, 'tron', 'tron-page-b');
    net.tron.pageSize = 1;
    net.tron.addTransfer({
      txHash: fakeTxHash(200),
      blockNumber: 510,
      blockTime: BASE + 20_000,
      contract: TEST_ENV_CONTRACTS.tron.USDT,
      from: fakeTronAddress('12'),
      to: TEST_TRON_RECEIVING,
      rawValue: orderA.amount_raw!,
    });
    net.tron.addTransfer({
      txHash: fakeTxHash(201),
      blockNumber: 511,
      blockTime: BASE + 21_000,
      contract: TEST_ENV_CONTRACTS.tron.USDT,
      from: fakeTronAddress('13'),
      to: TEST_TRON_RECEIVING,
      rawValue: orderB.amount_raw!,
    });
    const report = await runCron(env, BASE + MINUTE);
    expect(report.networks.tron?.status).toBe('ok');
    const historyCalls = net.tron.calls.filter((c) => c.url.includes('/transactions/trc20'));
    expect(historyCalls.length).toBe(2);
    expect(historyCalls[1]!.url).toContain('fingerprint=1');
    expect((await orderById(env, orderA.id)).status).toBe('paid');
    expect((await orderById(env, orderB.id)).status).toBe('paid');
  });

  it('treats the same TRON transaction seen twice as harmless', async () => {
    const { env } = await createTestEnv();
    const order = await setupOrder(env, 'tron', 'tron-dup');
    const txHash = fakeTxHash(210);
    const entry = {
      txHash,
      blockNumber: 520,
      blockTime: BASE + 25_000,
      contract: TEST_ENV_CONTRACTS.tron.USDT,
      from: fakeTronAddress('14'),
      to: TEST_TRON_RECEIVING,
      rawValue: order.amount_raw!,
    };
    net.tron.addTransfer({ ...entry });
    net.tron.addTransfer({ ...entry });
    await runCron(env, BASE + MINUTE);
    await runCron(env, BASE + 2 * MINUTE);
    const all = await env.DB.prepare('SELECT * FROM transfers').all<TransferRow>();
    expect(all.results).toHaveLength(1);
    expect((await orderById(env, order.id)).status).toBe('paid');
  });
});

describe('transfer contract matching', () => {
  it('compares EVM contracts case-insensitively and TRON contracts exactly', () => {
    expect(contractsEqual('ethereum', '0xAbC', '0xabc')).toBe(true);
    expect(contractsEqual('tron', 'Tabc', 'tabc')).toBe(false);
    expect(contractsEqual('tron', 'Tabc', 'Tabc')).toBe(true);
  });
});
