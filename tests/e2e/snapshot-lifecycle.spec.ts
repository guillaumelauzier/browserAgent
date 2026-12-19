/**
 * #144 DOM snapshot lifecycle in real Chromium through the extension's
 * content script: React-style re-rendering, a sidebar that collapses and
 * comes back, and single-page application navigation (synthetic fixture).
 */
import { expect, test } from './fixtures';
import type { PageSnapshot } from '../../src/shared/types/results';

const refOf = (s: PageSnapshot, name: string) => {
  const e = s.elements.find((x) => x.name === name);
  if (!e) throw new Error(`no element named ${name}`);
  return e.ref;
};

test.describe('snapshot lifecycle (#144)', () => {
  test('a re-rendered control is found again by role and name; a duplicate is never guessed', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/spa.html');
    const snap = (await exec({ type: 'snapshot', tabId })).result as PageSnapshot;
    expect(snap.generation).toBeGreaterThan(0);
    const ref = refOf(snap, 'Show B');
    await page.evaluate(() => (window as unknown as { spa: { renderList: (i: string[]) => void } }).spa.renderList(['A', 'B']));
    const r = await exec({ type: 'click', tabId, target: { ref } });
    expect(r).toMatchObject({ success: true, target: { name: 'Show B', reboundFrom: ref } });
    await expect(page.locator('#log')).toHaveText('B');

    const again = refOf((await exec({ type: 'snapshot', tabId })).result as PageSnapshot, 'Show A');
    await page.evaluate(() => (window as unknown as { spa: { renderList: (i: string[]) => void } }).spa.renderList(['A', 'A']));
    const dup = await exec({ type: 'click', tabId, target: { ref: again } });
    expect(dup).toMatchObject({ success: false, error: { code: 'STALE_REF', details: { reason: 'detached' } } });
    expect(dup.error?.message).not.toMatch(/take a new snapshot/i);
    await expect(page.locator('#log')).toHaveText('B');
  });

  test('a collapsed sidebar link is stale; once the sidebar is back, the link is found again', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/spa.html');
    const snap = (await exec({ type: 'snapshot', tabId })).result as PageSnapshot;
    const settings = refOf(snap, 'Settings');
    expect((await exec({ type: 'click', tabId, target: { ref: refOf(snap, 'Collapse sidebar') } })).success).toBe(true);
    const gone = await exec({ type: 'click', tabId, target: { ref: settings } });
    expect(gone).toMatchObject({ success: false, error: { code: 'STALE_REF', details: { reason: 'detached' } } });
    await page.evaluate(() => (window as unknown as { spa: { renderSidebar: (o: boolean) => void } }).spa.renderSidebar(true));
    expect(await exec({ type: 'click', tabId, target: { ref: settings } })).toMatchObject({ success: true, target: { reboundFrom: settings } });
    await expect(page.locator('#log')).toHaveText('settings');
  });

  test('refs from before a single-page navigation are refused; refs from a new snapshot work', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/spa.html');
    const snap = (await exec({ type: 'snapshot', tabId })).result as PageSnapshot;
    const ref = refOf(snap, 'Show A');
    await page.evaluate(() => (window as unknown as { spa: { go: (p: string) => void } }).spa.go('/spa.html/thread-2'));
    const old = await exec({ type: 'click', tabId, target: { ref } });
    expect(old).toMatchObject({ success: false, error: { code: 'STALE_REF', details: { reason: 'navigated' } } });
    await expect(page.locator('#log')).toHaveText('none');
    const fresh = (await exec({ type: 'snapshot', tabId })).result as PageSnapshot;
    expect(await exec({ type: 'click', tabId, target: { ref: refOf(fresh, 'Show A') } })).toMatchObject({ success: true });
    await expect(page.locator('#log')).toHaveText('A');
  });
});
