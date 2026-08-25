import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@autosdlc/core': resolve(import.meta.dirname, 'packages/core/src/index.ts'),
      '@autosdlc/runner': resolve(import.meta.dirname, 'packages/runner/src/index.ts'),
      '@autosdlc/connectors': resolve(import.meta.dirname, 'packages/connectors/src/index.ts'),
      '@autosdlc/agents': resolve(import.meta.dirname, 'packages/agents/src/index.ts'),
      '@autosdlc/orchestrator': resolve(import.meta.dirname, 'packages/orchestrator/src/index.ts'),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
  },
});
