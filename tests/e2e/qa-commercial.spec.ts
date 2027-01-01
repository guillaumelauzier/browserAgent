import { expect, FIXTURE, test } from './fixtures';
import { playwrightDriver } from './a11yDriver';
import { observePage } from '../../src/qa/runtime/pageObserver';
import { toSample } from '../../src/qa/runtime/sample';
import { sampleObservations } from '../../src/qa/runtime/observations';
import type { RuntimeTarget } from '../../src/qa/runtime/contract';

const SITE = `${FIXTURE}/qa-commercial`;

for (const [width, broken] of [[1280, false], [390, true], [390, false]] as const) {
  test(`workspace onboarding and receipt at ${width}px (${broken ? 'interrupted persistence' : 'working'})`, async ({ context }) => {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 800 });
    const url = `${SITE}/workspace-setup.html${broken ? '?broken=1' : ''}`;
    const driver = await playwrightDriver(page, url);
    await driver.reset();
    await page.evaluate(() => localStorage.removeItem('synthetic-workspace-code'));
    const initial = await driver.scan();
    const overflows = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    expect(overflows).toBe(broken);
    expect(initial.results.some((r) => r.checkId === 'a11y.title.page' && r.outcome === 'fail')).toBe(broken);
    await driver.press('Tab');
    await expect(page.locator('#nav-toggle')).toBeFocused();
    await driver.press('Enter');
    await expect(page.getByRole('navigation')).toBeVisible();
    await driver.press('Tab');
    await expect(page.getByRole('link')).toBeFocused();
    await driver.press('Tab');
    await expect(page.locator('#setup')).toBeFocused();
    expect(await page.locator('#setup').evaluate((el) => getComputedStyle(el).outlineStyle)).toBe(broken ? 'none' : 'solid');
    await driver.press('Enter');
    await expect(page.locator('#code')).toBeFocused();
    const open = await driver.scan();
    expect(open.results.some((r) => r.checkId === 'a11y.name.dialog' && r.outcome === 'fail')).toBe(broken);
    await driver.press('Shift+Tab');
    await expect(page.locator('#cancel')).toBeFocused();
    await driver.press('Escape');
    await expect(page.locator('#setup')).toBeFocused();
    await driver.press('Enter');
    await driver.press('Enter');
    const invalid = await driver.scan();
    expect(invalid.results.some((r) => r.checkId === 'a11y.error.text' && r.outcome === 'fail')).toBe(broken);
    await page.locator('#code').fill('TEST');
    await driver.press('Enter');
    await expect(page.getByRole('status')).toHaveText('Rehearsal saved.');
    const receipt = await context.newPage();
    await receipt.goto(`${SITE}/receipt.html`);
    await expect(receipt.locator('#receipt')).toHaveText(broken ? 'No saved rehearsal.' : 'Workspace code: TEST');
    await receipt.close();
    await page.close();
  });
}

test('a mounted blank canvas is distinguished from a drawn provisioning diagram', async ({ context }) => {
  const page = await context.newPage();
  const target: RuntimeTarget = { component: 'diagram', selector: '#diagram', kind: 'canvas', signal: { attribute: 'data-state', ready: 'ready', failed: 'failed' } };
  for (const broken of [false, true]) {
    const url = `${SITE}/workspace-setup.html${broken ? '?broken=1' : ''}`;
    await page.goto(url);
    const raw = await page.evaluate(observePage, {
      origin: new URL(url).origin, durationMs: 650, targets: [{ selector: target.selector, pixels: true, signalAttribute: 'data-state' }], limits: { entries: 200, images: 200, videos: 10 },
    });
    if ('refused' in raw) throw new Error(raw.refused);
    const sample = toSample(raw, undefined, { url, build: 'fixture-setup', profile: { name: 'warm', how: 'local synthetic page' }, targets: [target], observedAt: Date.now() });
    const checked = sampleObservations(sample, [target], {
      runId: 'fixture-run', checkId: 'setup', area: 'workspace-setup', projectKey: 'qp_00000000000000000000000000003520', url, userState: 'anonymous', audience: { label: 'reviewers', reach: 'all' },
    }).find((o) => o.rule === 'canvas-draws');
    expect(checked).toMatchObject({ attempts: 1, failures: broken ? 1 : 0 });
  }
  await page.close();
});
