import { writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

// TRIAL for #414, never to be merged: fails on purpose, to see the final `e2e` check turn red.
test('trial a: fails on purpose', () => {
  writeFileSync(test.info().outputPath('trial-a.txt'), 'synthetic trial a\n');
  expect('trial a').toBe('a failure on purpose');
});
