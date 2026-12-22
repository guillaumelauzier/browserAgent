import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';

const INSTALL_MESSAGE = [
  'E2E preflight: the pinned Playwright Chromium executable is missing or not executable.',
  'From the repository root, run: npx playwright install chromium',
  'Then rerun: npm run test:e2e',
  'No E2E test bodies ran. This is a setup failure, not an extension regression.',
].join('\n');

/** Check the bundled Chromium executable used by the E2E persistent context. */
export async function assertChromiumExecutable(executablePath: string): Promise<void> {
  try {
    if (!(await stat(executablePath)).isFile()) throw new Error('Not a file');
    await access(executablePath, constants.X_OK);
  } catch {
    // Do not echo the local home/cache path or install anything automatically.
    throw new Error(INSTALL_MESSAGE);
  }
}

/** Playwright invokes this once before running tests (not when listing them). */
export default async function globalSetup(): Promise<void> {
  const { chromium } = await import('@playwright/test');
  await assertChromiumExecutable(chromium.executablePath());
}
