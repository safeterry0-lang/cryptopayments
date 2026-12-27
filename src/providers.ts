import { BSC_FINALITY_FALLBACK_BLOCKS, getProviderUrls, type EnvBindings, type Pair } from './config';
import { bytesToHex } from './crypto';
import { tronBase58ToBytes20 } from './address';
import { BudgetExceededError, type Budget } from './budget';
import { parseRawAmount } from './money';

export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const TRANSFER_TOPIC_HEX = TRANSFER_TOPIC.slice(2);

export type DiscoveredTransfer = {
  txHash: string;
  blockNumber: number;
  blockTime: number; // ms; 0 if the source does not provide it
  fromAddress: string | null;
  toAddress: string;
  contract: string;
  rawValue: string; // decimal integer string, > 0
};

export type TransferListResult = {
  transfers: DiscoveredTransfer[];
  complete: boolean;
};

export type VerificationResult =
  | { ok: true; blockNumber: number; blockTime: number; logIndex: number }
  | { ok: false; reason: string };

export type EvmClient = {
  getLatestBlock(): Promise<number>;
  getFinalizedBlock(latest: number): Promise<number>;
  getIncomingTransfers(params: {
    address: string;
    contracts: string[];
    fromBlock: number;
    toBlock: number;
  }): Promise<TransferListResult>;
  verifyTransfer(params: {
    txHash: string;
    contract: string;
    to: string;
    rawValue: string;
  }): Promise<VerificationResult>;
};

const EVM_PAGE_LIMIT = 10;

export function createEvmClient(
  env: EnvBindings,
  network: 'ethereum' | 'bsc',
  budget: Budget,
  options: { fetchImpl?: typeof fetch } = {},
): EvmClient {
  const resolvedUrl = getProviderUrls(env).alchemyEvm(network);
  if (!resolvedUrl) throw new Error('alchemy_not_configured');
  const url: string = resolvedUrl;
  const doFetch = options.fetchImpl ?? fetch;
  let rpcId = 0;
  const blockTimeCache = new Map<number, number>();
  let finalizedCache: number | null = null;

  async function rpc(method: string, params: unknown[]): Promise<unknown> {
    if (!budget.tryConsume()) throw new BudgetExceededError();
    const response = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    });
    if (!response.ok) throw new Error(`alchemy_http_${response.status}`);
    const body = (await response.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error) throw new Error(`alchemy_rpc_error: ${body.error.message ?? 'unknown'}`);
    return body.result;
  }

  function hexToInt(value: unknown): number {
    if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) {
      throw new Error('alchemy_bad_hex');
    }
    const n = Number.parseInt(value, 16);
    if (!Number.isSafeInteger(n)) throw new Error('alchemy_bad_hex');
    return n;
  }

  async function getBlockTime(blockNumber: number): Promise<number> {
    const cached = blockTimeCache.get(blockNumber);
    if (cached !== undefined) return cached;
    const block = (await rpc('eth_getBlockByNumber', [`0x${blockNumber.toString(16)}`, false])) as
      | { timestamp?: string }
      | null;
    if (!block || typeof block.timestamp !== 'string') throw new Error('alchemy_block_missing');
    const ms = hexToInt(block.timestamp) * 1000;
    blockTimeCache.set(blockNumber, ms);
    return ms;
  }

  return {
    async getLatestBlock(): Promise<number> {
      return hexToInt(await rpc('eth_blockNumber', []));
    },

    async getFinalizedBlock(latest: number): Promise<number> {
      if (finalizedCache !== null) return finalizedCache;
      try {
        const block = (await rpc('eth_getBlockByNumber', ['finalized', false])) as { number?: string } | null;
        if (block && typeof block.number === 'string') {
          finalizedCache = hexToInt(block.number);
          return finalizedCache;
        }
      } catch (error) {
        if (network !== 'bsc') throw error;
      }
      if (network !== 'bsc') throw new Error('finalized_block_unavailable');
      finalizedCache = Math.max(0, latest - BSC_FINALITY_FALLBACK_BLOCKS);
      return finalizedCache;
    },

    async getIncomingTransfers({ address, contracts, fromBlock, toBlock }): Promise<TransferListResult> {
      const transfers: DiscoveredTransfer[] = [];
      let pageKey: string | undefined;
      for (let page = 0; page < EVM_PAGE_LIMIT; page++) {
        const filter: Record<string, unknown> = {
          fromBlock: `0x${fromBlock.toString(16)}`,
          toBlock: `0x${toBlock.toString(16)}`,
          toAddress: address,
          contractAddresses: contracts,
          category: ['erc20'],
          order: 'asc',
          withMetadata: false,
          excludeZeroValue: true,
          maxCount: '0x3e8',
        };
        if (pageKey) filter.pageKey = pageKey;
        const result = (await rpc('alchemy_getAssetTransfers', [filter])) as {
          transfers?: Array<{
            blockNum?: string;
            hash?: string;
            from?: string | null;
            to?: string | null;
            rawContract?: { value?: string | null; address?: string | null };
          }>;
          pageKey?: string;
        };
        for (const item of result?.transfers ?? []) {
          if (typeof item.hash !== 'string' || typeof item.to !== 'string') continue;
          const raw = parseRawAmount(item.rawContract?.value ?? null);
          if (raw === null || raw <= 0n) continue;
          const contract = item.rawContract?.address;
          if (typeof contract !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(contract)) continue;
          const blockNumber = hexToInt(item.blockNum);
          transfers.push({
            txHash: item.hash.toLowerCase(),
            blockNumber,
            blockTime: 0,
            fromAddress: item.from ?? null,
            toAddress: item.to,
            contract,
            rawValue: raw.toString(),
          });
        }
        if (typeof result?.pageKey === 'string' && result.pageKey.length > 0) {
          pageKey = result.pageKey;
        } else {
          return { transfers, complete: true };
        }
      }
      return { transfers, complete: false };
    },

    async verifyTransfer({ txHash, contract, to, rawValue }): Promise<VerificationResult> {
      const receipt = (await rpc('eth_getTransactionReceipt', [txHash])) as {
        status?: string;
        blockNumber?: string;
        logs?: Array<{
          address?: string;
          topics?: string[];
          data?: string;
          logIndex?: string;
        }>;
      } | null;
      if (!receipt) return { ok: false, reason: 'receipt_missing' };
      if (receipt.status !== '0x1') return { ok: false, reason: 'tx_failed' };
      if (typeof receipt.blockNumber !== 'string') return { ok: false, reason: 'receipt_incomplete' };
      const blockNumber = hexToInt(receipt.blockNumber);
      const lowerContract = contract.toLowerCase();
      const toPadded = to.toLowerCase().replace(/^0x/, '').padStart(64, '0');
      const expectedRaw = BigInt(rawValue);
      let logIndex: number | null = null;
      for (const log of receipt.logs ?? []) {
        if (typeof log.address !== 'string' || log.address.toLowerCase() !== lowerContract) continue;
        const topics = log.topics ?? [];
        if (topics.length < 3) continue;
        if (typeof topics[0] !== 'string' || topics[0].toLowerCase() !== TRANSFER_TOPIC) continue;
        if (typeof topics[2] !== 'string' || topics[2].toLowerCase().slice(-64) !== toPadded) continue;
        if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]+$/.test(log.data)) continue;
        let logValue: bigint;
        try {
          logValue = BigInt(log.data);
        } catch {
          continue;
        }
        if (logValue !== expectedRaw) continue;
        if (typeof log.logIndex !== 'string') continue;
        logIndex = hexToInt(log.logIndex);
        break;
      }
      if (logIndex === null) return { ok: false, reason: 'log_mismatch' };
      const blockTime = await getBlockTime(blockNumber);
      return { ok: true, blockNumber, blockTime, logIndex };
    },
  };
}

export type TronClient = {
  getIncomingTransfers(params: {
    address: string;
    contract: string;
    minTimestamp: number;
  }): Promise<TransferListResult>;
  verifySolidified(params: {
    txHash: string;
    contract: string;
    to: string;
    rawValue: string;
  }): Promise<VerificationResult>;
};

const TRON_PAGE_LIMIT = 10;

export function createTronClient(
  env: EnvBindings,
  budget: Budget,
  options: { fetchImpl?: typeof fetch } = {},
): TronClient {
  const base = getProviderUrls(env).trongrid;
  const apiKey = env.TRONGRID_API_KEY?.trim();
  const doFetch = options.fetchImpl ?? fetch;

  function headers(json = false): Record<string, string> {
    const h: Record<string, string> = { accept: 'application/json' };
    if (json) h['content-type'] = 'application/json';
    if (apiKey) h['TRON-PRO-API-KEY'] = apiKey;
    return h;
  }

  async function request(url: string, init: RequestInit): Promise<unknown> {
    if (!budget.tryConsume()) throw new BudgetExceededError();
    const response = await doFetch(url, init);
    if (!response.ok) throw new Error(`trongrid_http_${response.status}`);
    return response.json();
  }

  function hex40FromTronAddress(address: string): string | null {
    const bytes = tronBase58ToBytes20(address);
    return bytes ? bytesToHex(bytes) : null;
  }

  return {
    async getIncomingTransfers({ address, contract, minTimestamp }): Promise<TransferListResult> {
      const transfers: DiscoveredTransfer[] = [];
      let fingerprint: string | undefined;
      for (let page = 0; page < TRON_PAGE_LIMIT; page++) {
        const params = new URLSearchParams({
          only_to: 'true',
          only_confirmed: 'true',
          limit: '200',
          contract_address: contract,
          min_timestamp: String(minTimestamp),
          order_by: 'block_timestamp,asc',
        });
        if (fingerprint) params.set('fingerprint', fingerprint);
        const url = `${base}/v1/accounts/${encodeURIComponent(address)}/transactions/trc20?${params.toString()}`;
        const body = (await request(url, { method: 'GET', headers: headers() })) as {
          data?: Array<{
            transaction_id?: string;
            token_info?: { address?: string; decimals?: number };
            block_timestamp?: number;
            from?: string;
            to?: string;
            type?: string;
            value?: string;
          }>;
          meta?: { fingerprint?: string };
        };
        for (const item of body?.data ?? []) {
          if (typeof item.transaction_id !== 'string') continue;
          if (item.to !== address) continue;
          if (item.token_info?.address !== contract) continue;
          if (item.type !== undefined && item.type !== 'Transfer') continue;
          if (typeof item.value !== 'string') continue;
          const raw = parseRawAmount(item.value);
          if (raw === null || raw <= 0n) continue;
          const blockTime = typeof item.block_timestamp === 'number' ? item.block_timestamp : 0;
          transfers.push({
            txHash: item.transaction_id,
            blockNumber: 0,
            blockTime,
            fromAddress: item.from ?? null,
            toAddress: address,
            contract,
            rawValue: raw.toString(),
          });
        }
        const next = body?.meta?.fingerprint;
        if (typeof next === 'string' && next.length > 0 && next !== fingerprint) {
          fingerprint = next;
        } else {
          return { transfers, complete: true };
        }
      }
      return { transfers, complete: false };
    },

    async verifySolidified({ txHash, contract, to, rawValue }): Promise<VerificationResult> {
      const body = (await request(`${base}/walletsolidity/gettransactioninfobyid`, {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify({ value: txHash }),
      })) as {
        id?: string;
        blockNumber?: number;
        blockTimeStamp?: number;
        receipt?: { result?: string };
        log?: Array<{ address?: string; topics?: string[]; data?: string }>;
      } | null;
      if (!body || typeof body !== 'object') return { ok: false, reason: 'tx_not_found' };
      if (body.receipt?.result !== 'SUCCESS') return { ok: false, reason: 'tx_failed' };
      const contractHex = hex40FromTronAddress(contract);
      const toHex = hex40FromTronAddress(to);
      if (!contractHex || !toHex) return { ok: false, reason: 'bad_address' };
      const expectedRaw = BigInt(rawValue);
      let logIndex: number | null = null;
      const logs = body.log ?? [];
      for (let i = 0; i < logs.length; i++) {
        const log = logs[i]!;
        if (typeof log.address !== 'string') continue;
        const logAddress = log.address.toLowerCase().replace(/^0x/, '');
        if (logAddress !== `41${contractHex}`) continue;
        const topics = (log.topics ?? []).map((t) => t.toLowerCase().replace(/^0x/, ''));
        if (topics.length < 3) continue;
        if (topics[0] !== TRANSFER_TOPIC_HEX) continue;
        if (!topics[2]!.endsWith(toHex)) continue;
        if (typeof log.data !== 'string') continue;
        let logValue: bigint;
        try {
          logValue = BigInt(`0x${log.data.replace(/^0x/, '')}`);
        } catch {
          continue;
        }
        if (logValue !== expectedRaw) continue;
        logIndex = i;
        break;
      }
      if (logIndex === null) return { ok: false, reason: 'log_mismatch' };
      if (typeof body.blockNumber !== 'number' || typeof body.blockTimeStamp !== 'number') {
        return { ok: false, reason: 'incomplete_tx_info' };
      }
      return { ok: true, blockNumber: body.blockNumber, blockTime: body.blockTimeStamp, logIndex };
    },
  };
}

export function pairContracts(pairs: readonly Pair[]): string[] {
  return pairs.map((p) => p.contract);
}
