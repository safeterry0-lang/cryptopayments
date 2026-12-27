import { getPairs, type EnvBindings, type Network, type Pair, type Token } from './config';
import { parseRawAmount, rawToUnits } from './money';
import { getOrderById, type OrderRow } from './orders';
import { TransitionError, transitionOrder, type OrderStatus, type TransferStatus } from './status';
import { enqueueOrderPaidWebhook } from './webhook';

export type TransferRow = {
  id: number;
  network: Network;
  tx_hash: string;
  log_index: number;
  block_number: number;
  block_time: number;
  token_contract: string;
  token: Token | null;
  from_address: string | null;
  to_address: string;
  raw_value: string;
  amount_units: number;
  has_remainder: number;
  status: TransferStatus;
  order_id: number | null;
  review_reason: string | null;
  resolved_action: string | null;
  resolved_note: string | null;
  seen_at: number;
  updated_at: number;
};

export type VerifiedTransfer = {
  network: Network;
  txHash: string;
  logIndex: number;
  blockNumber: number;
  blockTime: number;
  tokenContract: string;
  fromAddress: string | null;
  toAddress: string;
  rawValue: string; // decimal integer string
  finalized: boolean;
};

export type IngestOutcome =
  | 'ignored_unknown_token'
  | 'ignored_zero'
  | 'duplicate'
  | 'promoted'
  | 'credited_confirming'
  | 'credited_paid'
  | 'review';

export type IngestResult = {
  outcome: IngestOutcome;
  transferId?: number;
  orderId?: number;
  reviewReason?: string;
};

export const REVIEW_REASONS = {
  wrongAmount: 'wrong_amount',
  latePayment: 'late_payment',
  replacedChoice: 'replaced_choice',
  secondPayment: 'second_payment',
  unmatched: 'unmatched',
} as const;

export function contractsEqual(network: Network, a: string, b: string): boolean {
  return network === 'tron' ? a === b : a.toLowerCase() === b.toLowerCase();
}

export async function findTransferByKey(
  db: D1Database,
  network: Network,
  txHash: string,
  logIndex: number,
): Promise<TransferRow | null> {
  return db
    .prepare('SELECT * FROM transfers WHERE network = ? AND tx_hash = ? AND log_index = ?')
    .bind(network, txHash, logIndex)
    .first<TransferRow>();
}

/** Cheap rescan filter: a transfer we already recorded (other than a dropped reorg) for this tx. */
export async function isAlreadyRecorded(
  db: D1Database,
  network: Network,
  txHash: string,
  pair: Pair,
  rawValue: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT id FROM transfers
       WHERE network = ? AND tx_hash = ? AND token_contract = ? AND raw_value = ?
         AND status IN ('confirming', 'paid', 'review', 'resolved')
       LIMIT 1`,
    )
    .bind(network, txHash, pair.contract, rawValue)
    .first<{ id: number }>();
  return row !== null;
}

type InsertTransferInput = {
  network: Network;
  txHash: string;
  logIndex: number;
  blockNumber: number;
  blockTime: number;
  contract: string;
  token: Token;
  fromAddress: string | null;
  toAddress: string;
  rawValue: string;
  amountUnits: number;
  hasRemainder: boolean;
  status: TransferStatus;
  orderId: number | null;
  reviewReason: string | null;
  now: number;
};

async function insertTransfer(db: D1Database, input: InsertTransferInput): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO transfers
        (network, tx_hash, log_index, block_number, block_time, token_contract, token, from_address, to_address,
         raw_value, amount_units, has_remainder, status, order_id, review_reason, seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.network,
      input.txHash,
      input.logIndex,
      input.blockNumber,
      input.blockTime,
      input.contract,
      input.token,
      input.fromAddress,
      input.toAddress,
      input.rawValue,
      input.amountUnits,
      input.hasRemainder ? 1 : 0,
      input.status,
      input.orderId,
      input.reviewReason,
      input.now,
      input.now,
    )
    .run();
  if (!result.success) throw new Error('insert_transfer_failed');
  return Number(result.meta.last_row_id);
}

async function transitionToReview(
  db: D1Database,
  order: OrderRow,
  reason: string,
  now: number,
): Promise<void> {
  if (order.status === 'awaiting_payment' || order.status === 'expired' || order.status === 'created') {
    const from: OrderStatus[] = [order.status];
    try {
      await transitionOrder(db, order.id, from, 'review', { review_reason: reason, updated_at: now });
    } catch (error) {
      if (!(error instanceof TransitionError)) throw error;
    }
  }
}

async function hasCreditTransfer(db: D1Database, orderId: number): Promise<TransferRow | null> {
  return db
    .prepare("SELECT * FROM transfers WHERE order_id = ? AND status IN ('confirming', 'paid') LIMIT 1")
    .bind(orderId)
    .first<TransferRow>();
}

export async function promoteTransferToPaid(
  db: D1Database,
  env: EnvBindings,
  transfer: TransferRow,
  now: number,
): Promise<boolean> {
  const updated = await db
    .prepare("UPDATE transfers SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'confirming'")
    .bind(now, transfer.id)
    .run();
  if (!updated.success || updated.meta.changes !== 1) return false;
  const paidTransfer: TransferRow = { ...transfer, status: 'paid', updated_at: now };
  if (paidTransfer.order_id === null) return true;
  let order = await getOrderById(db, paidTransfer.order_id);
  if (!order) return true;
  if (order.status === 'confirming') {
    try {
      await transitionOrder(db, order.id, 'confirming', 'paid', { paid_at: now, updated_at: now });
    } catch (error) {
      if (!(error instanceof TransitionError)) throw error;
    }
    order = await getOrderById(db, order.id);
  }
  if (order && order.status === 'paid') {
    await enqueueOrderPaidWebhook(db, order, paidTransfer, now);
  }
  return true;
}

/** A confirming transfer disappeared or became invalid before finality (reorg). */
export async function dropConfirmingTransfer(db: D1Database, transfer: TransferRow, now: number): Promise<boolean> {
  const updated = await db
    .prepare("UPDATE transfers SET status = 'dropped', updated_at = ? WHERE id = ? AND status = 'confirming'")
    .bind(now, transfer.id)
    .run();
  if (!updated.success || updated.meta.changes !== 1) return false;
  if (transfer.order_id === null) return true;
  const order = await getOrderById(db, transfer.order_id);
  if (!order || order.status !== 'confirming') return true;
  const target: OrderStatus = now <= order.expires_at ? 'awaiting_payment' : 'expired';
  try {
    await transitionOrder(db, order.id, 'confirming', target, { updated_at: now });
  } catch (error) {
    if (!(error instanceof TransitionError)) throw error;
  }
  return true;
}

/**
 * Records a verified (and, for EVM, finalized-or-not) incoming transfer and matches it
 * against orders. Never credits an ambiguous, wrong, late, duplicate or replaced payment.
 */
export async function ingestVerifiedTransfer(
  db: D1Database,
  env: EnvBindings,
  t: VerifiedTransfer,
  now: number,
): Promise<IngestResult> {
  const pair = getPairs(env).find(
    (p) => p.network === t.network && contractsEqual(t.network, p.contract, t.tokenContract),
  );
  if (!pair) return { outcome: 'ignored_unknown_token' };
  const raw = parseRawAmount(t.rawValue);
  if (raw === null || raw <= 0n) return { outcome: 'ignored_zero' };
  const rawValue = raw.toString();
  const { units: amountUnits, exact } = rawToUnits(raw, pair.decimals);
  const hasRemainder = !exact;

  // Duplicate on (network, tx hash, log index) is harmless.
  const existing = await findTransferByKey(db, t.network, t.txHash, t.logIndex);
  if (existing) {
    if (existing.status === 'dropped') {
      await db.prepare("DELETE FROM transfers WHERE id = ? AND status = 'dropped'").bind(existing.id).run();
    } else {
      if (existing.status === 'confirming' && t.finalized) {
        await promoteTransferToPaid(db, env, existing, now);
        return { outcome: 'promoted', transferId: existing.id, orderId: existing.order_id ?? undefined };
      }
      return { outcome: 'duplicate', transferId: existing.id, orderId: existing.order_id ?? undefined };
    }
  }

  const base = {
    network: t.network,
    txHash: t.txHash,
    logIndex: t.logIndex,
    blockNumber: t.blockNumber,
    blockTime: t.blockTime,
    contract: pair.contract,
    token: pair.token,
    fromAddress: t.fromAddress,
    toAddress: t.toAddress,
    rawValue,
    amountUnits,
    hasRemainder,
    now,
  };

  const insertReview = async (
    orderId: number | null,
    reason: string,
    order: OrderRow | null,
  ): Promise<IngestResult> => {
    if (order) await transitionToReview(db, order, reason, now);
    try {
      const id = await insertTransfer(db, {
        ...base,
        status: 'review',
        orderId,
        reviewReason: reason,
      });
      return { outcome: 'review', transferId: id, orderId: orderId ?? undefined, reviewReason: reason };
    } catch (error) {
      const raced = await findTransferByKey(db, t.network, t.txHash, t.logIndex);
      if (raced) return { outcome: 'duplicate', transferId: raced.id, orderId: raced.order_id ?? undefined };
      throw error;
    }
  };

  // 1. Exact match against an open/expired order's active choice.
  const candidates = await db
    .prepare(
      `SELECT * FROM orders
       WHERE network = ? AND token = ? AND amount_raw = ? AND choice_version > 0
         AND status IN ('awaiting_payment', 'expired')
       ORDER BY created_at DESC`,
    )
    .bind(pair.network, pair.token, rawValue)
    .all<OrderRow>();
  const candidateRows = candidates.results ?? [];
  const eligible = candidateRows.filter(
    (o) => t.blockTime >= o.created_at - 60_000 && t.blockTime <= o.expires_at,
  );
  if (eligible.length > 0) {
    const order = eligible[0]!;
    const priorCredit = await hasCreditTransfer(db, order.id);
    if (priorCredit) {
      return insertReview(order.id, REVIEW_REASONS.secondPayment, null);
    }
    const status: TransferStatus = t.finalized ? 'paid' : 'confirming';
    let transferId: number;
    try {
      transferId = await insertTransfer(db, {
        ...base,
        status,
        orderId: order.id,
        reviewReason: null,
      });
    } catch (error) {
      const raced = await findTransferByKey(db, t.network, t.txHash, t.logIndex);
      if (raced) return { outcome: 'duplicate', transferId: raced.id, orderId: raced.order_id ?? undefined };
      // Unique credit index: another transfer already credited this order.
      const credit = await hasCreditTransfer(db, order.id);
      if (credit) return insertReview(order.id, REVIEW_REASONS.secondPayment, null);
      throw error;
    }
    const patch = status === 'paid' ? { paid_at: now, updated_at: now } : { updated_at: now };
    try {
      await transitionOrder(db, order.id, order.status, status, patch);
    } catch (error) {
      if (error instanceof TransitionError) {
        // Order changed concurrently (e.g. expired by cron) — retry from its current status.
        const latest = await getOrderById(db, order.id);
        if (latest && (latest.status === 'awaiting_payment' || latest.status === 'expired')) {
          await transitionOrder(db, latest.id, latest.status, status, patch);
        } else {
          await db.prepare('DELETE FROM transfers WHERE id = ?').bind(transferId).run();
          return { outcome: 'duplicate', orderId: order.id };
        }
      } else {
        throw error;
      }
    }
    if (status === 'paid') {
      const paidOrder = await getOrderById(db, order.id);
      const transfer = await db.prepare('SELECT * FROM transfers WHERE id = ?').bind(transferId).first<TransferRow>();
      if (paidOrder && transfer) await enqueueOrderPaidWebhook(db, paidOrder, transfer, now);
    }
    return {
      outcome: status === 'paid' ? 'credited_paid' : 'credited_confirming',
      transferId,
      orderId: order.id,
    };
  }
  // Exact match exists only outside the payment window → late payment for that order.
  if (candidateRows.length > 0) {
    const order = candidateRows[0]!;
    return insertReview(order.id, REVIEW_REASONS.latePayment, order);
  }

  // 2. Second payment for an order that already has a credit on the same active choice.
  const credited = await db
    .prepare(
      `SELECT * FROM orders
       WHERE network = ? AND token = ? AND amount_raw = ? AND status IN ('confirming', 'paid')
       LIMIT 1`,
    )
    .bind(pair.network, pair.token, rawValue)
    .first<OrderRow>();
  if (credited) {
    return insertReview(credited.id, REVIEW_REASONS.secondPayment, null);
  }

  // 3. Payment to a replaced choice (a retained lock from an older choice version).
  if (!hasRemainder) {
    const replaced = await db
      .prepare(
        `SELECT l.order_id AS order_id
         FROM amount_locks l
         JOIN orders o ON o.id = l.order_id
         WHERE l.network = ? AND l.token = ? AND l.amount_units = ?
           AND l.retained_until > ? AND l.choice_version < o.choice_version
         ORDER BY l.choice_version DESC
         LIMIT 1`,
      )
      .bind(pair.network, pair.token, amountUnits, now)
      .first<{ order_id: number }>();
    if (replaced) {
      const order = await getOrderById(db, replaced.order_id);
      if (order) {
        return insertReview(order.id, REVIEW_REASONS.replacedChoice, order);
      }
    }
  }

  // 4. Wrong amount: exactly one open order on this coin/network within its payment window.
  const openOrders = await db
    .prepare(
      `SELECT * FROM orders
       WHERE network = ? AND token = ? AND choice_version > 0
         AND status IN ('awaiting_payment', 'expired')`,
    )
    .bind(pair.network, pair.token)
    .all<OrderRow>();
  const inWindow = (openOrders.results ?? []).filter(
    (o) => t.blockTime >= o.created_at - 60_000 && t.blockTime <= o.expires_at,
  );
  if (inWindow.length === 1) {
    const order = inWindow[0]!;
    return insertReview(order.id, REVIEW_REASONS.wrongAmount, order);
  }

  // 5. Matches no order: record as unmatched review item.
  return insertReview(null, REVIEW_REASONS.unmatched, null);
}

export type TransferListOptions = { status?: TransferStatus; limit?: number; offset?: number };

export async function listTransfers(db: D1Database, options: TransferListOptions = {}): Promise<TransferRow[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const offset = Math.max(options.offset ?? 0, 0);
  if (options.status) {
    const rows = await db
      .prepare('SELECT * FROM transfers WHERE status = ? ORDER BY id DESC LIMIT ? OFFSET ?')
      .bind(options.status, limit, offset)
      .all<TransferRow>();
    return rows.results ?? [];
  }
  const rows = await db.prepare('SELECT * FROM transfers ORDER BY id DESC LIMIT ? OFFSET ?').bind(limit, offset).all<TransferRow>();
  return rows.results ?? [];
}
