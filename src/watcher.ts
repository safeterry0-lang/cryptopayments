import { evaluateAlerts, type AlertReport } from './alerts';
import { BudgetExceededError, createBudget, createCappedBudget } from './budget';
import { MAX_OUTSIDE_REQUESTS, getPairs, getProviderUrls, type EnvBindings, type Network, type Pair } from './config';
import { getReceivingAddress } from './address';
import { cleanupLocks, expireOrders } from './orders';
import { createEvmClient, createTronClient } from './providers';
import {
  contractsEqual,
  dropConfirmingTransfer,
  ingestVerifiedTransfer,
  isAlreadyRecorded,
  promoteTransferToPaid,
  type TransferRow,
} from './transfers';
import { deliverOutbox, type WebhookDeliveryReport } from './webhook';

export const WATCHER_LEASE_MS = 3 * 60_000;
export const PER_NETWORK_REQUEST_CAP = 14; // 3 networks * 14 = 42, leaving 6 for webhooks/alerts
export const EVM_OVERLAP_BLOCKS = 10;
export const TRON_OVERLAP_MS = 5 * 60_000;
export const TRON_INITIAL_LOOKBACK_MS = 30 * 60_000;

const EVM_INITIAL_LOOKBACK_BLOCKS: Record<'ethereum' | 'bsc', number> = {
  ethereum: 50,
  bsc: 200,
};

const SCAN_ORDER: readonly Network[] = ['tron', 'bsc', 'ethereum'];

export type NetworkScanResult = {
  network: Network;
  status: 'ok' | 'incomplete' | 'error';
  cursor?: string | null;
  processed?: number;
  error?: string;
};

export type CronReport = {
  skipped?: 'lease_held';
  now: number;
  networks: Record<string, NetworkScanResult>;
  webhooks?: WebhookDeliveryReport;
  alerts?: AlertReport;
  requestsUsed: number;
  requestsBudget: number;
};

type CursorRow = {
  network: string;
  cursor: string | null;
  last_success_at: number | null;
  last_error: string | null;
  last_attempt_at: number | null;
  updated_at: number;
};

function sanitizeError(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown_error';
  return raw.replace(/https?:\/\/\S+/g, '[url]').slice(0, 160);
}

export async function acquireLease(db: D1Database, holder: string, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      'UPDATE watcher_lease SET holder = ?, expires_at = ?, acquired_at = ? WHERE id = 1 AND expires_at <= ?',
    )
    .bind(holder, now + WATCHER_LEASE_MS, now, now)
    .run();
  return result.success && result.meta.changes === 1;
}

export async function releaseLease(db: D1Database, holder: string): Promise<void> {
  await db
    .prepare("UPDATE watcher_lease SET holder = '', expires_at = 0 WHERE id = 1 AND holder = ?")
    .bind(holder)
    .run();
}

async function getCursorRow(db: D1Database, network: Network): Promise<CursorRow | null> {
  return db.prepare('SELECT * FROM scan_cursors WHERE network = ?').bind(network).first<CursorRow>();
}

async function recordScanSuccess(
  db: D1Database,
  network: Network,
  cursor: string | null,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO scan_cursors (network, cursor, last_success_at, last_error, last_attempt_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?)
       ON CONFLICT (network) DO UPDATE SET
         cursor = COALESCE(excluded.cursor, scan_cursors.cursor),
         last_success_at = excluded.last_success_at,
         last_error = NULL,
         last_attempt_at = excluded.last_attempt_at,
         updated_at = excluded.updated_at`,
    )
    .bind(network, cursor, now, now, now)
    .run();
}

async function recordScanFailure(db: D1Database, network: Network, now: number, error: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO scan_cursors (network, cursor, last_success_at, last_error, last_attempt_at, updated_at)
       VALUES (?, NULL, NULL, ?, ?, ?)
       ON CONFLICT (network) DO UPDATE SET
         last_error = excluded.last_error,
         last_attempt_at = excluded.last_attempt_at,
         updated_at = excluded.updated_at`,
    )
    .bind(network, error, now, now)
    .run();
}

async function recordScanAttempt(db: D1Database, network: Network, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO scan_cursors (network, cursor, last_success_at, last_error, last_attempt_at, updated_at)
       VALUES (?, NULL, NULL, NULL, ?, ?)
       ON CONFLICT (network) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, updated_at = excluded.updated_at`,
    )
    .bind(network, now, now)
    .run();
}

function findPairForContract(pairs: readonly Pair[], network: Network, contract: string): Pair | undefined {
  return pairs.find((p) => p.network === network && contractsEqual(network, p.contract, contract));
}

type ScanOutcome = { cursor: string | null; complete: boolean; processed: number };

async function scanEvm(
  env: EnvBindings,
  network: 'ethereum' | 'bsc',
  cursor: string | null,
  now: number,
  budget: ReturnType<typeof createCappedBudget>,
): Promise<ScanOutcome> {
  const pairs = getPairs(env).filter((p) => p.network === network);
  if (pairs.length === 0) return { cursor, complete: true, processed: 0 };
  const address = getReceivingAddress(env, network);
  if (!address) throw new Error('invalid_receiving_address');
  const client = createEvmClient(env, network, budget);
  const db = env.DB;

  const latest = await client.getLatestBlock();
  const finalized = await client.getFinalizedBlock(latest);
  const parsedCursor = cursor !== null && /^\d+$/.test(cursor) ? Number.parseInt(cursor, 10) : null;
  const fromBlock =
    parsedCursor !== null && Number.isFinite(parsedCursor)
      ? Math.max(0, parsedCursor - EVM_OVERLAP_BLOCKS)
      : Math.max(0, latest - EVM_INITIAL_LOOKBACK_BLOCKS[network]);

  let complete = true;
  let processed = 0;

  if (fromBlock <= latest) {
    const list = await client.getIncomingTransfers({
      address,
      contracts: pairs.map((p) => p.contract),
      fromBlock,
      toBlock: latest,
    });
    if (!list.complete) complete = false;
    for (const item of list.transfers) {
      const pair = findPairForContract(pairs, network, item.contract);
      if (!pair) continue; // unknown token
      if (!(BigInt(item.rawValue) > 0n)) continue; // zero-value transfer
      if (await isAlreadyRecorded(db, network, item.txHash, pair, item.rawValue)) continue;
      const verification = await client.verifyTransfer({
        txHash: item.txHash,
        contract: pair.contract,
        to: address,
        rawValue: item.rawValue,
      });
      if (!verification.ok) continue; // failed tx or mismatched log
      await ingestVerifiedTransfer(
        db,
        env,
        {
          network,
          txHash: item.txHash,
          logIndex: verification.logIndex,
          blockNumber: verification.blockNumber,
          blockTime: verification.blockTime,
          tokenContract: pair.contract,
          fromAddress: item.fromAddress,
          toAddress: address,
          rawValue: item.rawValue,
          finalized: verification.blockNumber <= finalized,
        },
        now,
      );
      processed++;
    }
  }

  // Re-verify transfers that are still confirming (reorg detection and promotion to paid).
  const confirming = await db
    .prepare("SELECT * FROM transfers WHERE network = ? AND status = 'confirming' ORDER BY id ASC LIMIT 10")
    .bind(network)
    .all<TransferRow>();
  for (const transfer of confirming.results ?? []) {
    const pair = findPairForContract(pairs, network, transfer.token_contract);
    if (!pair) continue;
    const verification = await client.verifyTransfer({
      txHash: transfer.tx_hash,
      contract: pair.contract,
      to: address,
      rawValue: transfer.raw_value,
    });
    if (!verification.ok) {
      await dropConfirmingTransfer(db, transfer, now);
    } else if (verification.blockNumber <= finalized) {
      await promoteTransferToPaid(db, env, transfer, now);
    }
  }

  return { cursor: complete ? String(latest) : null, complete, processed };
}

async function scanTron(
  env: EnvBindings,
  cursor: string | null,
  now: number,
  budget: ReturnType<typeof createCappedBudget>,
): Promise<ScanOutcome> {
  const pairs = getPairs(env).filter((p) => p.network === 'tron');
  if (pairs.length === 0) return { cursor, complete: true, processed: 0 };
  if (!getProviderUrls(env).trongrid) throw new Error('trongrid_not_configured');
  const address = getReceivingAddress(env, 'tron');
  if (!address) throw new Error('invalid_receiving_address');
  const client = createTronClient(env, budget);
  const db = env.DB;

  const parsedCursor = cursor !== null && /^\d+$/.test(cursor) ? Number.parseInt(cursor, 10) : null;
  const minTimestamp =
    parsedCursor !== null && Number.isFinite(parsedCursor)
      ? Math.max(0, parsedCursor - TRON_OVERLAP_MS)
      : now - TRON_INITIAL_LOOKBACK_MS;

  let complete = true;
  let processed = 0;
  let maxSeen = parsedCursor ?? 0;

  for (const pair of pairs) {
    const list = await client.getIncomingTransfers({ address, contract: pair.contract, minTimestamp });
    if (!list.complete) complete = false;
    for (const item of list.transfers) {
      if (!(BigInt(item.rawValue) > 0n)) continue;
      if (await isAlreadyRecorded(db, 'tron', item.txHash, pair, item.rawValue)) continue;
      const verification = await client.verifySolidified({
        txHash: item.txHash,
        contract: pair.contract,
        to: address,
        rawValue: item.rawValue,
      });
      if (!verification.ok) continue;
      await ingestVerifiedTransfer(
        db,
        env,
        {
          network: 'tron',
          txHash: item.txHash,
          logIndex: verification.logIndex,
          blockNumber: verification.blockNumber,
          blockTime: verification.blockTime,
          tokenContract: pair.contract,
          fromAddress: item.fromAddress,
          toAddress: address,
          rawValue: item.rawValue,
          finalized: true,
        },
        now,
      );
      if (verification.blockTime > maxSeen) maxSeen = verification.blockTime;
      processed++;
    }
  }

  const confirming = await db
    .prepare("SELECT * FROM transfers WHERE network = 'tron' AND status = 'confirming' ORDER BY id ASC LIMIT 10")
    .all<TransferRow>();
  for (const transfer of confirming.results ?? []) {
    const pair = findPairForContract(pairs, 'tron', transfer.token_contract);
    if (!pair) continue;
    const verification = await client.verifySolidified({
      txHash: transfer.tx_hash,
      contract: pair.contract,
      to: address,
      rawValue: transfer.raw_value,
    });
    if (!verification.ok) await dropConfirmingTransfer(db, transfer, now);
    else await promoteTransferToPaid(db, env, transfer, now);
  }

  const nextCursor = complete ? String(Math.max(maxSeen, now)) : null;
  return { cursor: nextCursor, complete, processed };
}

/** Runs one scheduled watcher tick. Safe to call concurrently: a D1 lease prevents overlap. */
export async function runCron(env: EnvBindings, now: number, options: { holder?: string } = {}): Promise<CronReport> {
  const db = env.DB;
  const holder = options.holder ?? `run-${now}-${Math.random().toString(36).slice(2, 10)}`;
  const report: CronReport = { now, networks: {}, requestsUsed: 0, requestsBudget: 0 };
  if (!(await acquireLease(db, holder, now))) {
    return { ...report, skipped: 'lease_held' };
  }
  const parsedLimit = Number.parseInt(env.MAX_REQUESTS_PER_RUN ?? '', 10);
  const maxRequests = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : MAX_OUTSIDE_REQUESTS;
  report.requestsBudget = maxRequests;
  const shared = createBudget(maxRequests);
  try {
    await expireOrders(db, now);
    await cleanupLocks(db, now);

    for (const network of SCAN_ORDER) {
      const netBudget = createCappedBudget(shared, PER_NETWORK_REQUEST_CAP);
      try {
        const existing = await getCursorRow(db, network);
        const outcome =
          network === 'tron'
            ? await scanTron(env, existing?.cursor ?? null, now, netBudget)
            : await scanEvm(env, network, existing?.cursor ?? null, now, netBudget);
        if (outcome.complete) {
          await recordScanSuccess(db, network, outcome.cursor, now);
          report.networks[network] = {
            network,
            status: 'ok',
            cursor: outcome.cursor,
            processed: outcome.processed,
          };
        } else {
          await recordScanAttempt(db, network, now);
          report.networks[network] = { network, status: 'incomplete', processed: outcome.processed };
        }
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          await recordScanAttempt(db, network, now);
          report.networks[network] = { network, status: 'incomplete' };
        } else {
          const message = sanitizeError(error);
          await recordScanFailure(db, network, now, message);
          report.networks[network] = { network, status: 'error', error: message };
        }
      }
    }

    report.webhooks = await deliverOutbox(env, now, shared);
    report.alerts = await evaluateAlerts(env, shared, now);
    return report;
  } finally {
    await releaseLease(db, holder);
    report.requestsUsed = shared.used();
  }
}
