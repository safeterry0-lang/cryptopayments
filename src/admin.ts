import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { EnvBindings } from './config';
import type { OrderRow } from './orders';
import type { TransferRow } from './transfers';
import type { WebhookOutboxRow } from './webhook';

export type AdminIdentity = { subject: string; email: string | null };

const jwksCache = new Map<string, JWTVerifyGetKey>();

function teamOrigin(domain: string): string {
  let value = domain.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  return value;
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

/**
 * Verifies the Cloudflare Access JWT (Cf-Access-Jwt-Assertion header or
 * CF_Authorization cookie) inside the Worker. Returns null when admin is not
 * configured or the token is missing/invalid.
 */
export async function verifyAdminRequest(request: Request, env: EnvBindings): Promise<AdminIdentity | null> {
  const domain = env.ACCESS_TEAM_DOMAIN?.trim();
  const aud = env.ACCESS_POLICY_AUD?.trim();
  if (!domain || !aud) return null;
  const token =
    request.headers.get('cf-access-jwt-assertion')?.trim() ?? getCookie(request, 'CF_Authorization');
  if (!token) return null;
  const origin = teamOrigin(domain);
  let jwks = jwksCache.get(origin);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${origin}/cdn-cgi/access/certs`));
    jwksCache.set(origin, jwks);
  }
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: origin,
      audience: aud,
      clockTolerance: 5,
    });
    const email = typeof payload.email === 'string' ? payload.email : null;
    const subject = typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : email ?? 'unknown';
    return { subject, email };
  } catch {
    return null;
  }
}

export function adminConfigured(env: EnvBindings): boolean {
  return Boolean(env.ACCESS_TEAM_DOMAIN?.trim() && env.ACCESS_POLICY_AUD?.trim());
}

export type CursorRow = {
  network: string;
  cursor: string | null;
  last_success_at: number | null;
  last_error: string | null;
  last_attempt_at: number | null;
  updated_at: number;
};

export type AuditRow = {
  id: number;
  at: number;
  actor: string;
  action: string;
  entity_type: string;
  entity_id: string;
  details: string | null;
};

export type AdminOverview = {
  server_now: number;
  orders: OrderRow[];
  review_transfers: TransferRow[];
  watcher: {
    cursors: CursorRow[];
    lease: { holder: string; expires_at: number; acquired_at: number } | null;
  };
  webhooks: { pending: number; failed: number; recent: WebhookOutboxRow[] };
  audit: AuditRow[];
};

export async function getAdminOverview(db: D1Database, now: number): Promise<AdminOverview> {
  const orders = await db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 100').all<OrderRow>();
  const reviewTransfers = await db
    .prepare("SELECT * FROM transfers WHERE status = 'review' ORDER BY id DESC LIMIT 100")
    .all<TransferRow>();
  const cursors = await db.prepare('SELECT * FROM scan_cursors ORDER BY network').all<CursorRow>();
  const lease = await db
    .prepare('SELECT holder, expires_at, acquired_at FROM watcher_lease WHERE id = 1')
    .first<{ holder: string; expires_at: number; acquired_at: number }>();
  const pending = await db
    .prepare("SELECT COUNT(*) AS c FROM webhook_outbox WHERE status = 'pending'")
    .first<{ c: number }>();
  const failed = await db
    .prepare("SELECT COUNT(*) AS c FROM webhook_outbox WHERE status = 'failed'")
    .first<{ c: number }>();
  const recentWebhooks = await db
    .prepare('SELECT * FROM webhook_outbox ORDER BY id DESC LIMIT 20')
    .all<WebhookOutboxRow>();
  const audit = await db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 50').all<AuditRow>();
  return {
    server_now: now,
    orders: orders.results ?? [],
    review_transfers: reviewTransfers.results ?? [],
    watcher: { cursors: cursors.results ?? [], lease: lease ?? null },
    webhooks: {
      pending: pending?.c ?? 0,
      failed: failed?.c ?? 0,
      recent: recentWebhooks.results ?? [],
    },
    audit: audit.results ?? [],
  };
}

export async function writeAudit(
  db: D1Database,
  entry: { at: number; actor: string; action: string; entityType: string; entityId: string; details?: unknown },
): Promise<void> {
  await db
    .prepare('INSERT INTO audit_log (at, actor, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(
      entry.at,
      entry.actor,
      entry.action,
      entry.entityType,
      entry.entityId,
      entry.details === undefined ? null : JSON.stringify(entry.details),
    )
    .run();
}

/** Exposed for tests: clears the JWKS cache. */
export function clearJwksCache(): void {
  jwksCache.clear();
}
