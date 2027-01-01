import { describe, expect, it, vi } from 'vitest';
import { evaluate, firstNever } from '@/qa/journeys/checks';
import { JourneyRunner } from '@/qa/journeys/JourneyRunner';
import { journeyObservations } from '@/qa/journeys/observations';
import { openedDialog, refusedRequest, type PageProbe } from '@/qa/journeys/probe';
import { MemoryJourneyStore } from '@/qa/journeys/store';
import type { JourneyDefinition, JourneyReport, JourneyStep } from '@/qa/journeys/types';
import { CHANGES_NOT_ALLOWED } from '@/projects/scope';
import type { ErrorCode } from '@/shared/types/results';
import { journeyVerdict } from '@/qa/retest/journeyReplay';

const BASE = 'https://app.example.test';
const page = (over: Partial<PageProbe> = {}): PageProbe => ({ mark: { document: 1, time: 5 }, requests: [], dialogs: [], complains: false, closed: [], ...over });
const answered = (...list: [string, number][]) => page({ requests: list.map(([path, status]) => ({ path, status })) });

describe('refused requests', () => {
  const certain = (after: PageProbe, before = page()) => refusedRequest(before, after)?.certain;

  it('is certain only when the site turned down everything the step sent', () => {
    for (const status of [400, 409, 422]) expect(certain(answered(['/book', status]))).toBe(true);
    // An error of the server can come from something else on the page.
    for (const status of [401, 404, 500]) expect(certain(answered(['/book', status]))).toBe(false);
    expect(certain(answered(['/book', 422], ['/times', 200]))).toBe(false);
  });

  it('says nothing about success, a second try that worked, an error that was there before, another page, or a page that complains', () => {
    expect(certain(answered(['/book', 201]))).toBeUndefined();
    expect(certain(answered(['/book', 409], ['/book', 201]))).toBeUndefined();
    expect(certain(answered(['/count', 500]), answered(['/count', 500]))).toBeUndefined();
    expect(certain({ ...answered(['/book', 422]), mark: { document: 2, time: 1 } })).toBeUndefined();
    expect(certain({ ...answered(['/book', 422]), complains: true })).toBeUndefined();
    expect(refusedRequest(undefined, answered(['/book', 422]))).toBeUndefined();
  });
});

describe('opened dialogs', () => {
  const d = (name: string, focused = false, needsFocus = true) => ({ name, focused, needsFocus });
  it('looks only at a dialog that is new and has to take the focus', () => {
    expect(openedDialog(page(), page({ dialogs: [d('Details')] }))).toMatchObject({ focused: false });
    expect(openedDialog(page({ dialogs: [d('Cookies')] }), page({ dialogs: [d('Cookies')] }))).toBeUndefined();
    expect(openedDialog(page(), page({ dialogs: [d('Hint', false, false)] }))).toBeUndefined();
    expect(openedDialog(page(), page({ dialogs: [d('First', true), d('Second', false)] }))).toMatchObject({ name: 'Second', focused: false });
    expect(openedDialog(page({ dialogs: [d('Old', false)] }), page({ dialogs: [d('Old', false), d('New', true)] }))).toMatchObject({ name: 'New', focused: true });
  });
});

describe('forbidden text inside another word', () => {
  const never = (text: string, contains: string) => firstNever([{ kind: 'text', contains }], { text }) !== undefined;
  it('does not take part of a word in other capitals for the forbidden text', () => {
    expect(never('Dorez en retournant une fois', 'NaN')).toBe(false);
    expect(evaluate([{ kind: 'text', contains: 'NaN', absent: true }], { text: 'en retournant' }).state).toBe('met');
    for (const text of ['NaN g', 'totalNaN', '12NaN', 'nan', '(nan)', '€NaN']) expect(never(text, 'NaN'), text).toBe(true);
    expect(never('loadError', 'error')).toBe(true);
    expect(never('Ladefehler', 'fehler')).toBe(true);
    expect(never('Something  WENT wrong', 'something went wrong')).toBe(true);
    expect(never('cost: 5.00 (net)', '5.00 (NET)')).toBe(true);
    expect(never('5x00', '5.00')).toBe(false);
  });
});

describe('in a run', () => {
  const click = (over: Partial<JourneyStep> = {}): JourneyStep => ({ id: 'send', action: { type: 'click', target: { role: 'button', name: 'Book' } }, effect: 'mutates', budgetMs: 500, expect: [{ kind: 'text', contains: 'Booked' }], ...over });
  const def = (step: JourneyStep): JourneyDefinition => ({
    schemaVersion: 1, id: 'book', name: 'Book', version: 1, start: '{{baseUrl}}/', budgetMs: 30_000, steps: [step],
    goal: { description: 'Booked.', checks: [{ kind: 'text', contains: 'Booked' }], ...(step.effect === 'mutates' && { readBack: { via: 'reload' as const } }) },
  });
  function setup(probes: (PageProbe | undefined)[], step = click(), allowed: () => boolean = () => true, refuse?: string, code: ErrorCode = 'TARGET_NOT_FOUND') {
    let now = 1_000;
    let i = 0;
    let booked = false;
    const probe = vi.fn(async () => probes[Math.min(i++, probes.length - 1)]);
    const runner = new JourneyRunner({
      scope: { check: async () => (allowed() ? { ok: true } : { ok: false, code: 'NO', reason: 'no' }) },
      executeAction: async (action) => {
        const ok = { success: true, action, verification: { status: 'verified' as const, evidence: [] }, timestamp: now, durationMs: 1 };
        if (action.type === 'inspectPage') return { ...ok, result: { url: `${BASE}/`, text: booked ? 'Booked' : 'Shop' } };
        if (action.type === 'snapshot') return { ...ok, result: { url: `${BASE}/`, title: '', elements: [], truncated: 0 } };
        if (action.type === 'click' && refuse) return { ...ok, success: false, verification: { status: 'not_applicable', evidence: [] }, error: { code, message: refuse, retryable: false } };
        if (action.type === 'click') booked = true;
        return ok;
      },
      getTab: async () => ({ id: 7, windowId: 1, url: `${BASE}/`, title: 'Shop', active: true, status: 'complete', agentControlled: true }),
      store: new MemoryJourneyStore(), probe, now: () => now, sleep: async (ms) => void (now += ms),
    });
    return { probe, run: () => runner.run({ definition: def(step), baseUrl: BASE, tabId: 7 }) };
  }

  it('a success message for a refused request fails the step, and its number names the step', async () => {
    const { run, probe } = setup([page(), answered(['/api/book', 422])]);
    expect(await run()).toMatchObject({ outcome: 'fail', failed: { stepId: 'send', actual: expect.stringContaining('/api/book answered 422') } });
    expect(probe).toHaveBeenNthCalledWith(1, 7, `${BASE}/`, {});
    expect(probe).toHaveBeenNthCalledWith(2, 7, `${BASE}/`, { since: { document: 1, time: 5 } });
  });

  it('a doubt does not stop the journey, but it cannot pass', async () => {
    const r = await setup([page(), answered(['/api/count', 500])]).run();
    expect(r).toMatchObject({ outcome: 'uncertain', failed: { stepId: 'send' } });
    expect(r.steps.map((s) => s.phase)).toEqual(['start', 'steps', 'goal', 'read_back']);
    expect(r.metrics.abandonedAt).toBeUndefined();
  });

  it('a step about errors, or one that changes nothing, may be refused', async () => {
    expect((await setup([page(), answered(['/x', 422])], click({ covers: ['validation_error'] })).run()).outcome).toBe('pass');
    expect((await setup([page(), answered(['/x', 422])], click({ effect: 'view', action: { type: 'click', target: { role: 'button', name: 'Open' } } })).run()).outcome).toBe('pass');
  });

  it('a page that gives no answer claims nothing', async () => {
    expect((await setup([undefined]).run()).outcome).toBe('pass');
  });

  it('a dialog without the focus is a finding of its own, and the journey goes on', async () => {
    const dialogs = [{ name: 'Details', needsFocus: true, focused: false }];
    const r = await setup([page(), page({ dialogs })]).run();
    expect(r.outcome).toBe('pass');
    const facts = { projectKey: 'p', runId: 'r', digest: 'd', build: 'b', viewport: { width: 1, height: 1 } };
    const own = journeyObservations(def(click()), r, facts).filter((o) => o.failures);
    expect(own).toMatchObject([{ rule: 'step-send-dialog-focus', basis: 'observed', journey: { step: 'send-dialog-focus' }, impact: { accessibilityBarrier: true, blocksCriticalPath: false } }]);
    expect(journeyVerdict(r, 'send-dialog-focus')).toEqual({ passed: false });
    expect(journeyVerdict(r, 'send')).toEqual({ passed: true });
    // It moved the focus a moment later.
    const late = await setup([page(), page({ dialogs }), page({ dialogs: [{ ...dialogs[0]!, focused: true }] })]).run();
    expect(journeyVerdict(late, 'send-dialog-focus')).toEqual({ passed: true });
    // The dialog did not open at all: that repairs nothing.
    expect(journeyVerdict((await setup([page()]).run()) as JourneyReport, 'send-dialog-focus')).toEqual({ problem: 'not-run' });
  });

  it('a control in a closed menu is a doubt about the journey; one that is nowhere is a failure', async () => {
    const closed = await setup([page({ closed: ['Menu'] })], click(), () => true, 'not found').run();
    expect(closed).toMatchObject({ outcome: 'uncertain', failed: { actual: expect.stringContaining('inside "Menu", which is closed') } });
    expect((await setup([page({ closed: [null] })], click(), () => true, 'not found').run()).outcome).toBe('fail');
  });

  it('the same for an expected control, unless something else is wrong as well', async () => {
    const link = { kind: 'element' as const, target: { role: 'link', name: 'Catalogue' } };
    expect((await setup([page({ closed: ['Menu'] })], click({ expect: [link] })).run()).outcome).toBe('uncertain');
    expect((await setup([page({ closed: ['Menu'] })], click({ expect: [link, { kind: 'text', contains: 'Total' }] })).run()).outcome).toBe('fail');
  });

  it('explains why a step declared "view" was refused as a change', async () => {
    const step = click({ effect: 'view', action: { type: 'click', target: { role: 'button', name: 'Search' } } });
    const { run } = setup([page()], step, () => true, CHANGES_NOT_ALLOWED, 'POLICY_BLOCKED');
    expect(await run()).toMatchObject({ outcome: 'untested', failed: { actual: expect.stringMatching(/allow changes for this run\. The step says "view", .*Declare "mutates"/) } });
  });

  it('does not ask the page when the scope says no', async () => {
    const { run, probe } = setup([page()], click(), () => false);
    expect((await run()).outcome).toBe('untested');
    expect(probe).not.toHaveBeenCalled();
  });
});
