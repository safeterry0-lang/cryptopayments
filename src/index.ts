import { Hono, type Context } from 'hono';
import {
  NETWORK_LABELS,
  PAYMENT_WINDOW_MS,
  getPairs,
  type EnvBindings,
  type Network,
  type Pair,
  type Token,
} from './config';
import { getReceivingAddress, validateReceivingAddresses } from './address';
import { getAdminOverview, adminConfigured, verifyAdminRequest, writeAudit, type AdminIdentity } from './admin';
import { constantTimeEqual } from './crypto';
import { AmountParseError, formatUnits4, parseUsdToUnits } from './money';
import {
  OrderError,
  createOrder,
  getOrderById,
  getOrderByToken,
  selectPair,
  type OrderRow,
} from './orders';
import { checkRateLimit } from './ratelimit';
import { TransitionError, transitionOrder } from './status';
import type { TransferRow } from './transfers';
import { enqueueOrderPaidWebhook } from './webhook';
import { runCron } from './watcher';

export type AppEnv = {
  Bindings: EnvBindings;
  Variables: { admin: AdminIdentity };
};

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export const CHECKOUT_WARNINGS: readonly string[] = [
  'The amount received must match exactly.',
  'Add any exchange or network fee on top so the full amount arrives.',
  'Use only the selected network and token. Funds sent another way may be lost.',
];

class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

function errorResponse(c: Context<AppEnv>, status: number, code: string, message: string, headers?: Record<string, string>) {
  return c.json({ error: { code, message } }, status as 400, headers);
}

function clientIp(c: Context<AppEnv>): string {
  return c.req.header('cf-connecting-ip')?.trim() || 'unknown';
}

async function enforceRateLimit(
  c: Context<AppEnv>,
  key: string,
  limit: number,
  windowMs: number,
): Promise<Response | null> {
  try {
    const result = await checkRateLimit(c.env.DB, key, limit, windowMs, Date.now());
    if (result.allowed) return null;
    return errorResponse(c, 429, 'rate_limited', 'Too many requests. Please try again shortly.', {
      'retry-after': String(result.retryAfterSeconds),
    });
  } catch {
    return errorResponse(c, 503, 'unavailable', 'Service temporarily unavailable.');
  }
}

function publicPair(pair: Pair): { network: Network; token: Token; label: string; network_label: string } {
  return {
    network: pair.network,
    token: pair.token,
    label: pair.label,
    network_label: NETWORK_LABELS[pair.network],
  };
}

export type CheckoutChoiceView = {
  network: Network;
  token: Token;
  label: string;
  network_label: string;
  amount: string;
  amount_units: number;
  address: string | null;
};

export type CheckoutView = {
  token: string;
  status: OrderRow['status'];
  price: string;
  price_units: number;
  created_at: number;
  expires_at: number;
  server_now: number;
  editable: boolean;
  choice: CheckoutChoiceView | null;
  pairs: ReturnType<typeof publicPair>[];
  warnings: readonly string[];
};

export function buildCheckoutView(env: EnvBindings, order: OrderRow, now: number): CheckoutView {
  const configured = getPairs(env);
  let choice: CheckoutChoiceView | null = null;
  if (order.network && order.token && order.amount_units !== null && order.choice_version > 0) {
    const pair = configured.find((p) => p.network === order.network && p.token === order.token);
    const address = getReceivingAddress(env, order.network);
    choice = {
      network: order.network,
      token: order.token,
      label: pair?.label ?? `${order.token} on ${NETWORK_LABELS[order.network]}`,
      network_label: NETWORK_LABELS[order.network],
      amount: formatUnits4(order.amount_units),
      amount_units: order.amount_units,
      address,
    };
  }
  return {
    token: order.checkout_token,
    status: order.status,
    price: formatUnits4(order.price_units),
    price_units: order.price_units,
    created_at: order.created_at,
    expires_at: order.expires_at,
    server_now: now,
    editable: order.status === 'created' || order.status === 'awaiting_payment',
    choice,
    pairs: configured.map(publicPair),
    warnings: CHECKOUT_WARNINGS,
  };
}

function serveAsset(c: Context<AppEnv>, path: string): Promise<Response> {
  const url = new URL(path, c.req.url).toString();
  return c.env.ASSETS.fetch(new Request(url, { method: 'GET' }));
}

function apiKeyFromRequest(request: Request): string | null {
  const auth = request.headers.get('authorization');
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const direct = request.headers.get('x-api-key');
  return direct ? direct.trim() : null;
}

function mapOrderError(c: Context<AppEnv>, error: OrderError): Response {
  return errorResponse(c, error.httpStatus, error.code, error.message);
}

export function createApp() {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    await next();
    const res = c.res;
    const headers = new Headers(res.headers);
    headers.set('Content-Security-Policy', CSP);
    headers.set('X-Frame-Options', 'DENY');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('Cache-Control', headers.get('Cache-Control') ?? 'no-store');
    c.res = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  });

  app.get('/healthz', (c) => c.json({ ok: true, service: 'stablecoin-checkout' }));

  // ----- Website server API: create order (authenticated with API key) -----
  app.post('/api/orders', async (c) => {
    const limited = await enforceRateLimit(c, `orders_create:${clientIp(c)}`, 300, 60_000);
    if (limited) return limited;
    const expectedKey = c.env.WEBSITE_API_KEY?.trim();
    const providedKey = apiKeyFromRequest(c.req.raw);
    if (!expectedKey) return errorResponse(c, 503, 'unavailable', 'Order creation is not configured.');
    if (!providedKey || !constantTimeEqual(providedKey, expectedKey)) {
      return errorResponse(c, 401, 'unauthorized', 'Unauthorized.');
    }
    if (!validateReceivingAddresses(c.env)) {
      return errorResponse(c, 503, 'unavailable', 'Order creation is temporarily unavailable.');
    }
    if (getPairs(c.env).length === 0) {
      return errorResponse(c, 503, 'unavailable', 'No payment coins are configured.');
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return errorResponse(c, 400, 'invalid_json', 'Request body must be valid JSON.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return errorResponse(c, 400, 'invalid_request', 'Request body must be a JSON object.');
    }
    const { order_id: orderId, price } = body as { order_id?: unknown; price?: unknown };
    if (typeof orderId !== 'string') {
      return errorResponse(c, 400, 'invalid_request', 'order_id must be a string.');
    }
    if (typeof price !== 'string') {
      return errorResponse(c, 400, 'invalid_request', 'price must be a decimal string such as "19.99".');
    }
    let priceUnits: number;
    try {
      priceUnits = parseUsdToUnits(price);
    } catch (error) {
      if (error instanceof AmountParseError) {
        return errorResponse(c, 400, 'invalid_price', error.message);
      }
      throw error;
    }
    const now = Date.now();
    try {
      const { order, created } = await createOrder(c.env.DB, {
        websiteOrderId: orderId,
        priceUnits,
        now,
        windowMs: PAYMENT_WINDOW_MS,
      });
      const checkoutUrl = new URL(`/checkout/${order.checkout_token}`, c.req.url).toString();
      return c.json(
        {
          order_id: order.website_order_id,
          status: order.status,
          price: formatUnits4(order.price_units),
          price_units: order.price_units,
          checkout_url: checkoutUrl,
          expires_at: order.expires_at,
        },
        created ? 201 : 200,
      );
    } catch (error) {
      if (error instanceof OrderError) return mapOrderError(c, error);
      throw error;
    }
  });

  // ----- Public checkout API -----
  app.get('/api/checkout/:token', async (c) => {
    const limited = await enforceRateLimit(c, `checkout_get:${clientIp(c)}`, 180, 60_000);
    if (limited) return limited;
    const token = c.req.param('token');
    if (!/^[a-f0-9]{32,64}$/.test(token)) {
      return errorResponse(c, 404, 'not_found', 'Order not found.');
    }
    const order = await getOrderByToken(c.env.DB, token);
    if (!order) return errorResponse(c, 404, 'not_found', 'Order not found.');
    return c.json(buildCheckoutView(c.env, order, Date.now()));
  });

  app.post('/api/checkout/:token/choice', async (c) => {
    const ipLimited = await enforceRateLimit(c, `checkout_choice:${clientIp(c)}`, 30, 60_000);
    if (ipLimited) return ipLimited;
    const token = c.req.param('token');
    if (!/^[a-f0-9]{32,64}$/.test(token)) {
      return errorResponse(c, 404, 'not_found', 'Order not found.');
    }
    const tokenLimited = await enforceRateLimit(c, `checkout_choice_token:${token}`, 20, 60_000);
    if (tokenLimited) return tokenLimited;
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return errorResponse(c, 400, 'invalid_json', 'Request body must be valid JSON.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return errorResponse(c, 400, 'invalid_request', 'Request body must be a JSON object.');
    }
    const { network, token: tokenSymbol } = body as { network?: unknown; token?: unknown };
    if (typeof network !== 'string' || typeof tokenSymbol !== 'string') {
      return errorResponse(c, 400, 'invalid_request', 'network and token are required.');
    }
    if (!/^[a-z]+$/.test(network) || !/^[A-Z]+$/.test(tokenSymbol)) {
      return errorResponse(c, 400, 'unknown_pair', 'That coin and network is not available.');
    }
    try {
      const { order } = await selectPair(
        c.env.DB,
        c.env,
        token,
        network as Network,
        tokenSymbol as Token,
        Date.now(),
      );
      return c.json(buildCheckoutView(c.env, order, Date.now()));
    } catch (error) {
      if (error instanceof OrderError) return mapOrderError(c, error);
      throw error;
    }
  });

  // ----- HTML pages (static assets, wrapped with security headers) -----
  app.get('/checkout/:token', async (c) => {
    if (!/^[a-f0-9]{32,64}$/.test(c.req.param('token'))) {
      return c.text('Not found', 404);
    }
    return serveAsset(c, '/checkout.html');
  });

  app.get('/admin', async (c) => serveAsset(c, '/admin.html'));

  // ----- Admin API (Cloudflare Access JWT verified by the Worker) -----
  app.use('/api/admin/*', async (c, next) => {
    if (!adminConfigured(c.env)) {
      return errorResponse(c, 503, 'admin_disabled', 'Admin is not configured.');
    }
    const identity = await verifyAdminRequest(c.req.raw, c.env);
    if (!identity) return errorResponse(c, 401, 'unauthorized', 'Unauthorized.');
    c.set('admin', identity);
    await next();
  });

  app.get('/api/admin/overview', async (c) => {
    const overview = await getAdminOverview(c.env.DB, Date.now());
    return c.json(overview);
  });

  app.post('/api/admin/orders/:id/notes', async (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isSafeInteger(id) || id <= 0) return errorResponse(c, 400, 'invalid_request', 'Invalid order id.');
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return errorResponse(c, 400, 'invalid_json', 'Request body must be valid JSON.');
    }
    const note = (body as { note?: unknown } | null)?.note;
    if (typeof note !== 'string' || note.trim().length === 0 || note.length > 2000) {
      return errorResponse(c, 400, 'invalid_request', 'note must be a non-empty string of at most 2000 characters.');
    }
    const order = await getOrderById(c.env.DB, id);
    if (!order) return errorResponse(c, 404, 'not_found', 'Order not found.');
    const admin = c.get('admin');
    await writeAudit(c.env.DB, {
      at: Date.now(),
      actor: admin.email ?? admin.subject,
      action: 'note',
      entityType: 'order',
      entityId: String(id),
      details: { note: note.trim() },
    });
    return c.json({ ok: true }, 201);
  });

  app.post('/api/admin/orders/:id/resolve', async (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isSafeInteger(id) || id <= 0) return errorResponse(c, 400, 'invalid_request', 'Invalid order id.');
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return errorResponse(c, 400, 'invalid_json', 'Request body must be valid JSON.');
    }
    const { outcome, note } = (body ?? {}) as { outcome?: unknown; note?: unknown };
    if (outcome !== 'paid' && outcome !== 'expired') {
      return errorResponse(c, 400, 'invalid_request', "outcome must be 'paid' or 'expired'.");
    }
    if (note !== undefined && (typeof note !== 'string' || note.length > 2000)) {
      return errorResponse(c, 400, 'invalid_request', 'note must be a string of at most 2000 characters.');
    }
    const db = c.env.DB;
    const now = Date.now();
    const order = await getOrderById(db, id);
    if (!order) return errorResponse(c, 404, 'not_found', 'Order not found.');
    if (order.status !== 'review') {
      return errorResponse(c, 409, 'not_in_review', 'Only orders in review can be resolved.');
    }
    const admin = c.get('admin');
    const actor = admin.email ?? admin.subject;
    const noteText = typeof note === 'string' ? note.trim() : null;
    try {
      await transitionOrder(
        db,
        id,
        'review',
        outcome,
        outcome === 'paid' ? { paid_at: now, updated_at: now } : { updated_at: now },
      );
    } catch (error) {
      if (error instanceof TransitionError) {
        return errorResponse(c, 409, 'conflict', 'The order changed while resolving it. Reload and try again.');
      }
      throw error;
    }
    await db
      .prepare(
        `UPDATE transfers SET status = 'resolved', resolved_action = ?, resolved_note = ?, updated_at = ?
         WHERE order_id = ? AND status = 'review'`,
      )
      .bind(outcome === 'paid' ? 'order_marked_paid' : 'order_marked_expired', noteText, now, id)
      .run();
    if (outcome === 'paid') {
      const updated = await getOrderById(db, id);
      const transfer = await db
        .prepare('SELECT * FROM transfers WHERE order_id = ? ORDER BY id DESC LIMIT 1')
        .bind(id)
        .first<TransferRow>();
      if (updated && transfer) {
        await enqueueOrderPaidWebhook(db, updated, { ...transfer, status: 'paid' }, now);
      }
    }
    await writeAudit(db, {
      at: now,
      actor,
      action: 'resolve_order',
      entityType: 'order',
      entityId: String(id),
      details: { outcome, note: noteText },
    });
    return c.json({ ok: true, status: outcome });
  });

  app.post('/api/admin/transfers/:id/resolve', async (c) => {
    const id = Number.parseInt(c.req.param('id'), 10);
    if (!Number.isSafeInteger(id) || id <= 0) return errorResponse(c, 400, 'invalid_request', 'Invalid transfer id.');
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return errorResponse(c, 400, 'invalid_json', 'Request body must be valid JSON.');
    }
    const note = (body as { note?: unknown } | null)?.note;
    if (note !== undefined && (typeof note !== 'string' || note.length > 2000)) {
      return errorResponse(c, 400, 'invalid_request', 'note must be a string of at most 2000 characters.');
    }
    const db = c.env.DB;
    const now = Date.now();
    const transfer = await db.prepare('SELECT * FROM transfers WHERE id = ?').bind(id).first<TransferRow>();
    if (!transfer) return errorResponse(c, 404, 'not_found', 'Transfer not found.');
    if (transfer.status !== 'review') {
      return errorResponse(c, 409, 'not_in_review', 'Only transfers in review can be resolved.');
    }
    const noteText = typeof note === 'string' ? note.trim() : null;
    const updated = await db
      .prepare(
        `UPDATE transfers SET status = 'resolved', resolved_action = 'resolved', resolved_note = ?, updated_at = ?
         WHERE id = ? AND status = 'review'`,
      )
      .bind(noteText, now, id)
      .run();
    if (!updated.success || updated.meta.changes !== 1) {
      return errorResponse(c, 409, 'conflict', 'The transfer changed while resolving it. Reload and try again.');
    }
    const admin = c.get('admin');
    await writeAudit(db, {
      at: now,
      actor: admin.email ?? admin.subject,
      action: 'resolve_transfer',
      entityType: 'transfer',
      entityId: String(id),
      details: { note: noteText },
    });
    return c.json({ ok: true });
  });

  app.notFound((c) => errorResponse(c, 404, 'not_found', 'Not found.'));

  app.onError((error, c) => {
    if (error instanceof HttpError) return errorResponse(c, error.status, error.code, error.message);
    return errorResponse(c, 500, 'internal_error', 'Something went wrong.');
  });

  return app;
}

export const app = createApp();

export default {
  fetch: app.fetch,
  async scheduled(controller, env, ctx) {
    const scheduledTime = typeof controller.scheduledTime === 'number' ? controller.scheduledTime : Date.now();
    ctx.waitUntil(runCron(env, scheduledTime));
  },
} satisfies ExportedHandler<EnvBindings>;
