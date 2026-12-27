export type RateLimitResult = { allowed: boolean; retryAfterSeconds: number };

/**
 * Fixed-window rate limiter backed by D1 so it works across Worker isolates.
 * Throws on storage errors (callers should fail closed with a generic 503).
 */
export async function checkRateLimit(
  db: D1Database,
  key: string,
  limit: number,
  windowMs: number,
  now: number,
): Promise<RateLimitResult> {
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start + ? <= ? THEN 1 ELSE rate_limits.count + 1 END,
         window_start = CASE WHEN rate_limits.window_start + ? <= ? THEN ? ELSE rate_limits.window_start END
       RETURNING count, window_start`,
    )
    .bind(key, now, windowMs, now, windowMs, now, now)
    .first<{ count: number; window_start: number }>();
  if (!row) return { allowed: true, retryAfterSeconds: 0 };
  if (row.count <= limit) return { allowed: true, retryAfterSeconds: 0 };
  const retryAfterMs = Math.max(0, row.window_start + windowMs - now);
  return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
}
