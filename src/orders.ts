import {
  LOCK_RETENTION_MS,
  OFFSET_MAX_UNITS,
  OFFSET_MIN_UNITS,
  getPairs,
  type EnvBindings,
  type Network,
  type Pair,
  type Token,
} from './config';
import { unitsToRaw } from './money';
import { getReceivingAddress } from './address';
import type { OrderStatus } from './status';

export type OrderRow = {
  id: number;
  website_order_id: string;
  checkout_token: string;
  price_units: number;
  status: OrderStatus;
  network: Network | null;
  token: Token | null;
  token_contract: string | null;
  decimals: number | null;
  amount_units: number | null;
  amount_raw: string | null;
  choice_version: number;
  review_reason: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  chosen_at: number | null;
  paid_at: number | null;
};

export type LockRow = {
  network: Network;
  token: Token;
  amount_units: number;
  order_id: number;
  choice_version: number;
  created_at: number;
  expires_at: number;
  retained_until: number;
};

export class OrderError extends Error {
  constructor(
    public readonly code: string,
    public readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = 'OrderError';
  }
}

const WEBSITE_ORDER_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function randomHex(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function randomInt(maxExclusive: number): number {
  if (maxExclusive <= 1) return 0;
  // Rejection sampling for an unbiased random integer in [0, maxExclusive).
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    const v = buf[0]!;
    if (v < limit) return v % maxExclusive;
  }
}

export async function getOrderById(db: D1Database, id: number): Promise<OrderRow | null> {
  return db.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first<OrderRow>();
}

export async function getOrderByToken(db: D1Database, checkoutToken: string): Promise<OrderRow | null> {
  return db.prepare('SELECT * FROM orders WHERE checkout_token = ?').bind(checkoutToken).first<OrderRow>();
}

export type CreateOrderResult = { order: OrderRow; created: boolean };

/**
 * Creates an order idempotently on the website's own order ID.
 * Same ID + same price returns the existing order; same ID + different price is rejected.
 */
export async function createOrder(
  db: D1Database,
  input: { websiteOrderId: string; priceUnits: number; now: number; windowMs: number },
): Promise<CreateOrderResult> {
  if (typeof input.websiteOrderId !== 'string' || !WEBSITE_ORDER_ID.test(input.websiteOrderId)) {
    throw new OrderError('invalid_order_id', 400, 'order_id must be 1-128 characters of letters, digits, dot, colon, dash or underscore.');
  }
  if (!Number.isSafeInteger(input.priceUnits) || input.priceUnits <= 0) {
    throw new OrderError('invalid_price', 400, 'price must be a positive amount.');
  }
  const existing = await db
    .prepare('SELECT * FROM orders WHERE website_order_id = ?')
    .bind(input.websiteOrderId)
    .first<OrderRow>();
  if (existing) {
    if (existing.price_units !== input.priceUnits) {
      throw new OrderError('order_id_conflict', 409, 'An order with this order_id already exists with a different price.');
    }
    return { order: existing, created: false };
  }
  const checkoutToken = randomHex(24);
  const expiresAt = input.now + input.windowMs;
  try {
    const result = await db
      .prepare(
        `INSERT INTO orders (website_order_id, checkout_token, price_units, status, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, 'created', ?, ?, ?)`,
      )
      .bind(input.websiteOrderId, checkoutToken, input.priceUnits, input.now, input.now, expiresAt)
      .run();
    if (!result.success) throw new OrderError('storage_error', 500, 'Could not create order.');
    const order = await getOrderById(db, Number(result.meta.last_row_id));
    if (!order) throw new OrderError('storage_error', 500, 'Could not load created order.');
    return { order, created: true };
  } catch (error) {
    // Concurrent creation with the same website order ID: re-read and apply idempotency.
    if (error instanceof OrderError) throw error;
    const raced = await db
      .prepare('SELECT * FROM orders WHERE website_order_id = ?')
      .bind(input.websiteOrderId)
      .first<OrderRow>();
    if (raced) {
      if (raced.price_units !== input.priceUnits) {
        throw new OrderError('order_id_conflict', 409, 'An order with this order_id already exists with a different price.');
      }
      return { order: raced, created: false };
    }
    throw new OrderError('storage_error', 500, 'Could not create order.');
  }
}

export type SelectPairResult = { order: OrderRow; pair: Pair; changed: boolean };

/**
 * Selects (or switches) the active coin/network for an order and reserves a unique
 * payment amount via the amount_locks primary key. Old locks are kept.
 */
export async function selectPair(
  db: D1Database,
  env: EnvBindings,
  checkoutToken: string,
  network: Network,
  token: Token,
  now: number,
): Promise<SelectPairResult> {
  const pair = getPairs(env).find((p) => p.network === network && p.token === token);
  if (!pair) throw new OrderError('unknown_pair', 400, 'That coin and network is not available.');
  if (!getReceivingAddress(env, network)) {
    throw new OrderError('unavailable', 503, 'Payments are temporarily unavailable.');
  }
  const order = await getOrderByToken(db, checkoutToken);
  if (!order) throw new OrderError('not_found', 404, 'Order not found.');
  if (order.status !== 'created' && order.status !== 'awaiting_payment') {
    throw new OrderError('order_not_editable', 409, 'This order can no longer change its coin or network.');
  }
  if (now > order.expires_at) {
    throw new OrderError('order_expired', 410, 'This payment window has expired.');
  }
  if (order.network === network && order.token === token && order.choice_version > 0) {
    return { order, pair, changed: false };
  }

  const minAmount = order.price_units + OFFSET_MIN_UNITS;
  const maxAmount = order.price_units + OFFSET_MAX_UNITS;
  const retainedUntil = order.expires_at + LOCK_RETENTION_MS;
  const newVersion = order.choice_version + 1;

  for (let attempt = 0; attempt < 8; attempt++) {
    const usedRows = await db
      .prepare(
        `SELECT amount_units FROM amount_locks
         WHERE network = ? AND token = ? AND retained_until > ? AND amount_units BETWEEN ? AND ?`,
      )
      .bind(network, token, now, minAmount, maxAmount)
      .all<{ amount_units: number }>();
    const used = new Set((usedRows.results ?? []).map((r) => r.amount_units));
    const free: number[] = [];
    for (let amount = minAmount; amount <= maxAmount; amount++) {
      if (!used.has(amount)) free.push(amount);
    }
    if (free.length === 0) {
      throw new OrderError(
        'no_amount_available',
        409,
        'No payment amount is currently available for this coin and network. Please choose another coin or network.',
      );
    }
    const amountUnits = free[randomInt(free.length)]!;
    const amountRaw = unitsToRaw(amountUnits, pair.decimals);
    const inserted = await db
      .prepare(
        `INSERT INTO amount_locks (network, token, amount_units, order_id, choice_version, created_at, expires_at, retained_until)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (network, token, amount_units) DO NOTHING`,
      )
      .bind(network, token, amountUnits, order.id, newVersion, now, order.expires_at, retainedUntil)
      .run();
    if (!inserted.success || inserted.meta.changes !== 1) {
      continue; // lost a race for this amount; try another free offset
    }
    const updated = await db
      .prepare(
        `UPDATE orders
         SET status = 'awaiting_payment', network = ?, token = ?, token_contract = ?, decimals = ?,
             amount_units = ?, amount_raw = ?, choice_version = ?, chosen_at = ?, updated_at = ?
         WHERE id = ? AND choice_version = ? AND status IN ('created', 'awaiting_payment') AND expires_at >= ?`,
      )
      .bind(
        network,
        token,
        pair.contract,
        pair.decimals,
        amountUnits,
        amountRaw,
        newVersion,
        now,
        now,
        order.id,
        order.choice_version,
        now,
      )
      .run();
    if (!updated.success || updated.meta.changes !== 1) {
      // Lost a concurrent update (or order expired/changed): undo the reservation we just made.
      await db
        .prepare('DELETE FROM amount_locks WHERE network = ? AND token = ? AND amount_units = ? AND order_id = ? AND choice_version = ?')
        .bind(network, token, amountUnits, order.id, newVersion)
        .run();
      const latest = await getOrderById(db, order.id);
      if (latest && (latest.status === 'created' || latest.status === 'awaiting_payment') && now <= latest.expires_at) {
        throw new OrderError('choice_conflict', 409, 'The selection changed at the same time. Please try again.');
      }
      throw new OrderError('order_not_editable', 409, 'This order can no longer change its coin or network.');
    }
    const fresh = await getOrderById(db, order.id);
    if (!fresh) throw new OrderError('storage_error', 500, 'Could not load order.');
    return { order: fresh, pair, changed: true };
  }
  throw new OrderError('no_amount_available', 409, 'No payment amount is currently available for this coin and network. Please choose another.');
}

/** Marks open orders past their payment window as expired. */
export async function expireOrders(db: D1Database, now: number): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE orders SET status = 'expired', updated_at = ?
       WHERE status IN ('created', 'awaiting_payment') AND expires_at < ?`,
    )
    .bind(now, now)
    .run();
  return result.success ? result.meta.changes : 0;
}

/** Removes amount locks that are past their 24-hour post-expiry retention. */
export async function cleanupLocks(db: D1Database, now: number): Promise<number> {
  const result = await db.prepare('DELETE FROM amount_locks WHERE retained_until < ?').bind(now).run();
  return result.success ? result.meta.changes : 0;
}
