import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import initSqlJs, { type Database as SqlDatabase, type SqlValue } from 'sql.js';
import { toChecksumEvmAddress, tronBase58ToBytes20, tronHex20ToBase58 } from '../src/address';
import { getPairs, type EnvBindings, type Network, type Pair } from '../src/config';
import { bytesToHex } from '../src/crypto';
import { app as defaultApp, type AppEnv } from '../src/index';
import { TRANSFER_TOPIC } from '../src/providers';
import type { Hono } from 'hono';

// ---------------------------------------------------------------------------
// D1-compatible shim backed by sql.js (for the Node test pool on platforms
// where workerd is unavailable).
// ---------------------------------------------------------------------------

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

async function loadSqlJs() {
  const wasmBinary = readFileSync(path.resolve(process.cwd(), 'node_modules/sql.js/dist/sql-wasm.wasm'));
  return initSqlJs({ wasmBinary });
}

function normalizeParams(params: unknown[]): SqlValue[] {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (typeof p === 'bigint') return p.toString();
    return p as SqlValue;
  });
}

function rowsFor(sqlDb: SqlDatabase, sql: string, params: SqlValue[]): Record<string, SqlValue>[] {
  const stmt = sqlDb.prepare(sql);
  try {
    if (params.length > 0) stmt.bind(params);
    const rows: Record<string, SqlValue>[] = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally {
    stmt.free();
  }
}

function lastInsertRowId(sqlDb: SqlDatabase): number {
  const rows = rowsFor(sqlDb, 'SELECT last_insert_rowid() AS id', []);
  const value = rows[0]?.id;
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function d1Meta(changes: number, lastRowId: number) {
  return {
    duration: 0,
    size_after: 0,
    rows_read: 0,
    rows_written: changes,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    changes,
  };
}

class SqlStatement {
  constructor(
    private readonly sqlDb: SqlDatabase,
    private readonly sql: string,
    private readonly params: SqlValue[] = [],
  ) {}

  bind(...params: unknown[]) {
    return new SqlStatement(this.sqlDb, this.sql, normalizeParams(params));
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const rows = rowsFor(this.sqlDb, this.sql, this.params);
    if (rows.length === 0) return null;
    const row = rows[0]!;
    if (colName) return (row[colName] ?? null) as T | null;
    return row as T;
  }

  async all<T = unknown>() {
    const results = rowsFor(this.sqlDb, this.sql, this.params) as T[];
    return { success: true, results, meta: d1Meta(0, 0) };
  }

  async run<T = unknown>() {
    if (this.params.length > 0) this.sqlDb.run(this.sql, this.params);
    else this.sqlDb.run(this.sql);
    const changes = this.sqlDb.getRowsModified();
    const lastId = lastInsertRowId(this.sqlDb);
    return { success: true, results: [] as T[], meta: d1Meta(changes, lastId) };
  }

  async raw<T = unknown[]>(opts?: { columnNames?: boolean }): Promise<T[]> {
    const rows = rowsFor(this.sqlDb, this.sql, this.params);
    const columns = rows.length > 0 ? Object.keys(rows[0]!) : [];
    const arrays = rows.map((row) => columns.map((c) => row[c] ?? null));
    return (opts?.columnNames ? [columns, ...arrays] : arrays) as T[];
  }
}

export type TestDb = { db: D1Database; raw: SqlDatabase };

export async function createTestDb(): Promise<TestDb> {
  const SQL = await loadSqlJs();
  const raw = new SQL.Database();
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    raw.exec(readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  const db = {
    prepare(sql: string) {
      return new SqlStatement(raw, sql);
    },
    async exec(sql: string) {
      raw.exec(sql);
      return { count: 0, duration: 0 };
    },
    async batch(stmts: Array<{ run(): Promise<unknown> }>) {
      const results = [];
      for (const s of stmts) results.push(await s.run());
      return results;
    },
    async dump() {
      return raw.export();
    },
  } as unknown as D1Database;
  return { db, raw };
}

// ---------------------------------------------------------------------------
// Test environment
// ---------------------------------------------------------------------------

const EVM_RECEIVING = toChecksumEvmAddress(`0x${'12'.repeat(20)}`)!;
const TRON_RECEIVING = tronHex20ToBase58(`0x${'34'.repeat(20)}`)!;
export const TEST_TRON_CONTRACT = tronHex20ToBase58(`0x${'c1'.repeat(20)}`)!;
export const TEST_ENV_CONTRACTS = {
  ethereum: { USDT: `0x${'a1'.repeat(20)}`, USDC: `0x${'a2'.repeat(20)}`, PYUSD: `0x${'a3'.repeat(20)}` },
  bsc: { USDT: `0x${'b1'.repeat(20)}`, USDC: `0x${'b2'.repeat(20)}` },
  tron: { USDT: TEST_TRON_CONTRACT },
} as const;

export const TEST_WEBSITE_API_KEY = 'test-website-api-key';
export const TEST_WEBHOOK_SECRET = 'test-webhook-signing-secret';
export const TEST_WEBHOOK_URL = 'https://website.test/api/webhook';
export const TEST_ALERT_URL = 'https://alerts.test/hook';
export const TEST_ACCESS_TEAM_DOMAIN = 'https://team.test.cloudflareaccess.com';
export const TEST_ACCESS_AUD = 'test-access-audience';

export const TEST_EVM_RECEIVING = EVM_RECEIVING;
export const TEST_TRON_RECEIVING = TRON_RECEIVING;

function fakeAssets(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/checkout.html')) {
        return new Response('<!doctype html><html><body><script src="/checkout.js"></script></body></html>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url.endsWith('/admin.html')) {
        return new Response('<!doctype html><html><body><script src="/admin.js"></script></body></html>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not found', { status: 404 });
    },
  } as unknown as Fetcher;
}

export type TestEnvResult = { env: EnvBindings; raw: SqlDatabase };

export async function createTestEnv(overrides: Partial<EnvBindings> = {}): Promise<TestEnvResult> {
  const { db, raw } = await createTestDb();
  const env: EnvBindings = {
    DB: db,
    ASSETS: fakeAssets(),
    ENVIRONMENT: 'test',
    MAX_REQUESTS_PER_RUN: '48',
    ALERT_STALE_MINUTES: '10',
    ALCHEMY_API_KEY: 'test-alchemy-key',
    TRONGRID_API_KEY: 'test-trongrid-key',
    TEST_RECEIVING_ADDRESS_EVM: EVM_RECEIVING,
    TEST_RECEIVING_ADDRESS_TRON: TRON_RECEIVING,
    TEST_ETH_USDT_CONTRACT: TEST_ENV_CONTRACTS.ethereum.USDT,
    TEST_ETH_USDC_CONTRACT: TEST_ENV_CONTRACTS.ethereum.USDC,
    TEST_ETH_PYUSD_CONTRACT: TEST_ENV_CONTRACTS.ethereum.PYUSD,
    TEST_BSC_USDT_CONTRACT: TEST_ENV_CONTRACTS.bsc.USDT,
    TEST_BSC_USDC_CONTRACT: TEST_ENV_CONTRACTS.bsc.USDC,
    TEST_TRON_USDT_CONTRACT: TEST_ENV_CONTRACTS.tron.USDT,
    WEBSITE_API_KEY: TEST_WEBSITE_API_KEY,
    WEBHOOK_SIGNING_SECRET: TEST_WEBHOOK_SECRET,
    WEBSITE_WEBHOOK_URL: TEST_WEBHOOK_URL,
    ALERT_WEBHOOK_URL: TEST_ALERT_URL,
    ...overrides,
  };
  return { env, raw };
}

export function getPair(env: EnvBindings, network: Network, token: 'USDT' | 'USDC' | 'PYUSD'): Pair {
  const pair = getPairs(env).find((p) => p.network === network && p.token === token);
  if (!pair) throw new Error(`missing test pair ${network}:${token}`);
  return pair;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

export function executionContext(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

export type JsonResponse = { status: number; data: unknown; headers: Headers };

export async function callApp(
  app: Hono<AppEnv>,
  env: EnvBindings,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; data: unknown; text: string; headers: Headers }> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers['content-type'] = headers['content-type'] ?? 'application/json';
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
  }
  const request = new Request(`https://checkout.test${path}`, {
    method: init.method ?? (body !== undefined ? 'POST' : 'GET'),
    headers,
    body,
  });
  const response = await app.fetch(request, env, executionContext());
  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: response.status, data, text, headers: response.headers };
}

export async function createOrderHttp(
  app: Hono<AppEnv>,
  env: EnvBindings,
  orderId: string,
  price: string,
  apiKey = TEST_WEBSITE_API_KEY,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await callApp(app, env, '/api/orders', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}` },
    body: { order_id: orderId, price },
  });
  return { status: res.status, data: (res.data ?? {}) as Record<string, unknown> };
}

export { defaultApp };

// ---------------------------------------------------------------------------
// Fake chain providers (Alchemy-compatible JSON-RPC + TronGrid)
// ---------------------------------------------------------------------------

export type FakeEvmTransfer = {
  hash: string;
  blockNumber: number;
  blockTime: number; // ms
  contract: string;
  from: string;
  to: string;
  rawValue: string; // decimal integer string
  logIndex: number;
  failed?: boolean;
  receiptMissing?: boolean;
};

export class FakeEvm {
  latest = 1000;
  finalized = 900;
  blockTimes = new Map<number, number>();
  transfers: FakeEvmTransfer[] = [];
  pageSize = 1000;
  fail = false;
  failFinalizedTag = false;
  calls: Array<{ method: string; params: unknown[] }> = [];

  addTransfer(t: FakeEvmTransfer): FakeEvmTransfer {
    this.transfers.push(t);
    this.blockTimes.set(t.blockNumber, t.blockTime);
    return t;
  }

  private hex(n: number): string {
    return `0x${n.toString(16)}`;
  }

  handle(method: string, params: unknown[]): unknown {
    this.calls.push({ method, params });
    switch (method) {
      case 'eth_blockNumber':
        return this.hex(this.latest);
      case 'eth_getBlockByNumber': {
        const tag = params[0] as string;
        if (tag === 'finalized') {
          if (this.failFinalizedTag) throw new Error('finalized tag unsupported');
          return { number: this.hex(this.finalized) };
        }
        const num = Number.parseInt(tag, 16);
        if (!this.blockTimes.has(num)) return null;
        return { number: this.hex(num), timestamp: this.hex(Math.floor(this.blockTimes.get(num)! / 1000)) };
      }
      case 'alchemy_getAssetTransfers': {
        const filter = params[0] as {
          fromBlock: string;
          toBlock: string;
          toAddress: string;
          contractAddresses: string[];
          pageKey?: string;
        };
        const from = Number.parseInt(filter.fromBlock, 16);
        const to = Number.parseInt(filter.toBlock, 16);
        const contracts = filter.contractAddresses.map((c) => c.toLowerCase());
        const matching = this.transfers
          .filter(
            (t) =>
              t.blockNumber >= from &&
              t.blockNumber <= to &&
              contracts.includes(t.contract.toLowerCase()) &&
              t.to.toLowerCase() === filter.toAddress.toLowerCase() &&
              BigInt(t.rawValue) > 0n,
          )
          .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
        const page = filter.pageKey ? Number.parseInt(filter.pageKey, 10) : 0;
        const slice = matching.slice(page * this.pageSize, (page + 1) * this.pageSize);
        const more = (page + 1) * this.pageSize < matching.length;
        return {
          transfers: slice.map((t) => ({
            blockNum: this.hex(t.blockNumber),
            hash: t.hash,
            from: t.from,
            to: t.to,
            value: Number(t.rawValue),
            rawContract: { value: `0x${BigInt(t.rawValue).toString(16)}`, address: t.contract },
            category: 'erc20',
          })),
          ...(more ? { pageKey: String(page + 1) } : {}),
        };
      }
      case 'eth_getTransactionReceipt': {
        const hash = (params[0] as string).toLowerCase();
        const items = this.transfers.filter((t) => t.hash.toLowerCase() === hash);
        if (items.length === 0 || items.some((t) => t.receiptMissing)) return null;
        const failed = items.some((t) => t.failed);
        const first = items[0]!;
        const logs = items.map((t) => ({
          address: t.contract,
          topics: [
            TRANSFER_TOPIC,
            `0x${t.from.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`,
            `0x${t.to.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`,
          ],
          data: `0x${BigInt(t.rawValue).toString(16).padStart(64, '0')}`,
          logIndex: this.hex(t.logIndex),
          transactionHash: t.hash,
        }));
        return {
          status: failed ? '0x0' : '0x1',
          blockNumber: this.hex(first.blockNumber),
          logs,
        };
      }
      default:
        throw new Error(`unsupported_method:${method}`);
    }
  }
}

export type FakeTronTransfer = {
  txHash: string;
  blockNumber: number;
  blockTime: number; // ms
  contract: string;
  from: string;
  to: string;
  rawValue: string;
  failed?: boolean;
  missingSolidified?: boolean;
};

export class FakeTron {
  transfers: FakeTronTransfer[] = [];
  pageSize = 1000;
  fail = false;
  calls: Array<{ url: string }> = [];

  addTransfer(t: FakeTronTransfer): FakeTronTransfer {
    this.transfers.push(t);
    return t;
  }

  handle(url: string, init?: RequestInit): unknown {
    this.calls.push({ url });
    if (url.includes('/v1/accounts/')) {
      const parsed = new URL(url);
      const contract = parsed.searchParams.get('contract_address');
      const minTimestamp = Number(parsed.searchParams.get('min_timestamp') ?? '0');
      const fingerprint = parsed.searchParams.get('fingerprint');
      const page = fingerprint ? Number.parseInt(fingerprint, 10) : 0;
      const matching = this.transfers
        .filter((t) => {
          if (contract && t.contract !== contract) return false;
          if (t.blockTime < minTimestamp) return false;
          if (!(BigInt(t.rawValue) > 0n)) return false;
          return true;
        })
        .sort((a, b) => a.blockTime - b.blockTime || a.txHash.localeCompare(b.txHash));
      const slice = matching.slice(page * this.pageSize, (page + 1) * this.pageSize);
      const more = (page + 1) * this.pageSize < matching.length;
      return {
        data: slice.map((t) => ({
          transaction_id: t.txHash,
          token_info: { address: t.contract, decimals: 6, symbol: 'USDT' },
          block_timestamp: t.blockTime,
          from: t.from,
          to: t.to,
          type: 'Transfer',
          value: t.rawValue,
        })),
        meta: more ? { fingerprint: String(page + 1) } : {},
      };
    }
    if (url.includes('/walletsolidity/gettransactioninfobyid')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { value?: string };
      const txHash = body.value;
      const items = this.transfers.filter((t) => t.txHash === txHash);
      if (items.length === 0 || items.some((t) => t.missingSolidified)) return {};
      const first = items[0]!;
      const failed = items.some((t) => t.failed);
      const contractBytes = tronBase58ToBytes20(first.contract);
      const fromBytes = tronBase58ToBytes20(first.from);
      const toBytes = tronBase58ToBytes20(first.to);
      if (!contractBytes || !fromBytes || !toBytes) return {};
      const logs = items.map((t) => ({
        address: `41${bytesToHex(contractBytes)}`,
        topics: [
          TRANSFER_TOPIC.slice(2),
          bytesToHex(fromBytes).padStart(64, '0'),
          bytesToHex(toBytes).padStart(64, '0'),
        ],
        data: BigInt(t.rawValue).toString(16).padStart(64, '0'),
      }));
      return {
        id: txHash,
        blockNumber: first.blockNumber,
        blockTimeStamp: first.blockTime,
        receipt: { result: failed ? 'REVERT' : 'SUCCESS' },
        log: logs,
      };
    }
    throw new Error(`unsupported_tron_url:${url}`);
  }
}

export type CapturedWebhook = {
  url: string;
  headers: Record<string, string>;
  body: string;
  timestamp: number;
};

export class WebhookSink {
  received: CapturedWebhook[] = [];
  status = 200;
  failTimes = 0;

  handler(url: string, init?: RequestInit): Response {
    const headers: Record<string, string> = {};
    const rawHeaders = new Headers(init?.headers);
    rawHeaders.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const body = typeof init?.body === 'string' ? init.body : '';
    this.received.push({ url, headers, body, timestamp: Date.now() });
    if (this.failTimes > 0) {
      this.failTimes--;
      return new Response('fail', { status: 500 });
    }
    return new Response('ok', { status: this.status });
  }
}

export type FakeNet = {
  sepolia: FakeEvm;
  bsc: FakeEvm;
  tron: FakeTron;
  website: WebhookSink;
  alerts: WebhookSink;
  jwksHandler: ((url: string) => Response | null) | null;
  requests: Array<{ url: string; method: string }>;
};

export function installFetchMock(): FakeNet {
  const net: FakeNet = {
    sepolia: new FakeEvm(),
    bsc: new FakeEvm(),
    tron: new FakeTron(),
    website: new WebhookSink(),
    alerts: new WebhookSink(),
    jwksHandler: null,
    requests: [],
  };
  const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    net.requests.push({ url, method });

    if (url.startsWith(TEST_WEBHOOK_URL)) return net.website.handler(url, init);
    if (url.startsWith(TEST_ALERT_URL)) return net.alerts.handler(url, init);
    if (net.jwksHandler) {
      const jwksResponse = net.jwksHandler(url);
      if (jwksResponse) return jwksResponse;
    }
    if (url.includes('g.alchemy.com')) {
      const isSepolia = url.includes('eth-sepolia');
      const chain = isSepolia ? net.sepolia : net.bsc;
      if (chain.fail) return new Response('upstream down', { status: 503 });
      const payload = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string; params?: unknown[] };
      try {
        const result = chain.handle(payload.method, payload.params ?? []);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? 1, result }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      } catch (error) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id ?? 1,
            error: { code: -32000, message: error instanceof Error ? error.message : 'error' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
    }
    if (url.includes('trongrid.io') || url.includes('nile.trongrid.io')) {
      if (net.tron.fail) return new Response('upstream down', { status: 503 });
      try {
        const result = net.tron.handle(url, init);
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      } catch (error) {
        return new Response(
          JSON.stringify({ error: error instanceof Error ? error.message : 'error' }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  globalThis.fetch = mockFetch as unknown as typeof fetch;
  return net;
}

export function fakeHex(seed: string, length = 64): string {
  let out = '';
  while (out.length < length) out += seed;
  return out.slice(0, length);
}

export function fakeEvmAddress(seed: string): string {
  return `0x${fakeHex(seed, 40)}`;
}

/** Builds a fake 32-byte transaction hash. */
export function fakeTxHash(n: number): string {
  return `0x${n.toString(16).padStart(64, '0')}`;
}

export function fakeTronAddress(seedHex: string): string {
  const bytes20 = fakeHex(seedHex, 40);
  return tronHex20ToBase58(`0x${bytes20}`)!;
}
