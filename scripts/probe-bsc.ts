/**
 * BNB Smart Chain data check (brief step 3).
 *
 * Proves whether Alchemy's `alchemy_getAssetTransfers` returns incoming BEP-20
 * transfers on BNB Smart Chain on the current plan. Needs ALCHEMY_API_KEY.
 *
 * Usage:
 *   ALCHEMY_API_KEY=... npm run probe:bsc
 * Optional overrides:
 *   BSC_PROBE_ADDRESS   recipient address to query (default: a busy BSC wallet)
 *   BSC_PROBE_CONTRACT  BEP-20 contract to filter (default: BSC-pegged USDT)
 *   BSC_PROBE_BLOCKS    block window to scan (default: 2000)
 *
 * Exit codes: 0 = pass, 1 = check failed, 2 = missing key.
 */

const BSC_MAINNET_USDT = '0x55d398326f99059fF775485246999027B3197955';
const DEFAULT_PROBE_ADDRESS = '0x8894E0a0c962CB723c1976a4421c95949bE2D4E3';

async function main(): Promise<number> {
  const key = process.env.ALCHEMY_API_KEY?.trim();
  if (!key) {
    console.error('ALCHEMY_API_KEY is not set. Run: ALCHEMY_API_KEY=... npm run probe:bsc');
    return 2;
  }
  const address = (process.env.BSC_PROBE_ADDRESS ?? DEFAULT_PROBE_ADDRESS).trim();
  const contract = (process.env.BSC_PROBE_CONTRACT ?? BSC_MAINNET_USDT).trim();
  const windowBlocks = Number.parseInt(process.env.BSC_PROBE_BLOCKS ?? '2000', 10) || 2000;
  const url = `https://bnb-mainnet.g.alchemy.com/v2/${key}`;

  let id = 0;
  async function rpc(method: string, params: unknown[]): Promise<unknown> {
    const started = Date.now();
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const body = (await response.json()) as { result?: unknown; error?: { code?: number; message?: string } };
    console.log(`  ${method} -> HTTP ${response.status} in ${Date.now() - started}ms`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (body.error) throw new Error(`RPC error ${body.error.code ?? ''}: ${body.error.message ?? 'unknown'}`);
    return body.result;
  }

  console.log('BSC data check via Alchemy alchemy_getAssetTransfers');
  console.log(`  recipient: ${address}`);
  console.log(`  contract:  ${contract}`);

  const latestHex = (await rpc('eth_blockNumber', [])) as string;
  const latest = Number.parseInt(latestHex, 16);
  if (!Number.isSafeInteger(latest)) throw new Error('Could not read BSC block number');
  const fromBlock = Math.max(0, latest - windowBlocks);
  console.log(`  blocks:    ${fromBlock}..${latest}`);

  const filter = {
    fromBlock: `0x${fromBlock.toString(16)}`,
    toBlock: `0x${latest.toString(16)}`,
    toAddress: address,
    contractAddresses: [contract],
    category: ['erc20'],
    order: 'asc',
    withMetadata: false,
    excludeZeroValue: true,
    maxCount: '0x3e8',
  };
  const result = (await rpc('alchemy_getAssetTransfers', [filter])) as {
    transfers?: Array<{ hash?: string; blockNum?: string; from?: string; to?: string; rawContract?: { value?: string; address?: string } }>;
    pageKey?: string;
  };
  const transfers = result?.transfers ?? [];
  console.log(`  returned ${transfers.length} incoming BEP-20 transfer(s)${result?.pageKey ? ' (more pages available)' : ''}`);
  for (const t of transfers.slice(0, 3)) {
    console.log(`    ${t.hash} block ${t.blockNum} from ${t.from} value ${t.rawContract?.value}`);
  }
  if (transfers.length === 0) {
    console.error('FAIL: no transfers returned for this window/address. Try a larger BSC_PROBE_BLOCKS or another BSC_PROBE_ADDRESS.');
    return 1;
  }
  console.log('PASS: Alchemy returned incoming BEP-20 transfers on BSC.');
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error('FAIL:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
