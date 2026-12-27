import { BudgetExceededError, budgetedFetch, type Budget } from './budget';
import type { EnvBindings } from './config';
import { hmacSha256Hex } from './crypto';
import { formatUnits4 } from './money';
import type { OrderRow } from './orders';
import type { TransferRow } from './transfers';

export const WEBHOOK_MAX_ATTEMPTS = 8;
// Increasing delays between delivery attempts: 1m, 5m, 15m, 1h, 3h, 6h, 12h.
export const WEBHOOK_RETRY_DELAYS_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  3 * 60 * 60_000,
  6 * 60 * 60_000,
  12 * 60 * 60_000,
];

export type WebhookOutboxRow = {
  id: number;
  event_id: string;
  event_type: string;
  order_id: number;
  payload: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  next_attempt_at: number;
  last_attempt_at: number | null;
  last_error: string | null;
  created_at: number;
  delivered_at: number | null;
};

/** Signs `timestamp + "." + rawBody` with HMAC-SHA256 (hex). */
export async function signWebhook(secret: string, timestampSeconds: number, rawBody: string): Promise<string> {
  return hmacSha256Hex(secret, `${timestampSeconds}.${rawBody}`);
}

export function orderPaidEventId(orderId: number): string {
  return `order.paid:${orderId}`;
}

export function buildOrderPaidPayload(order: OrderRow, transfer: TransferRow, now: number): string {
  const eventId = orderPaidEventId(order.id);
  return JSON.stringify({
    id: eventId,
    type: 'order.paid',
    created_at: now,
    data: {
      order_id: order.website_order_id,
      price: formatUnits4(order.price_units),
      price_units: order.price_units,
      amount: formatUnits4(order.amount_units ?? 0),
      amount_units: order.amount_units ?? 0,
      network: order.network,
      token: order.token,
      tx_hash: transfer.tx_hash,
      paid_at: order.paid_at,
    },
  });
}

/** Adds a paid-order notification to the outbox. Stable event ID makes this idempotent. */
export async function enqueueOrderPaidWebhook(
  db: D1Database,
  order: OrderRow,
  transfer: TransferRow,
  now: number,
): Promise<void> {
  const eventId = orderPaidEventId(order.id);
  const payload = buildOrderPaidPayload(order, transfer, now);
  await db
    .prepare(
      `INSERT INTO webhook_outbox (event_id, event_type, order_id, payload, status, attempts, next_attempt_at, created_at)
       VALUES (?, 'order.paid', ?, ?, 'pending', 0, ?, ?)
       ON CONFLICT (event_id) DO NOTHING`,
    )
    .bind(eventId, order.id, payload, now, now)
    .run();
}

export type WebhookDeliveryReport = { attempted: number; delivered: number; retried: number; failed: number; skipped: string | null };

/** Attempts to deliver due outbox events. Each attempt is bounded by the budget. */
export async function deliverOutbox(
  env: EnvBindings,
  now: number,
  budget: Budget,
): Promise<WebhookDeliveryReport> {
  const report: WebhookDeliveryReport = { attempted: 0, delivered: 0, retried: 0, failed: 0, skipped: null };
  const url = env.WEBSITE_WEBHOOK_URL?.trim();
  const secret = env.WEBHOOK_SIGNING_SECRET?.trim();
  if (!url || !secret) {
    report.skipped = 'webhook_not_configured';
    return report;
  }
  const due = await env.DB
    .prepare(
      `SELECT * FROM webhook_outbox
       WHERE status = 'pending' AND next_attempt_at <= ?
       ORDER BY id ASC LIMIT 10`,
    )
    .bind(now)
    .all<WebhookOutboxRow>();
  const rows = due.results ?? [];
  for (const row of rows) {
    if (budget.remaining() <= 0) break;
    report.attempted++;
    const timestamp = Math.floor(now / 1000);
    const signature = await signWebhook(secret, timestamp, row.payload);
    let errorText: string | null = null;
    let ok = false;
    try {
      const response = await budgetedFetch(budget, url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'stablecoin-checkout-webhook/0.1',
          'x-webhook-event-id': row.event_id,
          'x-webhook-event-type': row.event_type,
          'x-webhook-timestamp': String(timestamp),
          'x-webhook-signature': signature,
        },
        body: row.payload,
      });
      ok = response.status >= 200 && response.status < 300;
      if (!ok) errorText = `HTTP ${response.status}`;
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        report.attempted--;
        break;
      }
      errorText = error instanceof Error ? error.message.slice(0, 200) : 'network_error';
    }
    const attempts = row.attempts + 1;
    if (ok) {
      await env.DB
        .prepare(
          `UPDATE webhook_outbox
           SET status = 'delivered', attempts = ?, last_attempt_at = ?, delivered_at = ?, last_error = NULL
           WHERE id = ? AND status = 'pending'`,
        )
        .bind(attempts, now, now, row.id)
        .run();
      report.delivered++;
    } else if (attempts >= WEBHOOK_MAX_ATTEMPTS) {
      await env.DB
        .prepare(
          `UPDATE webhook_outbox
           SET status = 'failed', attempts = ?, last_attempt_at = ?, last_error = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .bind(attempts, now, errorText, row.id)
        .run();
      report.failed++;
    } else {
      const delay = WEBHOOK_RETRY_DELAYS_MS[Math.min(attempts - 1, WEBHOOK_RETRY_DELAYS_MS.length - 1)]!;
      await env.DB
        .prepare(
          `UPDATE webhook_outbox
           SET attempts = ?, last_attempt_at = ?, next_attempt_at = ?, last_error = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .bind(attempts, now, now + delay, errorText, row.id)
        .run();
      report.retried++;
    }
  }
  return report;
}
