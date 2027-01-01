import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('runs the synthetic certification coordinator contract in an independent Node process', () => {
  const output = execFileSync(process.execPath, ['--test', '--test-reporter=tap', 'scripts/certify-all.test.mjs'], {
    cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8',
  });
  expect(output).toMatch(/^# tests 10$/m);
  expect(output).toMatch(/^# pass 10$/m);
  expect(output).toMatch(/^# fail 0$/m);
  expect(output).toMatch(/^# skipped 0$/m);
});
