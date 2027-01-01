import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { build } from 'vite';
import { expect, FIXTURE, test } from './fixtures';
import type { AuditEntry } from '../../src/shared/types/messages';
import type { JourneyDefinition, JourneyReport } from '../../src/qa/journeys/types';
import { billingDenied, communityPost, communityPreview, dashboardReset, editorDraft, editorSave, editorUndo, gallerySearch, playerCaptions } from '../fixtures/qaJourneys';

/**
 * QA journeys through the real extension (#349). Running one from the panel is in
 * qa-journey-panel.spec.ts. Here the journey module is evaluated in an extension page, for many journeys and answers of
 * the scope, and drives the real background controller: policy, approvals, content script,
 * audit and the IndexedDB store are the extension's own. The scope is a fake that allows the loopback fixtures.
 */
let bundle = '';
test.beforeAll(async () => {
  const root = resolve(import.meta.dirname, '../..');
  const out = await build({ root, configFile: false, logLevel: 'silent', resolve: { alias: { '@': resolve(root, 'src') } }, build: { write: false, minify: false, lib: { entry: resolve(root, 'src/qa/journeys/index.ts'), formats: ['iife'], name: '__qaJourneys' } } });
  const first = Array.isArray(out) ? out[0]! : out;
  if (!('output' in first)) throw new Error('no bundle');
  bundle = first.output[0].code;
});

const origin = FIXTURE;
const PASSED = { outcome: 'pass', teardown: { state: 'done' } };

/** Puts a runner on the extension page. `refuse`: what the fake scope answers no to. */
async function host(panel: Page, refuse: string[] = []): Promise<void> {
  await panel.evaluate(`${bundle}\n;globalThis.__qaJourneys = __qaJourneys;`);
  await panel.evaluate(
    ({ origin, refuse }) => {
      const q = (globalThis as unknown as { __qaJourneys: typeof import('../../src/qa/journeys') }).__qaJourneys;
      let db: Promise<IDBDatabase> | undefined;
      const runner = new q.JourneyRunner({
        scope: { check: async ({ url, action }) => (new URL(url).origin !== origin ? { ok: false, code: 'OTHER_SITE', reason: 'only the test site' } : refuse.includes(action) ? { ok: false, code: 'READ_ONLY_SITE', reason: `no ${action} here` } : { ok: true }) },
        executeAction: async (action) => {
          const r = await chrome.runtime.sendMessage({ type: 'executeAction', action, initiator: 'workflow' });
          if (!r?.ok) throw new Error(r?.error?.message ?? 'no answer');
          return r.data;
        },
        getTab: async (id) => {
          const t = await chrome.tabs.get(id).catch(() => undefined);
          return t && { id, windowId: t.windowId, url: t.url ?? '', title: t.title ?? '', active: t.active, status: t.status === 'loading' ? 'loading' : 'complete', agentControlled: true };
        },
        store: new q.IndexedDbJourneyStore(() => (db ??= q.openJourneyDatabase())),
      });
      Object.assign(globalThis, { __runner: runner });
    },
    { origin, refuse },
  );
}

const runAt = (panel: Page, definition: JourneyDefinition, baseUrl: string, tabId: number, minimize = false): Promise<JourneyReport> =>
  panel.evaluate((i) => (globalThis as unknown as { __runner: import('../../src/qa/journeys').JourneyRunner }).__runner.run(i), { definition, baseUrl, tabId, minimize });

const run = (panel: Page, definition: JourneyDefinition, site: string, tabId: number, minimize = false): Promise<JourneyReport> =>
  runAt(panel, definition, `${origin}/qa-journeys/${site}`, tabId, minimize);

for (const site of ['tool-locker', 'studio-calendar'] as const) {
  test(`${site}: a confirmation proves persistence only when the server record changes`, async ({ context, panel, send, openFixture }) => {
    test.setTimeout(90_000);
    await send({ type: 'updateSettings', patch: { executionMode: 'autonomous' } });
    await host(panel);
    const { tabId } = await openFixture('/index.html');
    const locker = site === 'tool-locker';
    const slot = locker ? { role: 'radio', name: 'Locker 7' } : { role: 'button', name: 'Studio 4' };
    const confirm = { kind: 'text' as const, contains: 'Reservation confirmed' };
    const definition: JourneyDefinition = {
      schemaVersion: 1, id: site, name: site, version: 1, start: '{{baseUrl}}/reserve', budgetMs: 30_000,
      steps: [{ id: 'reserve', effect: 'mutates', action: { type: 'click', target: { role: 'button', name: 'Reserve' } }, expect: [confirm] }],
      goal: {
        description: 'The reservation is stored.', checks: [confirm], budgetMs: 3_000,
        readBack: {
          via: locker ? 'reload' : { url: '{{baseUrl}}/calendar' },
          checks: [{ kind: 'element', target: slot, disabled: true }],
        },
      },
    };

    for (const shouldStore of [true, false]) {
      const base = `${origin}/qa-readback/${site}/${shouldStore ? 'control' : 'seeded'}`;
      let stored = false;
      let writes = 0;
      // The response and banner are identical in both variants. Only the server record differs.
      await context.route(`${base}/**`, async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/commit') && route.request().method() === 'POST') {
          writes++;
          stored = shouldStore;
          await route.fulfill({ json: { confirmed: true } });
          return;
        }
        const slotMarkup = locker
          ? `<label style="position:relative">Locker 7<input type="radio" style="position:absolute;inset:0;opacity:0" ${stored ? 'disabled' : ''}></label>`
          : `<div role="button" aria-disabled="${stored}" tabindex="0">Studio 4</div>`;
        const reservation = `<button id="reserve">Reserve</button><output id="message"></output>
          <script>document.getElementById('reserve').onclick = async () => {
            await fetch('commit', { method: 'POST' });
            document.getElementById('message').textContent = 'Reservation confirmed';
          };</script>`;
        const body = path.endsWith('/embedded') ? slotMarkup
          : path.endsWith('/calendar') ? '<iframe title="Studio availability" src="embedded"></iframe>'
          : locker ? `<div id="availability"></div>
            <script>document.getElementById('availability').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(slotMarkup)};</script>${reservation}`
          : reservation;
        await route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'cache-control': 'no-store' }, body: `<!doctype html><html lang="en"><title>Booking test</title><body>${body}</body></html>` });
      });

      const running = runAt(panel, definition, base, tabId);
      let approvalId: string | undefined;
      await expect.poll(async () => {
        const pending = await send<{ id: string }[]>({ type: 'getPendingApprovals' });
        approvalId = pending.ok ? pending.data[0]?.id : undefined;
        return approvalId;
      }, { timeout: 15_000 }).toBeDefined();
      expect(writes).toBe(0);
      expect(await send({ type: 'resolveApproval', id: approvalId!, approved: true })).toMatchObject({ ok: true, data: true });
      const report = await running;
      if (shouldStore) {
        expect(report, report.summary).toMatchObject({ outcome: 'pass' });
      } else {
        expect(report, report.summary).toMatchObject({
          outcome: 'fail',
          failed: { phase: 'read_back', actual: expect.stringContaining('is enabled') },
        });
      }
      expect(writes).toBe(1);
      expect(stored).toBe(shouldStore);
    }
  });
}

test.describe('QA journeys (real extension, synthetic site)', () => {
  test.beforeEach(async ({ send }) => {
    await send({ type: 'updateSettings', patch: { executionMode: 'autonomous' } });
  });

  test('every journey passes on the clean pages and names the seeded defect on the broken ones', async ({ panel, send, openFixture }) => {
    test.setTimeout(240_000);
    const { tabId } = await openFixture('/index.html');
    await host(panel);
    const show = (r: JourneyReport) => `${r.journeyId}: ${r.summary} | teardown: ${r.teardown.message}`;

    for (const j of [editorSave, editorUndo, editorDraft, gallerySearch, playerCaptions, dashboardReset, billingDenied, communityPreview]) {
      const r = await run(panel, j, 'clean', tabId);
      expect(r, show(r)).toMatchObject(PASSED);
      expect(r.metrics).toMatchObject({ stepCount: j.steps.length, approvalWaitMs: 0 });
      expect(r.metrics.timeOnTaskMs).toBeGreaterThan(0);
    }

    const broken: [JourneyDefinition, string, Record<string, unknown>][] = [
      // The page lists the document and says "Saved"; only the reload shows that nothing was stored.
      [editorSave, 'broken', { phase: 'read_back', expected: '1 visible link "Sample note"', actual: '0 are visible' }],
      [editorDraft, 'broken-2', { phase: 'steps', stepId: 'back' }],
      [gallerySearch, 'broken', { phase: 'steps', stepId: 'birds', expected: 'no visible link "Red fox"' }],
      [playerCaptions, 'broken', { phase: 'goal', expected: 'the page shows "A bell rings"' }],
      // Reset looks right on the screen; the stored value is still the old one.
      [dashboardReset, 'broken', { phase: 'read_back', expected: 'the page shows "Showing 10 rows"' }],
      [billingDenied, 'broken', { phase: 'steps', stepId: 'billing', expected: 'never: the text "Invoices" is shown' }],
      [communityPreview, 'broken-2', { phase: 'read_back', expected: 'no visible link "A fictional hello"' }],
    ];
    for (const [j, site, failed] of broken) {
      // Long enough for these pages on a busy machine; the default would only make the failures slower to report.
      const quick = { ...j, goal: { ...j.goal, budgetMs: 3_000 }, steps: j.steps.map((s) => ({ ...s, budgetMs: 4_000 })) };
      const r = await run(panel, quick, site, tabId);
      expect(r, show(r)).toMatchObject({ outcome: 'fail', failed, teardown: { state: 'done' } });
    }

    const audit = await send<AuditEntry[]>({ type: 'getAuditLog' });
    expect(audit.ok && audit.data.some((e) => e.initiator === 'workflow' && e.actionType === 'click' && e.outcome === 'success')).toBe(true);
  });

  test('shortens a reproduction by running the broken journey again on reset data', async ({ panel, openFixture }) => {
    test.setTimeout(180_000);
    const { tabId } = await openFixture('/index.html');
    await host(panel);
    const steps = editorSave.steps.map((s) => (s.id === 'save' ? { ...s, budgetMs: 2_500 } : s));
    const r = await run(panel, { ...editorSave, steps }, 'broken-3', tabId, true);
    expect(r).toMatchObject({ outcome: 'fail', failed: { stepId: 'save', position: 5, expected: 'the page shows "Saved "Sample note""' }, teardown: { state: 'done' } });
    // Waiting for the empty list, the Format button and the empty save are not needed; the title is.
    expect(r.reproduction).toMatchObject({ minimized: true });
    expect(r.reproduction!.stepIds).toContain('title');
    expect(r.reproduction!.stepIds).not.toContain('no-title');
    expect(r.reproduction!.stepIds.at(-1)).toBe('save');
  });

  test('sending goes through the approval gate, and a duplicate shows in the count', async ({ panel, send, openFixture }) => {
    test.setTimeout(120_000);
    const { page, tabId } = await openFixture('/index.html');
    await host(panel);
    const decide = async (approved: boolean, during?: () => Promise<void>) => {
      let id = '';
      await expect.poll(async () => {
        const p = await send<{ id: string; summary: string }[]>({ type: 'getPendingApprovals' });
        id = p.ok ? (p.data[0]?.id ?? '') : '';
        return id;
      }, { timeout: 20_000 }).not.toBe('');
      await during?.();
      await send({ type: 'resolveApproval', id, approved });
    };
    const posts = () => page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.endsWith(':posts')).flatMap(([, v]) => JSON.parse(v) as string[]).length);

    const rejected = run(panel, { ...communityPost, teardown: undefined, resettable: undefined }, 'clean', tabId);
    await decide(false);
    expect(await rejected).toMatchObject({ outcome: 'untested', failed: { stepId: 'post' }, metrics: { abandonedAt: { reason: 'refused' } } });
    expect(await posts()).toBe(0);

    const clean = run(panel, communityPost, 'clean', tabId);
    await decide(true, async () => expect(await posts()).toBe(0));
    const ok = await clean;
    expect(ok, ok.summary).toMatchObject(PASSED);
    expect(ok.metrics.approvalWaitMs).toBeGreaterThan(0);

    const twice = run(panel, communityPost, 'broken', tabId);
    await decide(true);
    expect(await twice).toMatchObject({ outcome: 'fail', failed: { phase: 'read_back', expected: '1 visible link "A fictional hello"', actual: '2 are visible' } });
  });

  test('a scope that allows no changes stops before the submit and before the teardown', async ({ panel, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    await host(panel, ['mutate']);
    const r = await run(panel, editorUndo, 'clean', tabId);
    expect(r).toMatchObject({ outcome: 'untested', failed: { stepId: 'save' }, teardown: { state: 'refused' } });
    expect(r.failed!.actual).toContain('READ_ONLY_SITE');
    await expect(page.getByText('No documents yet')).toBeVisible();
    await expect(page.locator('#title')).toHaveValue('Sample note');
  });

  test('a lost runner or tab in the middle of a submit is uncertain, and nothing is sent again', async ({ panel, send, context, openFixture }) => {
    test.setTimeout(120_000);
    const { page, tabId } = await openFixture('/index.html');
    await host(panel);
    // The runner's page is reloaded while the submit waits for its approval: the run is gone, its record is not.
    void run(panel, communityPost, 'clean', tabId).catch(() => undefined);
    await expect.poll(async () => {
      const p = await send<unknown[]>({ type: 'getPendingApprovals' });
      return p.ok && p.data.length;
    }, { timeout: 20_000 }).toBe(1);
    await panel.reload();
    const pending = await send<{ id: string }[]>({ type: 'getPendingApprovals' });
    await host(panel);
    const recovered = await panel.evaluate(() => (globalThis as unknown as { __runner: import('../../src/qa/journeys').JourneyRunner }).__runner.recover());
    expect(recovered).toMatchObject([{ outcome: 'uncertain', failed: { stepId: 'post' }, metrics: { abandonedAt: { reason: 'interrupted' } }, teardown: { state: 'pending' } }]);
    if (pending.ok) for (const p of pending.data) await send({ type: 'resolveApproval', id: p.id, approved: false });
    await expect(page.getByRole('listitem')).toHaveCount(0);
    const cleaned = await panel.evaluate((id) => (globalThis as unknown as { __runner: import('../../src/qa/journeys').JourneyRunner }).__runner.cleanUp(id), recovered[0]!.runId);
    expect(cleaned).toMatchObject({ outcome: 'uncertain', teardown: { state: 'done' } });

    // The tab closes as soon as the save is under way.
    const other = await context.newPage();
    await other.goto(`${FIXTURE}/index.html?second`);
    const otherId = await panel.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url?.endsWith('?second'))!.id!);
    const lost = run(panel, editorUndo, 'clean', otherId);
    await other.getByText('Saving…').waitFor({ timeout: 20_000 });
    await other.close();
    const r = await lost;
    expect(r, r.summary).toMatchObject({ outcome: 'uncertain', failed: { stepId: 'save' }, teardown: { state: 'failed' } });
  });
});
