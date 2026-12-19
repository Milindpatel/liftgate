import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const source = (name: string) =>
  fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  // Test against source, so `npm test` never sees a stale build.
  resolve: { alias: { '@liftgate/engine': source('engine'), '@liftgate/sdk': source('sdk') } },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/server/test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Integration test files share one database.
    fileParallelism: false,
  },
});
