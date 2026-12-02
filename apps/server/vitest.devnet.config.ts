import { defineConfig } from 'vitest/config';

// Devnet end to end: needs `npm run setup` and a running backend.
export default defineConfig({ test: { include: ['test/**/*.e2e.test.ts'], testTimeout: 15 * 60_000, fileParallelism: false } });
