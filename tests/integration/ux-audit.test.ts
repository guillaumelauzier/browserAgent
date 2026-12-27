/** The full UX audit (#370): real layout rules, accessibility runner, findings, project guard and reports; synthetic pages. */
import { beforeEach, describe, expect, it } from 'vitest';
import type { RawRunFacts } from '../../src/qa/report/contract';
import { buildReport } from '../../src/qa/report/view';
import { QaReportStore, openQaDatabase } from '../../src/qa/store/QaReportStore';
import { createRun } from '../../src/qa/report/run';
import type { CapabilityRunView } from '../../src/capabilities/types';
import { over, world, type World } from '../capabilityFixtures';

let w: World;
beforeEach(async () => {
  w = await world();
});
/** Ended, its report included. */
const done = (v: CapabilityRunView) => over(v) && v.endedAt !== undefined;
const audit = async (paths: string[] = ['/'], on = w.runs) => {
  const { ref } = await w.review(paths, 'alpha', { watchSeconds: 2, audience: 'buyers' }, on, 'ux_audit');
  await on.start(ref, 1);
  return { ref, view: await w.until(ref.planId, done, on) };
};
const covered = { layout: { elements: [{ selector: '#buy', kind: 'control' as const, role: 'button', name: 'Buy', rect: { x: 0, y: 0, width: 80, height: 30 }, hit: { tested: 9, blocked: 9, centre: true, by: '#banner' } }] } };

it('shows a plan that promises only what it does', async () => {
  const { plan } = await w.review(['/'], 'alpha', { watchSeconds: 2 }, w.runs, 'ux_audit');
  expect(plan).toMatchObject({ externalWrites: [] });
  expect(plan.steps.join(' ')).toMatch(/takes no picture.*Not covered: other window sizes/);
  expect(w.visits).toEqual([]);
});

describe('findings', () => {
  it('joins loading, layout and accessibility, and keeps failures, doubts and gaps apart', async () => {
    w.pages['/'] = {
      ...covered, failed: ['/app.js'],
      access: [
        { outcome: 'fail', message: '"Search" has no name.', elements: [{ selector: '#search', name: 'Mail person@example.test' }] },
        { outcome: 'fail', message: 'Another one.', elements: [{ selector: '#close' }] },
        { outcome: 'uncertain', message: 'Check it.' },
        { checkId: 'a11y.heading.order', outcome: 'uncertain', message: 'A level is skipped.', advice: true },
        { checkId: 'a11y.contrast.text' },
      ],
    };
    const { view } = await audit();
    expect(view).toMatchObject({ status: 'finished', leftOut: 0, report: { saved: true } });
    expect(view.defects.map((d) => d.title).sort()).toEqual(['Not met: Controls have an accessible name', 'Not met: Nothing covers a control', 'Page files are missing']);
    expect(view.hypotheses.map((d) => d.title)).toEqual(['To judge: Heading levels do not skip']);
    expect(view.untested.map((d) => d.title)).toContain('Not checked: Accessibility check covers: Real key presses');
    const finding = w.reports[0]!.snapshot.defects.find((d) => d.rule === 'a11y-name-control')!;
    expect(finding).toMatchObject({ actual: '2 results. First: "Search" has no name. Where: "Mail [email]" (#search); (#close). 1 more for a person to judge.', impact: { accessibilityBarrier: true }, audiences: ['buyers'] });
  });

  it('a page with nothing wrong gives no defect, and still lists what was not looked at', async () => {
    const { view } = await audit();
    expect(view.defects).toEqual([]);
    expect(view.hypotheses).toEqual([]);
    expect(view.untested.length).toBeGreaterThan(0);
  });

  it('does not call a problem gone when the next run could only doubt or not check it', async () => {
    w.pages['/'] = covered;
    w.pages['/a'] = { access: [{ outcome: 'fail', message: 'No name.' }] };
    await audit(['/', '/a']);
    w.pages['/'] = { layout: { ...covered.layout, fontsReady: false } };
    w.pages['/a'] = {};
    const { view } = await audit(['/', '/a']);
    expect(view.changes).toMatchObject({ added: [], gone: ['Not met: Controls have an accessible name'], notChecked: ['Not met: Nothing covers a control'] });
  });
});

describe('report', () => {
  it('says which pages, sizes and areas were covered, and names no private address', async () => {
    const { ref } = await w.review(['/', '/shop?email=person@example.test'], 'alpha', { watchSeconds: 2 }, w.runs, 'ux_audit');
    await w.runs.start(ref, 1);
    await w.until(ref.planId, done);
    const [run] = w.reports;
    expect(run!.facts).toMatchObject({ status: 'completed' });
    expect(run!.facts.coverage).toEqual([
      { area: 'route', name: '/', outcome: 'tested' }, { area: 'route', name: '/shop', outcome: 'tested' }, { area: 'device', name: 'Browser window 800x600', outcome: 'tested' },
      { area: 'device', name: 'Phone and tablet sizes', outcome: 'unsupported', reason: expect.any(String) }, { area: 'journey', name: 'User journeys', outcome: 'unsupported', reason: expect.any(String) },
    ]);
    expect(JSON.stringify(run)).not.toMatch(/person@|example\.test|Synthetic alpha/);
    expect(buildReport(run!, []).complete).toBe(false);
  });

  it('a stopped run gives a partial report; one without any result gives none', async () => {
    let open!: () => void;
    w.pages['/shop'] = { gate: new Promise<void>((r) => (open = r)) };
    const { ref } = await w.review(['/', '/shop'], 'alpha', { watchSeconds: 2 }, w.runs, 'ux_audit');
    await w.runs.start(ref, 1);
    await w.until(ref.planId, (v) => v.items[1]!.state === 'running');
    await w.runs.cancel(ref.planId);
    open();
    expect(w.reports).toHaveLength(1);
    expect(w.reports[0]!.facts).toMatchObject({ status: 'partial', coverage: expect.arrayContaining([{ area: 'route', name: '/shop', outcome: 'not-run' }]) });

    w.pages['/'] = { gate: new Promise<void>(() => undefined) };
    const second = await w.review(['/'], 'alpha', { watchSeconds: 2 }, w.runs, 'ux_audit');
    await w.runs.start(second.ref, 1);
    await w.until(second.ref.planId, (v) => v.items[0]!.state === 'running');
    const ended = await w.runs.cancel(second.ref.planId);
    expect(ended.report).toBeUndefined();
    expect(w.reports).toHaveLength(1);
  });

  it('is saved again, unchanged and once, when the worker stops just after saving', async () => {
    const db = openQaDatabase('ux-audit-again');
    const store = new QaReportStore({ getDb: () => db });
    const facts: RawRunFacts[] = [];
    const saveReport = async (f: RawRunFacts, s: Parameters<typeof createRun>[1], n: number) => {
      facts.push(f);
      const made = createRun(f, s, n);
      if (!made.ok) throw new Error(made.reason);
      await store.saveRun(made.value);
      // The worker dies here the first time: nothing after the save happens.
      if (facts.length === 1) await new Promise(() => undefined);
    };
    const first = w.create({ saveReport });
    const { ref } = await w.review(['/'], 'alpha', { watchSeconds: 2 }, first, 'ux_audit');
    await first.start(ref, 1);
    for (let i = 0; i < 300 && !facts.length; i++) await new Promise((r) => setTimeout(r, 2));
    w.clock.now += 60_000;
    const next = w.create({ saveReport });
    await next.wake();
    const view = await w.until(ref.planId, done, next);
    expect(view).toMatchObject({ status: 'finished', report: { saved: true } });
    expect(facts).toHaveLength(2);
    expect(facts[1]).toEqual(facts[0]);
    expect(await store.listRuns()).toHaveLength(1);
  });

  it('a smoke check saves one too, and its plan says so', async () => {
    w.pages['/'] = { failed: ['/app.js'] };
    const { ref, plan } = await w.review(['/', '/shop']);
    expect(plan.localDrafts.join(' ')).toContain('A report on the QA page');
    await w.runs.start(ref, 1);
    await w.until(ref.planId, done);
    expect(w.reports).toHaveLength(1);
    expect(w.reports[0]!.snapshot.defects.map((d) => d.rule)).toEqual(['files-load']);
    expect(w.reports[0]!.facts.coverage.filter((c) => c.outcome === 'unsupported').map((c) => c.area)).toEqual(['device', 'journey']);
  });

  it('keeps the build each page shows, and names none when it cannot be read', async () => {
    w.shows.conditions = async ({ url }) => {
      if (url.endsWith('/shop')) throw new Error('synthetic');
      return url.endsWith('/a') ? { locale: 'not a locale' } : { build: 'build-41', locale: 'fr-CH' };
    };
    await audit(['/', '/a', '/shop']);
    const builds = Object.fromEntries(w.reports[0]!.snapshot.observations.map((o) => [o.route, o.build]));
    expect(builds).toEqual({ '/': 'build-41', '/a': 'not stated', '/shop': 'not stated' });
    const opened = w.reports[0]!.snapshot.observations.filter((o) => o.rule === 'page-opens');
    expect(Object.fromEntries(opened.map((o) => [o.route, o.locale]))).toEqual({ '/': 'fr-CH', '/a': undefined, '/shop': undefined });
  });
});

describe('scope', () => {
  it('reads a frame only when the project allows its address', async () => {
    w.pages['/'] = { frames: [{ selector: '#a', url: w.site('alpha', '/inner'), readable: true }, { selector: '#b', url: w.site('alpha', '/admin/x'), readable: true }] };
    await audit();
    expect(w.scanned).toEqual([{ url: w.site('alpha'), frames: [w.site('alpha', '/inner')] }]);
  });

  it('a site that the owner blocked is not scanned and never passes', async () => {
    w.domains.blocked.add('alpha.example.test');
    const { view } = await audit();
    expect(w.scanned).toEqual([]);
    expect(view.untested.map((d) => d.title)).toContain('Not checked: Accessibility check covers: The page as a whole');
  });

  it('drops a page that moved while it was checked', async () => {
    w.pages['/'] = { during: () => w.tabs.tabs.set(1, { ...w.tabs.tabs.get(1)!, url: w.site('alpha', '/other') }) };
    const { view } = await audit(['/', '/shop']);
    expect(view.items[1]).toMatchObject({ state: 'completed' });
    expect(view.items[0]).toMatchObject({ state: 'failed', message: expect.stringMatching(/moved to another address/) });
    expect(w.visits).toHaveLength(2);
    expect(w.reports[0]!.facts.coverage[0]).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/moved/) });
    expect(w.reports[0]!.snapshot.observations.every((o) => o.route === '/shop')).toBe(true);
  });

  it('blocks a page that moves out of the project', async () => {
    w.pages['/'] = { during: () => w.tabs.tabs.set(1, { ...w.tabs.tabs.get(1)!, url: w.site('alpha', '/admin') }) };
    const { view } = await audit(['/', '/shop']);
    expect(view.items.map((i) => i.state)).toEqual(['blocked', 'completed']);
  });

  it('stops the whole run when the project changes between two checks', async () => {
    w.pages['/'] = { during: () => w.edit('alpha', { limits: { maxPages: 2, maxActions: 6, maxMinutes: 10, maxModelCalls: 2 } }) };
    const { view } = await audit(['/', '/shop']);
    expect(view.status).toBe('stopped');
    expect(w.visits).toEqual([w.site('alpha')]);
    expect(w.scanned).toEqual([]);
  });

  it('a pause in the middle of a page keeps no half result', async () => {
    let planId = '';
    let paused: Promise<unknown> | undefined;
    w.pages['/'] = { during: () => void (paused ??= w.runs.pause(planId)) };
    const { ref } = await w.review(['/'], 'alpha', { watchSeconds: 2 }, w.runs, 'ux_audit');
    planId = ref.planId;
    await w.runs.start(ref, 1);
    const v = await w.until(planId, (x) => x.status === 'paused');
    await paused;
    expect(v).toMatchObject({ defects: [], untested: [], items: [{ state: 'waiting' }] });
    await w.runs.resume(planId);
    expect(await w.until(planId, done)).toMatchObject({ status: 'finished', items: [{ state: 'completed' }] });
  });
});

describe('time limit for pictures', () => {
  const timed = async (pictureMs: number[], settings: Record<string, unknown> = { pictureSeconds: 1 }, kind = 'ux_audit') => {
    w.pages['/'] = { pictureMs };
    const { ref, plan } = await w.review(['/'], 'alpha', { watchSeconds: 2, ...settings }, w.runs, kind);
    await w.runs.start(ref, 1);
    return { plan, view: await w.until(ref.planId, done) };
  };

  it('loads a slow page again, says so in the plan, and reports it once', async () => {
    const { plan, view } = await timed([1_500]);
    expect(plan.steps.join(' ')).toContain('Allowed: 1 s');
    expect(w.reloads).toHaveLength(1);
    expect(view.defects.map((d) => d.title)).toEqual(['Picture loads slowly']);
  });

  it('does not report a single slow load', async () => {
    const { view } = await timed([1_500, 90, 80], undefined, 'quick_smoke');
    expect(w.reloads).toHaveLength(2);
    expect(view.defects).toEqual([]);
  });

  it('times nothing and loads once without a limit', async () => {
    const { plan, view } = await timed([1_500], {});
    expect(plan.steps.join(' ')).not.toContain('picture takes');
    expect([w.visits.length, view.defects]).toEqual([1, []]);
  });

  it('counts every load towards the page limit of the project', async () => {
    await w.edit('alpha', { limits: { maxPages: 1, maxActions: 50, maxMinutes: 10, maxModelCalls: 0 } });
    const { view } = await timed([1_500]);
    expect(w.reloads).toEqual([]);
    expect(view.status).toBe('stopped');
  });
});
