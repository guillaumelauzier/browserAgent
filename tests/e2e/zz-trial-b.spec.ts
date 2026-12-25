import { writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

// TRIAL for #414, never to be merged: fails on purpose, to see the final `e2e` check turn red.
test('trial b: fails on purpose', () => {
  writeFileSync(test.info().outputPath('trial-b.txt'), 'synthetic trial b\n');
  expect('trial b').toBe('a failure on purpose');
});
