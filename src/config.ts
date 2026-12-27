export type Network = 'ethereum' | 'bsc' | 'tron';
export type Token = 'USDT' | 'USDC' | 'PYUSD';
export type EnvironmentName = 'test' | 'production';

export type Pair = {
  readonly network: Network;
  readonly token: Token;
  readonly contract: string;
  readonly decimals: number;
  readonly label: string;
  readonly sourceUrl: string;
  readonly sourceNote: string;
};

export const NETWORKS: readonly Network[] = ['tron', 'bsc', 'ethereum'];

export const MAINNET_PAIRS: readonly Pair[] = [
  {
    network: 'ethereum',
    token: 'USDT',
    contract: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    decimals: 6,
    label: 'USDT (Tether)',
    sourceUrl: 'https://tether.to/en/supported-protocols',
    sourceNote: 'Tether official integration guidelines, Ethereum USDt contract.',
  },
  {
    network: 'ethereum',
    token: 'USDC',
    contract: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    decimals: 6,
    label: 'USDC (Circle)',
    sourceUrl: 'https://www.circle.com/multi-chain-usdc/ethereum',
    sourceNote: 'Circle official multichain USDC page, Ethereum mainnet address.',
  },
  {
    network: 'ethereum',
    token: 'PYUSD',
    contract: '0x6c3ea9036406852006290770BEdFcAbA0e23A0e8',
    decimals: 6,
    label: 'PYUSD (Paxos/PayPal)',
    sourceUrl: 'https://www.paxos.com/pyusd',
    sourceNote: 'Paxos official PYUSD page, Ethereum native contract.',
  },
  {
    network: 'bsc',
    token: 'USDT',
    contract: '0x55d398326f99059fF775485246999027B3197955',
    decimals: 18,
    label: 'USDT (Binance-pegged)',
    sourceUrl: 'https://bscscan.com/token/0x55d398326f99059fF775485246999027B3197955',
    sourceNote: 'Binance-pegged BSC-USD; NOT listed on Tether official protocols page. Verify against Binance official listing before production.',
  },
  {
    network: 'bsc',
    token: 'USDC',
    contract: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
    decimals: 18,
    label: 'USDC (Binance-pegged)',
    sourceUrl: 'https://bscscan.com/token/0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
    sourceNote: 'Binance-pegged BSC USDC; not in Circle native-USDC chain list. Verify against Binance official listing before production.',
  },
  {
    network: 'tron',
    token: 'USDT',
    contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    decimals: 6,
    label: 'USDT (Tether TRC-20)',
    sourceUrl: 'https://tether.to/en/supported-protocols',
    sourceNote: 'Tether official integration guidelines, Tron USDt contract.',
  },
] as const;

export const TESTNET_CONTRACT_ENV_KEYS: Readonly<Record<Network, Partial<Record<Token, string>>>> = {
  ethereum: {
    USDT: 'TEST_ETH_USDT_CONTRACT',
    USDC: 'TEST_ETH_USDC_CONTRACT',
    PYUSD: 'TEST_ETH_PYUSD_CONTRACT',
  },
  bsc: {
    USDT: 'TEST_BSC_USDT_CONTRACT',
    USDC: 'TEST_BSC_USDC_CONTRACT',
  },
  tron: {
    USDT: 'TEST_TRON_USDT_CONTRACT',
  },
};

// Testnet pairs have NO hardcoded contracts: they are read from environment
// variables so that no unverified or real addresses live in source or fixtures.
export const TESTNET_DECIMALS: Readonly<Record<Network, Partial<Record<Token, number>>>> = {
  ethereum: { USDT: 6, USDC: 6, PYUSD: 6 },
  bsc: { USDT: 18, USDC: 18 },
  tron: { USDT: 6 },
};

export const TESTNET_LABELS: Readonly<Record<Network, string>> = {
  ethereum: 'Sepolia (TEST)',
  bsc: 'BSC Testnet (TEST)',
  tron: 'TRON Nile (TEST)',
};

export type ProviderUrls = {
  readonly alchemyEvm: (network: Network) => string | null;
  readonly trongrid: string;
};

export function getProviderUrls(env: EnvBindings): ProviderUrls {
  const key = env.ALCHEMY_API_KEY;
  const isTest = env.ENVIRONMENT === 'test';
  const alchemyBase: Record<'ethereum' | 'bsc', string> = isTest
    ? {
        ethereum: 'https://eth-sepolia.g.alchemy.com/v2',
        bsc: 'https://bnb-testnet.g.alchemy.com/v2',
      }
    : {
        ethereum: 'https://eth-mainnet.g.alchemy.com/v2',
        bsc: 'https://bnb-mainnet.g.alchemy.com/v2',
      };
  return {
    alchemyEvm: (network) => {
      if (network === 'tron' || !key) return null;
      return `${alchemyBase[network]}/${key}`;
    },
    trongrid: isTest ? 'https://nile.trongrid.io' : 'https://api.trongrid.io',
  };
}

export function getPairs(env: EnvBindings): Pair[] {
  if (env.ENVIRONMENT === 'production') {
    if (env.CONFIRM_MAINNET_CONTRACTS !== 'true') {
      return [];
    }
    return [...MAINNET_PAIRS];
  }
  const pairs: Pair[] = [];
  for (const key of Object.keys(TESTNET_CONTRACT_ENV_KEYS) as Network[]) {
    for (const [token, envKey] of Object.entries(TESTNET_CONTRACT_ENV_KEYS[key]) as [Token, string][]) {
      const contract = env[envKey as keyof EnvBindings];
      if (typeof contract !== 'string' || contract.trim() === '') continue;
      pairs.push({
        network: key,
        token,
        contract: contract.trim(),
        decimals: TESTNET_DECIMALS[key][token] ?? 6,
        label: `${token} on ${TESTNET_LABELS[key]}`,
        sourceUrl: '',
        sourceNote: 'Test token — verify from official issuer testnet faucet.',
      });
    }
  }
  return pairs;
}

export function findPair(env: EnvBindings, network: Network, token: Token): Pair | undefined {
  return getPairs(env).find((p) => p.network === network && p.token === token);
}

export function pairKey(network: Network, token: Token): string {
  return `${network}:${token}`;
}

export type EnvBindings = {
  DB: D1Database;
  ASSETS: Fetcher;
  ENVIRONMENT: EnvironmentName;
  MAX_REQUESTS_PER_RUN?: string;
  ALERT_STALE_MINUTES?: string;
  ALCHEMY_API_KEY?: string;
  TRONGRID_API_KEY?: string;
  RECEIVING_ADDRESS_EVM?: string;
  RECEIVING_ADDRESS_TRON?: string;
  TEST_RECEIVING_ADDRESS_EVM?: string;
  TEST_RECEIVING_ADDRESS_TRON?: string;
  WEBSITE_API_KEY?: string;
  WEBHOOK_SIGNING_SECRET?: string;
  WEBSITE_WEBHOOK_URL?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_POLICY_AUD?: string;
  ALERT_WEBHOOK_URL?: string;
  CONFIRM_MAINNET_CONTRACTS?: string;
  TEST_ETH_USDT_CONTRACT?: string;
  TEST_ETH_USDC_CONTRACT?: string;
  TEST_ETH_PYUSD_CONTRACT?: string;
  TEST_BSC_USDT_CONTRACT?: string;
  TEST_BSC_USDC_CONTRACT?: string;
  TEST_TRON_USDT_CONTRACT?: string;
};

export const PAYMENT_WINDOW_MS = 30 * 60 * 1000;
export const LOCK_RETENTION_MS = 24 * 60 * 60 * 1000;
export const MAX_OUTSIDE_REQUESTS = 48; // < 50 free-plan subrequest limit
export const CRON_INTERVAL_MS = 60 * 1000;
export const BSC_FINALITY_FALLBACK_BLOCKS = 15; // ~45s on 3s BSC blocks

export const UNITS_PER_USD = 10_000; // amounts stored as integer units of 0.0001
export const OFFSET_MIN_UNITS = 1; // 0.0001
export const OFFSET_MAX_UNITS = 99; // 0.0099

export const EVM_NETWORKS = ['ethereum', 'bsc'] as const;
export const NETWORK_LABELS: Readonly<Record<Network, string>> = {
  ethereum: 'Ethereum',
  bsc: 'BNB Smart Chain',
  tron: 'TRON',
};

export function getMainnetPair(network: Network, token: Token): Pair | undefined {
  return MAINNET_PAIRS.find((p) => p.network === network && p.token === token);
}
