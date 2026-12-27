import { defineConfig } from 'vitest/config';

// The Workers test pool requires the native workerd binary. On platforms without
// a workerd build (e.g. Android/arm64 Termux), set VITEST_POOL=node to run the
// same suite against a WASM SQLite D1 adapter in Node. CI/deployment always uses
// the Workers pool.
const useNodePool = process.env.VITEST_POOL === 'node';

const nodeConfig = defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    testTimeout: 15_000,
    pool: 'forks',
    maxWorkers: 1,
    fileParallelism: false,
  },
});

const workersConfig = async () => {
  // Imported lazily so the node pool does not load workerd on unsupported platforms.
  const { cloudflareTest } = await import('@cloudflare/vitest-pool-workers');
  return defineConfig({
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          bindings: {
            ENVIRONMENT: 'test',
            MAX_REQUESTS_PER_RUN: '48',
            ALERT_STALE_MINUTES: '10',
          },
        },
      }),
    ],
    test: {
      include: ['tests/**/*.test.ts'],
      setupFiles: ['tests/setup.ts'],
      testTimeout: 15_000,
    },
  });
};

export default useNodePool ? nodeConfig : workersConfig();
