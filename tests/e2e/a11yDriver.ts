import type { Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { KeyboardDriver } from '../../src/qa/a11y/keyboard';
import type { PageApi } from '../../src/qa/a11y/page';
import type { FocusProbe, PageScan } from '../../src/qa/a11y/types';

export const A11Y_SCRIPT = resolve(import.meta.dirname, '../../dist-e2e/qa-a11y.js');

/** Real, trusted key presses for the keyboard checks (#351). The page script is the one the extension injects. */
export async function playwrightDriver(page: Page, url: string, frames: string[] = []): Promise<KeyboardDriver> {
  await page.addInitScript({ path: A11Y_SCRIPT });
  const call = <T>(method: keyof PageApi, ...args: unknown[]): Promise<T> =>
    page.evaluate(([m, a]) => (globalThis as unknown as { __biaQaA11y: Record<string, (...x: unknown[]) => unknown> }).__biaQaA11y[m as string]!(...(a as unknown[])) as never, [method, args] as const);
  return {
    url: async () => page.url(),
    reset: async () => {
      await page.goto('about:blank');
      await page.goto(url);
      await page.bringToFront();
    },
    press: async (key) => {
      await page.keyboard.press(key);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    },
    scan: () => call<PageScan>('scan', { frames }),
    active: () => call<FocusProbe | null>('active'),
    state: (s) => call('state', s),
    styleOf: (s) => call('styleOf', s),
    appearance: async (selector) => {
      const [first, ...rest] = selector.split(' >>> ');
      const target = rest.reduce((l, s) => l.locator(s), page.locator(first!));
      const box = await target.boundingBox({ timeout: 1_000 }).catch(() => null);
      if (!box || box.width < 1 || box.height < 1) return null;
      const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
      const m = 8;
      const clip = { x: Math.max(0, box.x + scroll.x - m), y: Math.max(0, box.y + scroll.y - m), width: box.width + 2 * m, height: box.height + 2 * m };
      // Playwright hides the caret and ends transitions, so only a real change of the page changes the pixels.
      const png = await page.screenshot({ clip, fullPage: true, animations: 'disabled', caret: 'hide' });
      return createHash('sha256').update(png).digest('hex');
    },
  };
}
