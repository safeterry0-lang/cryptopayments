import { BudgetExceededError, budgetedFetch, type Budget } from './budget';
import type { EnvBindings } from './config';

export const ALERT_COOLDOWN_MS = 30 * 60_000;

export type AlertInput = {
  key: string;
  type: string;
  message: string;
  cooldownMs?: number;
  data?: Record<string, unknown>;
};

type AlertRow = { key: string; last_sent_at: number; last_message: string | null };

/**
 * Sends an alert to ALERT_WEBHOOK_URL at most once per cooldown window per key.
 * Returns true when an alert was actually sent.
 */
export async function sendAlert(
  env: EnvBindings,
  budget: Budget,
  now: number,
  input: AlertInput,
): Promise<boolean> {
  const url = env.ALERT_WEBHOOK_URL?.trim();
  if (!url) return false;
  const cooldown = input.cooldownMs ?? ALERT_COOLDOWN_MS;
  const existing = await env.DB
    .prepare('SELECT * FROM alerts WHERE key = ?')
    .bind(input.key)
    .first<AlertRow>();
  if (existing && now - existing.last_sent_at < cooldown) return false;
  if (budget.remaining() <= 0) return false;
  try {
    await budgetedFetch(budget, url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'stablecoin-checkout-alerts/0.1' },
      body: JSON.stringify({
        type: input.type,
        key: input.key,
        message: input.message,
        at: now,
        ...(input.data ? { data: input.data } : {}),
      }),
    });
  } catch (error) {
    if (error instanceof BudgetExceededError) return false;
    return false;
  }
  await env.DB
    .prepare(
      `INSERT INTO alerts (key, last_sent_at, last_message) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET last_sent_at = excluded.last_sent_at, last_message = excluded.last_message`,
    )
    .bind(input.key, now, input.message)
    .run();
  return true;
}

export type AlertReport = { sent: number };

/**
 * Evaluates alert conditions after scanning and delivery:
 * - a network has not scanned successfully for ALERT_STALE_MINUTES
 * - a webhook notification keeps failing
 * - a review item has not been alerted yet
 */
export async function evaluateAlerts(
  env: EnvBindings,
  budget: Budget,
  now: number,
): Promise<AlertReport> {
  let sent = 0;
  const staleMinutes = Math.max(1, Number.parseInt(env.ALERT_STALE_MINUTES ?? '10', 10) || 10);
  const staleMs = staleMinutes * 60_000;

  // 1. Stale networks.
  const cursors = await env.DB.prepare('SELECT network, last_success_at, last_error FROM scan_cursors').all<{
    network: string;
    last_success_at: number | null;
    last_error: string | null;
  }>();
  const seen = new Set<string>();
  for (const row of cursors.results ?? []) {
    seen.add(row.network);
    const last = row.last_success_at ?? 0;
    if (now - last > staleMs) {
      const ok = await sendAlert(env, budget, now, {
        key: `stale_network:${row.network}`,
        type: 'network_stale',
        message: `Network ${row.network} has not scanned successfully in the last ${staleMinutes} minutes.`,
        data: { network: row.network, last_success_at: row.last_success_at, last_error: row.last_error },
      });
      if (ok) sent++;
    }
  }
  for (const network of ['tron', 'bsc', 'ethereum']) {
    if (seen.has(network)) continue;
    // No cursor row at all yet: the network has never scanned.
    const ok = await sendAlert(env, budget, now, {
      key: `stale_network:${network}`,
      type: 'network_stale',
      message: `Network ${network} has never scanned successfully.`,
      data: { network },
    });
    if (ok) sent++;
  }

  // 2. Failing webhook notifications (repeated failures or permanently failed).
  const badWebhooks = await env.DB
    .prepare(
      `SELECT id, event_id, attempts, status, last_error FROM webhook_outbox
       WHERE status = 'failed' OR (status = 'pending' AND attempts >= 3)`,
    )
    .all<{ id: number; event_id: string; attempts: number; status: string; last_error: string | null }>();
  for (const row of badWebhooks.results ?? []) {
    const ok = await sendAlert(env, budget, now, {
      key: `webhook_failing:${row.id}`,
      type: 'webhook_failing',
      message: `Webhook notification ${row.event_id} is failing (${row.status}, ${row.attempts} attempts).`,
      data: row,
    });
    if (ok) sent++;
  }

  // 3. Items that entered review and have not been alerted yet.
  const reviews = await env.DB
    .prepare(
      `SELECT t.id, t.order_id, t.network, t.token, t.tx_hash, t.review_reason, t.raw_value, t.amount_units
       FROM transfers t
       LEFT JOIN alerts a ON a.key = ('review:transfer:' || t.id)
       WHERE t.status = 'review' AND a.key IS NULL
       ORDER BY t.id ASC LIMIT 20`,
    )
    .all<{
      id: number;
      order_id: number | null;
      network: string;
      token: string | null;
      tx_hash: string;
      review_reason: string | null;
      raw_value: string;
      amount_units: number;
    }>();
  for (const row of reviews.results ?? []) {
    const ok = await sendAlert(env, budget, now, {
      key: `review:transfer:${row.id}`,
      type: 'review_item',
      message: `A transfer entered review (${row.review_reason ?? 'unknown'}) on ${row.network}.`,
      cooldownMs: 0,
      data: row,
    });
    if (ok) sent++;
  }

  return { sent };
}
