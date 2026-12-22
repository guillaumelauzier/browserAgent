// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertChromiumExecutable } from '../../playwright.preflight';

describe('E2E Chromium preflight', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'bia-preflight-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('reports missing Chromium as a setup failure with the install command', async () => {
    const missing = join(dir, 'missing-chromium');
    await expect(assertChromiumExecutable(missing)).rejects.toThrow('npx playwright install chromium');
    await expect(assertChromiumExecutable(missing)).rejects.toThrow('No E2E test bodies ran');
  });

  it('rejects directories instead of treating existence as installation', async () => {
    await expect(assertChromiumExecutable(dir)).rejects.toThrow('E2E preflight');
  });

  it('accepts an executable file without launching or downloading it', async () => {
    const binary = join(dir, 'chromium');
    await writeFile(binary, 'synthetic', { mode: 0o700 });
    await expect(assertChromiumExecutable(binary)).resolves.toBeUndefined();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('rejects a non-executable file on POSIX', async () => {
    const binary = join(dir, 'chromium');
    await writeFile(binary, 'synthetic');
    await chmod(binary, 0o600);
    await expect(assertChromiumExecutable(binary)).rejects.toThrow('E2E preflight');
  });
});
