import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

/** Synthetic benchmarks (#59): `npm run bench:loop`, `bench:recovery`, `bench:idb`. Not part of `npm test`. */
export default defineConfig({
  resolve: { alias: { '@': resolve(import.meta.dirname, 'src') } },
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/perf/**/*.perf.test.ts'],
    testTimeout: 300_000,
    fileParallelism: false,
    pool: 'forks',
    // Lets the benchmark collect garbage before each measurement (peak heap is otherwise noise from earlier runs).
    execArgv: ['--expose-gc'],
  },
});
