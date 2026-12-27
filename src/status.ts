// Single source of truth for order statuses and allowed transitions.

export const ORDER_STATUSES = ['created', 'awaiting_payment', 'confirming', 'paid', 'expired', 'review'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Fields that a transition may update alongside the status. Column names are whitelisted. */
export type OrderPatch = {
  network?: string | null;
  token?: string | null;
  token_contract?: string | null;
  decimals?: number | null;
  amount_units?: number | null;
  amount_raw?: string | null;
  choice_version?: number;
  review_reason?: string | null;
  chosen_at?: number | null;
  paid_at?: number | null;
  updated_at?: number;
};

const PATCH_COLUMNS = new Set<keyof OrderPatch>([
  'network',
  'token',
  'token_contract',
  'decimals',
  'amount_units',
  'amount_raw',
  'choice_version',
  'review_reason',
  'chosen_at',
  'paid_at',
  'updated_at',
]);

export const ALLOWED_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  created: ['awaiting_payment', 'expired'],
  awaiting_payment: ['confirming', 'paid', 'expired', 'review'],
  confirming: ['paid', 'awaiting_payment', 'expired', 'review'],
  expired: ['confirming', 'paid', 'review'],
  paid: [],
  review: ['paid', 'expired'],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export class TransitionError extends Error {
  constructor(
    public readonly orderId: number,
    public readonly from: OrderStatus | readonly OrderStatus[],
    public readonly to: OrderStatus,
  ) {
    super(`Illegal or lost order transition to ${to}`);
    this.name = 'TransitionError';
  }
}

/**
 * Atomically moves an order from one of the allowed `from` statuses to `to`.
 * Uses a conditional UPDATE so concurrent transitions cannot both succeed.
 * Throws TransitionError if the transition is not allowed or the row changed.
 */
export async function transitionOrder(
  db: D1Database,
  orderId: number,
  from: OrderStatus | readonly OrderStatus[],
  to: OrderStatus,
  patch: OrderPatch = {},
): Promise<void> {
  const fromList = Array.isArray(from) ? (from as readonly OrderStatus[]) : [from as OrderStatus];
  for (const f of fromList) {
    if (!canTransition(f, to)) throw new TransitionError(orderId, from, to);
  }
  const sets: string[] = ['status = ?'];
  const values: unknown[] = [to];
  for (const [key, value] of Object.entries(patch)) {
    if (!PATCH_COLUMNS.has(key as keyof OrderPatch)) {
      throw new Error(`Disallowed patch column: ${key}`);
    }
    sets.push(`${key} = ?`);
    values.push(value ?? null);
  }
  const placeholders = fromList.map(() => '?').join(', ');
  const result = await db
    .prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ? AND status IN (${placeholders})`)
    .bind(...values, orderId, ...fromList)
    .run();
  if (!result.success || result.meta.changes !== 1) {
    const current = await db.prepare('SELECT status FROM orders WHERE id = ?').bind(orderId).first<{ status: OrderStatus }>();
    throw new TransitionError(orderId, current?.status ?? from, to);
  }
}

// Transfer statuses and transitions.
export const TRANSFER_STATUSES = ['confirming', 'paid', 'review', 'dropped', 'resolved'] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

export const ALLOWED_TRANSFER_TRANSITIONS: Readonly<Record<TransferStatus, readonly TransferStatus[]>> = {
  confirming: ['paid', 'review', 'dropped'],
  paid: [],
  review: ['resolved', 'paid'],
  dropped: ['confirming', 'paid', 'review'],
  resolved: [],
};
