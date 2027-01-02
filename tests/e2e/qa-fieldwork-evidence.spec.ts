import { expect, test } from '@playwright/test';
import { FIXTURE } from './fixtures';
import { playwrightDriver } from './a11yDriver';
import { bundle, PlaywrightPort } from './fixtures/qa-visual/playwrightPort';
import { runKeyboardChecks } from '../../src/qa/a11y/keyboard';
import type { AudienceProfile, EvaluationResult } from '../../src/qa/content/contract';
import { sampleObservations } from '../../src/qa/runtime/observations';
import type { PageCapture, PageErrorCapture } from '../../src/qa/runtime/contract';
import { toSample } from '../../src/qa/runtime/sample';
import { runVisualChecks } from '../../src/qa/visual/runVisualChecks';
import type { QaScope } from '../../src/qa/types';

const path = `${FIXTURE}/qa-fieldwork`;
const site = (seeded: boolean) => `${path}/index.html?build=${seeded ? 'seeded' : 'working'}`;
const widths = [1280, 768, 390];
const readOnly: QaScope = { check: async ({ url, action }) => url.startsWith(`${path}/`) && ['observe', 'navigate'].includes(action) ? { ok: true } : { ok: false, code: 'FIXTURE_SCOPE', reason: 'Read-only synthetic site' } };
const trusted: QaScope = { check: async ({ url, action }) => url.startsWith(`${path}/`) && action !== 'mutate' ? { ok: true } : { ok: false, code: 'FIXTURE_SCOPE', reason: 'Synthetic keyboard fixture' } };

const audience: AudienceProfile = {
  id: 'bring-a-bicycle', label: 'Workshop visitors', locale: 'en-GB', stage: 'comparing' as const,
  goals: [{ id: 'turnaround', text: 'Learn when a bicycle can be worked on.', topic: 'capability' as const, terms: ['turnaround'] }],
  objections: [], vocabulary: { uses: [], avoids: [] },
};

let measureScript: string;
let contentScript: string;
let runtimeScript: string;
test.beforeAll(async () => {
  [measureScript, contentScript, runtimeScript] = await Promise.all([
    bundle('src/qa/visual/measure.ts', 'BiaMeasure'),
    bundle('tests/e2e/fixtures/qa-fieldwork/content.ts', 'FieldworkContent'),
    bundle('src/qa/runtime/pageObserver.ts', 'FieldworkRuntime'),
  ]);
});

test('seeded faults and clean controls across desktop, tablet and phone', async ({ context }) => {
  test.setTimeout(60_000);
  await context.route(`${path}/availability?*`, (route) => route.fulfill({ status: route.request().url().endsWith('seeded') ? 503 : 200, json: { slots: [] } }));
  await context.route(`${path}/optional`, (route) => route.fulfill({ status: 404, json: {} }));
  const misses: string[] = [];
  let tp = 0;
  let tn = 0;
  const score = (name: string, detected: boolean, expected: boolean) => {
    if (detected !== expected) misses.push(`${name}: ${detected ? 'false positive' : 'miss'}`);
    else if (detected) tp++;
    else tn++;
  };
  for (const width of widths) {
    for (const seeded of [true, false]) {
      const page = await context.newPage();
      try {
        const url = site(seeded);
        await page.setViewportSize({ width, height: 800 });
        await page.goto(url);
        await page.bringToFront();
        const { results } = await runVisualChecks({ runId: 'fieldwork-check', measure: { observeMs: 0 } }, { scope: readOnly, browser: await PlaywrightPort.open(page, measureScript), now: Date.now });
        score(`${width} layout`, results.some((r) => r.checkId === 'visual.overflow' && r.outcome === 'fail'), seeded && width < 820);
        await page.evaluate(contentScript);
        await page.evaluate(runtimeScript);
        const { viewport, content } = await page.evaluate((profile) => (globalThis as unknown as {
          FieldworkContent: { reviewPage(doc: Document, audience: AudienceProfile): Promise<{ viewport: { width: number }; content: EvaluationResult }> };
        }).FieldworkContent.reviewPage(document, profile), audience);
        expect(viewport.width).toBe(width);
        if (!content.ok) throw new Error(content.message);
        score(`${width} link`, content.evaluation.recommendations.some((r) => r.code === 'dead-cta' && r.existing.quote === 'View repair slots'), seeded);
        expect(content.evaluation.answers.find((a) => a.question === 'task')?.statement).toMatch(/completion needs? a separate check/);
        const { raw, errors } = await page.evaluate(async () => {
          const browser = globalThis as unknown as {
            FieldworkRuntime: {
              observePage(options: import('../../src/qa/runtime/contract').ObserverOptions): Promise<PageCapture | { refused: string }>;
              watchPageErrors(origin: string, durationMs: number, max: number, event: string): Promise<PageErrorCapture | null>;
            };
            checkAvailability(): Promise<number>;
            requestOptionalBrochure(): Promise<number>;
            renderLocalPreview(): void;
          };
          const origin = location.origin;
          const errorWatch = browser.FieldworkRuntime.watchPageErrors(origin, 700, 20, 'fieldwork-stop');
          const observation = browser.FieldworkRuntime.observePage({ origin, durationMs: 700, targets: [], limits: { entries: 100, images: 25, videos: 5 } });
          setTimeout(() => browser.renderLocalPreview(), 30);
          await Promise.all([browser.checkAvailability(), browser.requestOptionalBrochure()]);
          return { raw: await observation, errors: await errorWatch };
        });
        if ('refused' in raw) throw new Error(raw.refused);
        const sample = toSample(raw, errors ?? undefined, { url, build: seeded ? 'seeded' : 'working', profile: { name: 'warm', how: 'local synthetic fixture' }, targets: [], observedAt: Date.now() });
        const observations = sampleObservations(sample, [], { runId: 'fieldwork-check', checkId: 'fieldwork-page', area: 'repairs', projectKey: 'qp_00000000000000000000000000003520', url, userState: 'anonymous', audience: { label: 'Workshop visitors', reach: 'all' } });
        score(`${width} request`, observations.some((o) => o.rule === 'review-request-error' && o.basis === 'heuristic' && o.actual.includes('HTTP 503')), seeded);
        score(`${width} script`, observations.some((o) => o.rule === 'no-uncaught-errors' && o.failures > 0), seeded);
        expect(sample.requestErrors?.some((r) => r.asset.path.endsWith('/optional') && r.status === 404)).toBe(true);
        expect(observations.some((o) => o.rule === 'files-load' && o.failures > 0)).toBe(false);
      } finally { await page.close(); }
    }
  }
  console.log(JSON.stringify({ matrix: 'fieldwork', tp, tn, fp: misses.filter((m) => m.endsWith('false positive')).length, fn: misses.filter((m) => m.endsWith('miss')).length }));
  expect(misses).toEqual([]);
  expect({ tp, tn }).toEqual({ tp: 11, tn: 13 });
});

test('trusted keys stay with the opener and report a disappearing dialog as untested', async ({ context }) => {
  test.setTimeout(45_000);
  for (const seeded of [true, false]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 768, height: 800 });
      await page.goto(site(seeded));
      const driver = await playwrightDriver(page, site(seeded));
      const report = await runKeyboardChecks({ overlays: [
        { kind: 'menu', opener: '#menu-toggle', overlay: '#workshop-nav' },
        { kind: 'dialog', opener: '#details', overlay: '#visit-dialog', close: '#close' },
      ] }, { scope: trusted, driver, now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
      expect(report.results).toEqual(expect.arrayContaining([expect.objectContaining({ checkId: 'a11y.keyboard.activation', outcome: 'pass', elements: [expect.objectContaining({ selector: '#menu-toggle' })] })]));
      const containment = report.results.find((r) => r.checkId === 'a11y.keyboard.overlay-focus' && r.elements?.[0]?.selector === '#visit-dialog');
      expect(containment?.outcome).toBe(seeded ? 'untested' : 'pass');
      await expect(page.locator('#hours')).toBeHidden();
      expect(await page.evaluate(() => sessionStorage.getItem('synthetic-unrelated-activation'))).toBeNull();
    } finally { await page.close(); }
  }
});
