import { IDBFactory } from 'fake-indexeddb';
import { evaluate } from '../../src/qa/journeys/checks';
import { JourneyRunner, type JourneyInput, type JourneyPorts } from '../../src/qa/journeys/JourneyRunner';
import { validateJourney } from '../../src/qa/journeys/schema';
import { IndexedDbJourneyStore, MemoryJourneyStore, openJourneyDatabase } from '../../src/qa/journeys/store';
import type { JourneyDefinition, JourneyRecord } from '../../src/qa/journeys/types';
import type { QaScope, QaScopeAction } from '../../src/qa/types';
import type { BrowserAction, ElementTarget } from '../../src/shared/types/actions';
import type { ActionResult, ErrorCode, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { ALL_JOURNEYS } from '../fixtures/qaJourneys';

const BASE = 'https://app.example.test';

/** A tiny notes application with a server side, a fake clock and one tab. Each flag is one way for it to go wrong. */
class FakeApp {
  now = 1_000;
  url: string | undefined = 'https://start.example.test/';
  title = '';
  message = '';
  shown: string[] = [];
  server: string[] = [];
  theme = false;
  pending: { at: number; run: () => void }[] = [];
  /** Actions that reached the page. */
  log: string[] = [];
  bug: { falseSave?: true; duplicate?: true; silentSave?: true; errorAfterSave?: true; staleMessage?: true } = {};
  saveMs = 0;
  /** Controller failures to return before (or instead of) acting, by action type. */
  fail: Partial<Record<BrowserAction['type'], { code: ErrorCode; times: number; after?: true }>> = {};
  noChange = false;
  truncated = 0;
  unreadable = false;
  approvalMs = 0;
  onAct?: (a: BrowserAction) => void;

  tick(ms: number): void {
    this.now += ms;
    for (const p of this.pending.filter((x) => x.at <= this.now)) p.run();
    this.pending = this.pending.filter((x) => x.at > this.now);
  }
  private load(url: string): void {
    this.url = url;
    this.pending = [];
    this.title = '';
    this.message = this.bug.staleMessage ? 'Saved' : '';
    if (url.endsWith('/reset')) this.server = [];
    this.shown = [...this.server];
  }
  private save(): void {
    if (!this.title) return void (this.message = 'Enter a title');
    if (this.bug.silentSave) return;
    const name = this.title;
    this.pending.push({
      at: this.now + this.saveMs,
      run: () => {
        if (!this.bug.falseSave) this.server.push(name, ...(this.bug.duplicate ? [name] : []));
        this.shown = this.bug.falseSave ? [...this.shown, name] : [...this.server];
        this.message = this.bug.errorAfterSave ? 'Saved, but Something went wrong' : 'Saved';
      },
    });
    this.tick(0);
  }
  text(): string {
    return ['Notes', 'Signed in as Test Editor', `Theme ${this.theme ? 'dark' : 'light'}`, this.message, ...this.shown].join('\n');
  }
  private elements(): ResolvedElement[] {
    const el = (role: string, name: string, extra: Partial<ResolvedElement> = {}): ResolvedElement => ({ ref: 'e1', role, name, tag: 'x', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 1, height: 1 }, ...extra });
    return [el('textbox', 'Title', { value: this.title }), el('button', 'Save'), el('button', 'Theme', { expanded: this.theme }), ...this.shown.map((n) => el('link', n))];
  }
  execute = async (a: BrowserAction): Promise<ActionResult> => {
    const done = (extra: Partial<ActionResult> = {}): ActionResult => ({ success: true, action: a, verification: { status: 'verified', evidence: [] }, timestamp: this.now, durationMs: 0, ...extra });
    if (a.type === 'snapshot') return this.unreadable ? done({ success: false, error: { code: 'TIMEOUT', message: 'no answer', retryable: false } }) : done({ result: { url: this.url, title: 'Notes', elements: this.elements(), truncated: this.truncated } as unknown as PageSnapshot });
    if (a.type === 'inspectPage') return this.unreadable ? done({ success: false, error: { code: 'TIMEOUT', message: 'no answer', retryable: false } }) : done({ result: { url: this.url, title: 'Notes', text: this.text(), textTruncated: false } });
    const f = this.fail[a.type];
    const broken = f && f.times-- > 0 ? f : undefined;
    const error = (): ActionResult => done({ success: false, error: { code: broken!.code, message: `simulated ${broken!.code}`, retryable: false }, verification: { status: 'not_applicable', evidence: [] }, approvalWaitMs: this.approvalMs });
    if (broken && !broken.after) return error();
    this.tick(20 + this.approvalMs);
    const name = (t: ElementTarget | undefined) => t?.name ?? t?.label ?? '';
    this.log.push(a.type === 'navigate' ? `navigate ${new URL(a.url).pathname}` : a.type === 'click' ? `click ${name(a.target)}` : a.type === 'type' ? `type ${a.text}` : a.type);
    this.onAct?.(a);
    if (a.type === 'navigate') this.load(a.url);
    if (a.type === 'reload') this.load(this.url!);
    if (a.type === 'type') this.title = a.text;
    if (a.type === 'click' && name(a.target) === 'Save') this.save();
    if (a.type === 'click' && name(a.target) === 'Theme') this.theme = !this.theme;
    if (broken) return error();
    return done({ ...(this.noChange && a.type === 'click' && { verification: { status: 'no_observable_change', evidence: [] } }), ...(this.approvalMs && { approved: true as const, approvalWaitMs: this.approvalMs }), ...(a.type === 'navigate' && { result: { url: this.url } }) });
  };
}

const journey = (over: Partial<JourneyDefinition> = {}): JourneyDefinition => ({
  schemaVersion: 1,
  id: 'notes-create',
  name: 'Create a note',
  version: 3,
  goal: { description: 'The note is stored once.', checks: [{ kind: 'element', target: { role: 'link', name: '{{title}}' }, count: 1 }], readBack: { via: 'reload' } },
  role: 'Test Editor',
  start: '{{baseUrl}}/notes',
  preconditions: [{ kind: 'text', contains: 'Signed in as Test Editor' }],
  data: { title: 'Sample' },
  steps: [
    { id: 'theme', action: { type: 'click', target: { role: 'button', name: 'Theme' } }, effect: 'view', expect: [{ kind: 'element', target: { role: 'button', name: 'Theme' } }] },
    { id: 'title', action: { type: 'type', target: { label: 'Title' }, text: '{{title}}' } },
    { id: 'save', action: { type: 'click', target: { role: 'button', name: 'Save' } }, expect: [{ kind: 'text', contains: 'Saved' }], budgetMs: 2_000 },
  ],
  never: [{ kind: 'text', contains: 'Something went wrong' }],
  budgetMs: 60_000,
  teardown: [{ id: 'reset', action: { type: 'navigate', url: '{{baseUrl}}/reset' }, effect: 'mutates', expect: [{ kind: 'text', contains: 'Notes' }] }],
  resettable: true,
  ...over,
});

const allow = (refuse: (a: QaScopeAction, url: string) => boolean = () => false) => {
  const asked: { action: QaScopeAction; url: string }[] = [];
  const scope: QaScope = {
    check: async (r) => {
      asked.push(r);
      return refuse(r.action, r.url) ? { ok: false, code: 'NOT_AUTHORIZED', reason: `${r.action} is not allowed on this site` } : { ok: true };
    },
  };
  return { scope, asked };
};

function setup(ports: Partial<JourneyPorts> = {}) {
  const app = new FakeApp();
  const store = new MemoryJourneyStore();
  const { scope, asked } = allow();
  const runner = new JourneyRunner({
    scope,
    executeAction: app.execute,
    getTab: async () => (app.url ? { id: 7, windowId: 1, url: app.url, title: 'Notes', active: true, status: 'complete', agentControlled: true } : undefined),
    store,
    now: () => app.now,
    sleep: async (ms) => app.tick(ms),
    ...ports,
  });
  const run = (definition: unknown = journey(), extra: Partial<JourneyInput> = {}) => runner.run({ definition, baseUrl: `${BASE}/`, tabId: 7, ...extra });
  return { app, store, asked, runner, run };
}

describe('journey definitions', () => {
  const problems = (over: Record<string, unknown>) => {
    const r = validateJourney({ ...journey(), ...over });
    return r.ok ? [] : r.problems.map((p) => `${p.path}: ${p.message}`);
  };
  const step = (s: Record<string, unknown>) => problems({ steps: [{ id: 'a', action: { type: 'reload' }, expect: [{ kind: 'text', contains: 'x' }], ...s }] });
  const has = (list: string[], text: string) => expect(list).toEqual(expect.arrayContaining([expect.stringContaining(text)]));

  it('accepts the example journeys and returns a plain copy', () => {
    for (const j of [journey(), ...ALL_JOURNEYS]) expect(validateJourney(j)).toEqual({ ok: true, definition: j });
  });
  it('a journey that changes data, or says something was saved, needs a read-back', () => {
    const goal = { description: 'Stored.', checks: [{ kind: 'text', contains: 'ok' }] };
    has(problems({ goal }), 'Step "save" may change data');
    has(problems({ goal: { ...goal, checks: [{ kind: 'text', contains: 'Saved' }] }, steps: [{ id: 'a', action: { type: 'reload' }, expect: [{ kind: 'text', contains: 'x' }] }] }), 'verify it with a read-back');
  });
  it('a control that saves, sends, pays or has no name cannot be declared harmless', () => {
    for (const name of ['Save', 'Pay now', 'Delete note', 'Envoyer']) has(step({ action: { type: 'click', target: { role: 'button', name } }, effect: 'view' }), 'cannot be declared "view"');
    has(step({ action: { type: 'click', target: { role: 'button' } }, effect: 'view' }), 'cannot be declared "view"');
    expect(step({ action: { type: 'click', target: { role: 'button', name: 'Next' } }, effect: 'view' })).toEqual([]);
  });
  it('refuses checks the page reading cannot answer, clicks without an expected state, and tab actions', () => {
    // A selector never matches a snapshot, so "absent" would always pass.
    has(step({ expect: [{ kind: 'element', target: { selector: '.error' }, absent: true }] }), 'steps[0].expect[0].target.selector: A check finds elements by role and name only.');
    has(step({ expect: undefined }), 'steps[0].expect: Must be a list');
    has(step({ action: { type: 'openTab', url: BASE } }), 'steps[0].action.type');
    has(step({ action: { type: 'clickAt', x: 1, y: 1 } }), 'steps[0].action.type');
    has(step({ expect: [{ kind: 'text', contains: '{{nope}}' }] }), 'steps[0].expect[0].contains: Unknown template variable "nope"');
    has(step({ title: 'Open {{nope}}' }), 'Unknown template variable "nope"');
    has(step({ extra: 1 }), 'steps[0].extra: Unknown field.');
  });
  it('takes test data only', () => {
    has(problems({ data: { title: 'tester@not-reserved.0000' } }), 'e-mail address');
    has(problems({ data: { title: '4111 1111 1111 1111' } }), 'payment card');
    has(problems({ data: { title: 'password=abcdef123456' } }), 'credential');
    expect(problems({ data: { title: 'tester@example.com' } })).toEqual([]);
  });
  it('a role must be shown by a precondition, a teardown opens its own page, and the format is versioned', () => {
    has(problems({ preconditions: undefined }), 'role: Add a precondition');
    has(problems({ teardown: [{ id: 'x', action: { type: 'reload' }, expect: [{ kind: 'text', contains: 'x' }] }] }), 'A teardown starts with navigate');
    has(problems({ teardown: undefined }), 'Only a journey with a teardown can be reset');
    has(problems({ schemaVersion: 2 }), 'Format 2 is not supported');
    has(problems({ version: 0 }), 'version:');
  });
});

describe('checks on a reading', () => {
  it('what a cut-off reading does not show is unknown, not missing', () => {
    expect(evaluate([{ kind: 'text', contains: 'Total' }], { text: 'Items', textTruncated: true }).state).toBe('unknown');
    expect(evaluate([{ kind: 'text', contains: 'Total', absent: true }], { text: 'Items', textTruncated: true }).state).toBe('unknown');
    expect(evaluate([{ kind: 'text', contains: 'Total', absent: true }], { text: 'total 3', textTruncated: true }).state).toBe('unmet');
    expect(evaluate([{ kind: 'text', contains: 'a b', count: 2 }], { text: 'A  B a\nb' }).state).toBe('met');
    expect(evaluate([{ kind: 'text', contains: 'x' }], {}).state).toBe('unknown');
  });
});

describe('running a journey', () => {
  it('passes only after the goal was seen and read back from a fresh load; cleans up and measures', async () => {
    const { app, run, store, asked } = setup();
    app.saveMs = 300;
    const r = await run();
    expect(r).toMatchObject({ outcome: 'pass', journeyVersion: 3, role: 'Test Editor', baseUrl: BASE, teardown: { state: 'done' }, metrics: { stepCount: 3, recoveryAttempts: 0, approvalWaitMs: 0 } });
    expect(r.metrics.abandonedAt).toBeUndefined();
    expect(r.metrics.timeOnTaskMs).toBeGreaterThanOrEqual(300);
    expect(app.log).toEqual(['navigate /notes', 'click Theme', 'type Sample', 'click Save', 'reload', 'navigate /reset']);
    expect(r.steps.map((s) => `${s.phase}:${s.id}:${s.outcome}`)).toEqual(['start:start:pass', 'preconditions:preconditions:pass', 'steps:theme:pass', 'steps:title:pass', 'steps:save:pass', 'goal:goal:pass', 'read_back:read-back:pass']);
    // Every action asked for its own permission; only the saving click and the teardown asked to change data.
    expect(asked.filter((a) => a.action === 'mutate').map((a) => a.url)).toEqual([`${BASE}/notes`, `${BASE}/reset`]);
    expect((await store.get(r.runId))?.status).toBe('ended');
    expect(r.checks[0]).toMatchObject({ checkId: 'journey.notes-create.goal-reached', outcome: 'pass', method: 'programmatic' });
  });

  it('without a scope nothing runs, not even a reading', async () => {
    const calls = vi.fn();
    const { run } = setup({ scope: undefined, executeAction: calls });
    const r = await run();
    expect(r).toMatchObject({ outcome: 'untested', metrics: { abandonedAt: { stepId: 'start', reason: 'refused' }, stepCount: 0 }, teardown: { state: 'not_needed' } });
    expect(calls).not.toHaveBeenCalled();
  });

  it('a scope that throws is a refusal', async () => {
    const calls = vi.fn();
    const { run } = setup({ scope: { check: () => Promise.reject(new Error('down')) }, executeAction: calls });
    expect((await run()).outcome).toBe('untested');
    expect(calls).not.toHaveBeenCalled();
  });

  it('a page that only says it saved fails at the read-back', async () => {
    const { app, run } = setup();
    app.bug.falseSave = true;
    const r = await run();
    expect(r).toMatchObject({ outcome: 'fail', failed: { phase: 'read_back', expected: '1 visible link "Sample"', actual: '0 are visible' } });
    expect(r.reproduction).toMatchObject({ minimized: false, stepIds: ['start', 'theme', 'title', 'save', 'read-back'] });
  });

  it('does not certify a false save with an explicit read-back that already held before the write', async () => {
    const { app, run } = setup();
    app.bug.falseSave = true;
    const def = journey();
    def.goal.readBack = { via: { url: '{{baseUrl}}/notes' }, checks: [{ kind: 'text', contains: 'Notes' }] };
    const r = await run(def);
    expect(r).toMatchObject({ outcome: 'uncertain', failed: { phase: 'read_back', actual: expect.stringContaining('already held before the last possible write') } });
    expect(app.log.filter((l) => l === 'click Save')).toHaveLength(1);
  });

  it('keeps decisive second-page read-back evidence: newly stored record passes, lost save fails', async () => {
    for (const falseSave of [false, true]) {
      const { app, run } = setup();
      if (falseSave) app.bug.falseSave = true;
      const def = journey();
      def.goal.readBack = { via: { url: '{{baseUrl}}/notes' }, checks: [{ kind: 'element', target: { role: 'link', name: '{{title}}' }, count: 1 }] };
      expect((await run(def)).outcome).toBe(falseSave ? 'fail' : 'pass');
      expect(app.log.filter((l) => l === 'click Save')).toHaveLength(1);
    }
  });

  it('does not verify a reload using a record that was already present before the write', async () => {
    const { app, run } = setup();
    app.server.push('Sample');
    app.bug.silentSave = true;
    app.bug.staleMessage = true;
    const report = await run(journey({ teardown: undefined, resettable: undefined }));
    expect(report).toMatchObject({
      outcome: 'uncertain',
      failed: { phase: 'read_back', actual: expect.stringContaining('already held before the last possible write') },
    });
    expect(app.server).toEqual(['Sample']);
    expect(app.log.filter((line) => line === 'click Save')).toHaveLength(1);
  });

  it('distinguishes a typed draft from a stored form value on reload', async () => {
    for (const shouldStore of [true, false]) {
      const session = setup({
        executeAction: async (action) => {
          const result = await session.app.execute(action);
          if (action.type === 'reload') session.app.title = session.app.server[0] ?? '';
          return result;
        },
      });
      if (!shouldStore) session.app.bug.falseSave = true;
      const def = journey({
        goal: {
          description: 'The new title is stored.',
          checks: [{ kind: 'element', target: { role: 'textbox', name: 'Title' }, value: '{{title}}' }],
          readBack: { via: 'reload' },
        },
      });
      const report = await session.run(def);
      expect(report.outcome).toBe(shouldStore ? 'pass' : 'fail');
      if (!shouldStore) expect(report.failed?.phase).toBe('read_back');
    }
  });

  it('does not count a form value that was already stored before editing', async () => {
    const session = setup({
      executeAction: async (action) => {
        const result = await session.app.execute(action);
        if (action.type === 'navigate' || action.type === 'reload') session.app.title = session.app.server[0] ?? '';
        return result;
      },
    });
    session.app.server.push('Sample');
    session.app.bug.staleMessage = true;
    session.app.bug.silentSave = true;
    const report = await session.run(journey({
      goal: {
        description: 'The new title is stored.',
        checks: [{ kind: 'element', target: { role: 'textbox', name: 'Title' }, value: '{{title}}' }],
        readBack: { via: 'reload' },
      },
    }));
    expect(report).toMatchObject({
      outcome: 'uncertain',
      failed: { phase: 'read_back', actual: expect.stringContaining('already held before editing') },
    });
  });

  it('does not certify a reload the browser could not confirm', async () => {
    const { app, run } = setup({
      executeAction: (action) => action.type === 'reload'
        ? Promise.resolve({
          action, success: true, verification: { status: 'failed', evidence: [] }, timestamp: 0, durationMs: 0,
        })
        : app.execute(action),
    });
    app.bug.falseSave = true;
    expect(await run()).toMatchObject({
      outcome: 'uncertain',
      failed: { phase: 'read_back', expected: 'a confirmed fresh page load for read-back' },
    });
    expect(app.log.filter((line) => line === 'click Save')).toHaveLength(1);
  });

  it('discards a read-back snapshot that describes an earlier page', async () => {
    let readBackStarted = false;
    const session = setup({
      executeAction: async (action) => {
        const result = await session.app.execute(action);
        if (action.type === 'reload') readBackStarted = true;
        if (action.type === 'snapshot' && readBackStarted) {
          return { ...result, result: { ...(result.result as PageSnapshot), url: `${BASE}/previous-page` } };
        }
        return result;
      },
    });
    expect(await session.run()).toMatchObject({ outcome: 'uncertain', failed: { phase: 'read_back' } });
  });

  it('accepts a text reading whose URL has the same page inspection redaction as the tab', async () => {
    const visit = setup({
      executeAction: async (action) => {
        const result = await visit.app.execute(action);
        if (action.type === 'inspectPage' && visit.app.url?.includes('?state=')) {
          return { ...result, result: { ...(result.result as object), url: `${BASE}/notes` } };
        }
        return result;
      },
    });
    const report = await visit.run(journey({ start: '{{baseUrl}}/notes?state=synthetic-fixture' }));
    expect(report.outcome).toBe('pass');
  });

  it('a submit that lands twice fails on the count the page shows', async () => {
    const { app, run } = setup();
    app.bug.duplicate = true;
    expect(await run()).toMatchObject({ outcome: 'fail', failed: { phase: 'goal', expected: '1 visible link "Sample"', actual: '2 are visible' } });
  });

  it('a click that worked but did not reach its expected state fails that step', async () => {
    const { app, run } = setup();
    app.bug.silentSave = true;
    const r = await run();
    expect(r).toMatchObject({ outcome: 'fail', failed: { phase: 'steps', stepId: 'save', position: 3, expected: 'the page shows "Saved"', actual: 'it is not on the page' }, metrics: { abandonedAt: { stepId: 'save', reason: 'failed' }, stepCount: 3 }, teardown: { state: 'done' } });
    expect(app.log.filter((l) => l === 'click Save')).toHaveLength(1);
  });

  it('something that must never show fails the step where it shows', async () => {
    const { app, run } = setup();
    app.bug.errorAfterSave = true;
    expect(await run()).toMatchObject({ outcome: 'fail', failed: { stepId: 'save', expected: 'never: the text "Something went wrong" is shown' } });
  });

  it('a state that was there before says nothing about an action nobody saw take effect', async () => {
    const { app, run } = setup();
    app.bug.staleMessage = true;
    app.bug.silentSave = true;
    app.noChange = true;
    const r = await run();
    expect(r).toMatchObject({ outcome: 'uncertain', failed: { stepId: 'theme' } });
    app.noChange = false;
    // Confirmed click, stale "Saved" text: the goal check still finds that nothing was stored.
    expect(await run()).toMatchObject({ outcome: 'fail', failed: { phase: 'goal' } });
  });

  it('a goal nobody can check, or a page that cannot be read, is uncertain and never a pass', async () => {
    const a = setup();
    const r = await a.run(journey({ goal: { description: 'The note looks right.' } }));
    expect(r).toMatchObject({ outcome: 'uncertain', failed: { phase: 'goal' } });
    expect(r.checks[0]!.method).toBe('manual');
    const b = setup();
    b.app.onAct = (x) => x.type === 'click' && (b.app.truncated = 5);
    expect(await b.run(journey({ steps: journey().steps.slice(1) }))).toMatchObject({ outcome: 'uncertain', failed: { phase: 'goal' } });
    const c = setup();
    c.app.onAct = (x) => x.type === 'click' && (c.app.unreadable = true);
    expect(await c.run(journey({ steps: journey().steps.slice(1) }))).toMatchObject({ outcome: 'uncertain', failed: { stepId: 'save' } });
  });

  it('an unmet precondition means untested, and no teardown on a page that may be the wrong one', async () => {
    const { app, run } = setup();
    expect(await run(journey({ preconditions: [{ kind: 'text', contains: 'Signed in as Test Admin' }] }))).toMatchObject({ outcome: 'untested', failed: { phase: 'preconditions' }, teardown: { state: 'not_needed' } });
    expect(app.log).toEqual(['navigate /notes']);
  });

  it('where the scope does not allow changes, neither the submit nor a changing teardown is performed', async () => {
    const { scope } = allow((a) => a === 'mutate');
    const { app, run } = setup({ scope });
    const r = await run();
    expect(r).toMatchObject({ outcome: 'untested', failed: { stepId: 'save' }, metrics: { abandonedAt: { reason: 'refused' } }, teardown: { state: 'refused' } });
    expect(r.failed!.actual).toContain('NOT_AUTHORIZED');
    expect(app.log).toEqual(['navigate /notes', 'click Theme', 'type Sample']);
  });

  it('a rejected approval stops the journey untested; waiting for one is not time on task', async () => {
    const a = setup();
    a.app.approvalMs = 40_000;
    const ok = await a.run(journey({ budgetMs: 5_000 }));
    expect(ok.outcome).toBe('pass');
    expect(ok.metrics.approvalWaitMs).toBeGreaterThanOrEqual(5 * 40_000);
    expect(ok.metrics.timeOnTaskMs).toBeLessThan(2_000);
    const b = setup();
    b.app.onAct = () => (b.app.fail.click = { code: 'APPROVAL_REJECTED', times: 9 });
    expect(await b.run()).toMatchObject({ outcome: 'untested', failed: { stepId: 'theme' }, metrics: { abandonedAt: { reason: 'refused' } } });
    expect(b.app.log.filter((l) => l.startsWith('click'))).toEqual([]);
  });

  it('a slow step fails at its budget, and passes with a larger one', async () => {
    const slow = setup();
    slow.app.saveMs = 4_000;
    const r = await slow.run();
    expect(r).toMatchObject({ outcome: 'fail', failed: { stepId: 'save' } });
    const patient = setup();
    patient.app.saveMs = 4_000;
    const def = journey();
    def.steps[2]!.budgetMs = 6_000;
    def.steps[2]!.during = [{ kind: 'text', contains: 'Working' }];
    const ok = await patient.run(def);
    expect(ok.outcome).toBe('pass');
    // A passing state that was not seen is reported and is no failure.
    expect(ok.checks.find((c) => c.checkId.endsWith('save.during.1'))).toMatchObject({ outcome: 'untested' });
    const total = setup();
    total.app.saveMs = 4_000;
    expect(await total.run({ ...def, budgetMs: 1_000 })).toMatchObject({ outcome: 'fail', failed: { stepId: 'save' } });
  });

  it('tries again only what was proven not performed, and counts it', async () => {
    const { app, run } = setup();
    app.fail.click = { code: 'TARGET_NOT_FOUND', times: 2 };
    const r = await run();
    expect(r).toMatchObject({ outcome: 'pass', metrics: { recoveryAttempts: 2 } });
    expect(app.log.filter((l) => l === 'click Theme')).toHaveLength(1);
    const never = setup();
    never.app.fail.click = { code: 'TARGET_NOT_FOUND', times: 99 };
    expect(await never.run()).toMatchObject({ outcome: 'fail', failed: { stepId: 'theme', actual: 'simulated TARGET_NOT_FOUND' }, metrics: { recoveryAttempts: 2 }, teardown: { state: 'not_needed' }, reproduction: { minimized: true, stepIds: ['start', 'theme'] } });
  });

  it('a submit that lost contact is not repeated: uncertain, unless the page shows its result', async () => {
    const only = journey({ steps: journey().steps.slice(1) });
    const lost = setup();
    lost.app.bug.silentSave = true;
    lost.app.fail.click = { code: 'INTERNAL', times: 1, after: true };
    const r = await lost.run(only);
    expect(r).toMatchObject({ outcome: 'uncertain', failed: { stepId: 'save' }, metrics: { recoveryAttempts: 0, abandonedAt: { reason: 'uncertain' } } });
    expect(r.failed!.actual).toContain('was not repeated');
    expect(lost.app.log.filter((l) => l === 'click Save')).toHaveLength(1);
    const seen = setup();
    seen.app.fail.click = { code: 'INTERNAL', times: 1, after: true };
    expect((await seen.run(only)).outcome).toBe('pass');
    expect(seen.app.log.filter((l) => l === 'click Save')).toHaveLength(1);
  });

  it('contact lost while the click runs proves nothing about it, so it is not tried again', async () => {
    const app = new FakeApp();
    app.bug.silentSave = true;
    const { run } = setup({
      now: () => app.now,
      sleep: async (ms) => app.tick(ms),
      getTab: async () => ({ id: 7, windowId: 1, url: app.url!, title: 'Notes', active: true, status: 'complete', agentControlled: true }),
      executeAction: async (a) => {
        const r = await app.execute(a);
        if (a.type === 'click') throw new Error('port closed');
        return r;
      },
    });
    expect(await run(journey({ steps: journey().steps.slice(1) }))).toMatchObject({ outcome: 'uncertain', failed: { stepId: 'save' }, metrics: { recoveryAttempts: 0 } });
    expect(app.log.filter((l) => l === 'click Save')).toHaveLength(1);
  });

  it('a page that does not load in time, and a state that is right but late, both fail', async () => {
    const load = setup();
    load.app.fail.navigate = { code: 'TIMEOUT', times: 9 };
    expect(await load.run()).toMatchObject({ outcome: 'fail', failed: { phase: 'start', expected: 'the expected state within 10000 ms' }, metrics: { recoveryAttempts: 0 } });
    const late = setup();
    late.app.onAct = (a) => a.type === 'click' && a.target.name === 'Save' && late.app.tick(5_000);
    expect(await late.run()).toMatchObject({ outcome: 'fail', failed: { stepId: 'save', expected: 'the expected state within 2000 ms', actual: 'it took 5020 ms' } });
  });

  it('a report carries per step what a run record needs: effect, attempts with times, checks, and evidence from after the attempt', async () => {
    const { app, run } = setup();
    app.fail.click = { code: 'TARGET_NOT_FOUND', times: 1 };
    app.saveMs = 300;
    app.approvalMs = 500;
    const r = await run();
    expect(r.steps.map((s) => [s.id, s.effect, s.idempotent])).toEqual([['start', 'read', true], ['preconditions', 'read', true], ['theme', 'local', false], ['title', 'local', true], ['save', 'external', false], ['goal', 'read', true], ['read-back', 'read', true]]);
    expect(r.teardown.steps[0]).toMatchObject({ effect: 'external', attempts: [{ outcome: 'done' }] });
    expect(r.steps[2]!.attempts).toMatchObject([{ attempt: 1, outcome: 'not_performed', errorCode: 'TARGET_NOT_FOUND' }, { attempt: 2, outcome: 'done', approvalWaitMs: 500 }]);
    for (const s of r.steps) {
      const last = s.attempts.at(-1)!;
      expect(last.endedAt).toBeGreaterThanOrEqual(last.startedAt);
      // Something was seen after the last attempt started, and every check rests on it.
      expect(s.evidence.some((e) => e.attempt === last.attempt && e.observedAt >= last.startedAt)).toBe(true);
      expect(s.checks.every((c) => c.outcome === 'pass' && c.method === 'programmatic' && c.observedAt >= last.startedAt)).toBe(true);
    }
    const save = r.steps[4]!;
    expect(save.checks.map((c) => [c.checkId, c.expected, c.actual])).toEqual([['journey.notes-create.step.save', undefined, undefined], ['journey.notes-create.step.save.expect.1', 'the page shows "Saved"', 'as expected']]);
    expect(save.evidence.at(-1)).toMatchObject({ kind: 'page_state', summary: 'the page shows "Saved"' });
    expect(save.evidence.at(-1)!.observedAt).toBeGreaterThan(save.attempts[0]!.endedAt!);

    const refused = setup({ scope: allow((a) => a === 'mutate').scope });
    const stopped = (await refused.run()).steps.at(-1)!;
    expect(stopped).toMatchObject({ id: 'save', effect: 'external', attempts: [{ outcome: 'not_performed', errorCode: 'POLICY_BLOCKED' }] });
    expect(stopped.checks.map((c) => c.outcome)).toEqual(['untested', 'untested']);
    const lost = setup();
    lost.app.bug.silentSave = true;
    lost.app.onAct = (a) => a.type === 'type' && (lost.app.fail.click = { code: 'INTERNAL', times: 1, after: true });
    expect((await lost.run()).steps.at(-1)).toMatchObject({ id: 'save', outcome: 'uncertain', attempts: [{ outcome: 'uncertain', errorCode: 'INTERNAL' }] });
  });

  it('hands the options of the run on with every action and reading, re-runs and teardown included', async () => {
    const executeOptions = { projectRun: { planId: 'plan', digest: 'd' } };
    const app = new FakeApp();
    app.bug.silentSave = true;
    const options: unknown[] = [];
    const { run } = setup({
      now: () => app.now,
      sleep: async (ms) => app.tick(ms),
      getTab: async () => ({ id: 7, windowId: 1, url: app.url!, title: 'Notes', active: true, status: 'complete', agentControlled: true }),
      executeAction: (a, o) => (options.push(o), app.execute(a)),
    });
    expect((await run(journey(), { executeOptions, minimize: true })).reproduction?.reruns).toBeGreaterThan(0);
    expect(new Set(options)).toEqual(new Set([executeOptions]));
  });

  it('never opens a manual-only site: not as the site under test, and not from a definition', async () => {
    const { app, asked, run } = setup();
    await expect(run(journey(), { baseUrl: 'https://www.linkedin.com/' })).rejects.toThrow(/manual-only/);
    const seen: string[] = [];
    app.onAct = (a) => void ('url' in a && seen.push(String(a.url)));
    for (const over of [{ start: 'https://www.linkedin.com/feed/' }, { goal: { ...journey().goal, readBack: { via: { url: 'https://www.linkedin.com/feed/' } } } }]) {
      const r = await run({ ...journey(), ...over }).catch((e: Error) => e);
      expect(r instanceof Error ? 'refused' : r.outcome).not.toBe('pass');
    }
    expect(seen.length + asked.length).toBeGreaterThan(0);
    expect(seen.filter((u) => u.includes('linkedin'))).toEqual([]);
  });

  it('a tab lost during a submit is uncertain', async () => {
    const { app, run } = setup();
    app.onAct = (a) => a.type === 'click' && a.target.name === 'Save' && (app.url = undefined);
    expect(await run()).toMatchObject({ outcome: 'uncertain', failed: { stepId: 'save' }, teardown: { state: 'failed' } });
  });

  it('a cancel stops before the next step, declines waiting approvals and still cleans up', async () => {
    const cancelApprovals = vi.fn();
    const { app, run } = setup({ cancelApprovals });
    const stop = new AbortController();
    app.onAct = (a) => a.type === 'type' && stop.abort();
    const r = await run(journey(), { signal: stop.signal });
    expect(r).toMatchObject({ outcome: 'untested', metrics: { abandonedAt: { stepId: 'save', reason: 'cancelled' } }, teardown: { state: 'done' } });
    expect(app.log).toEqual(['navigate /notes', 'click Theme', 'type Sample', 'navigate /reset']);
    expect(cancelApprovals).toHaveBeenCalledTimes(1);
  });

  it('never leaves the site, and one journey runs at a time', async () => {
    const { app, run, runner } = setup();
    app.onAct = (a) => a.type === 'type' && (app.url = 'https://other.example.org/');
    const first = run();
    expect(runner.activeLabel()).toContain('notes-create');
    await expect(run()).rejects.toThrow('A QA journey is running');
    expect(await first).toMatchObject({ outcome: 'untested', failed: { stepId: 'save' } });
    expect(app.log).not.toContain('click Save');
    expect(runner.activeLabel()).toBeUndefined();
    await expect(setup({ otherWork: () => 'A table job is running.' }).run()).rejects.toThrow('table job');
  });

  it('reports carry no query, fragment or account of an address', async () => {
    const { run, runner } = setup();
    const r = await run(journey({ goal: { description: 'Moved.', checks: [{ kind: 'url', equals: '{{baseUrl}}/other?user=1#x' }], readBack: { via: 'reload' } } }), { baseUrl: `${BASE}/?user=1#a` });
    expect(r.baseUrl).toBe(BASE);
    expect(r.failed!.expected).toBe(`the tab is at ${BASE}/other`);
    await expect(runner.run({ definition: journey(), baseUrl: 'https://me:pw@app.example.test', tabId: 7 })).rejects.toThrow('account');
  });
});

describe('interruption', () => {
  const interrupted = async (current: JourneyRecord['current']) => {
    const s = setup();
    const record: JourneyRecord = { id: 'qaj_1', schemaVersion: 1, status: 'running', definition: journey(), baseUrl: BASE, tabId: 7, startedAt: 1, updatedAt: 50, steps: [], ...(current && { current }) };
    await s.store.put(record);
    return s;
  };
  it('the step about to act is stored before it acts', async () => {
    const { app, run, store } = setup();
    const seen: unknown[] = [];
    app.onAct = (a) => a.type === 'click' && seen.push([...store.rows.values()][0]!.current);
    await run();
    expect(seen).toEqual([expect.objectContaining({ phase: 'steps', stepId: 'theme', mutates: false }), expect.objectContaining({ phase: 'steps', stepId: 'save', mutates: true, startedAt: expect.any(Number) })]);
  });
  it('after a restart an open submit is uncertain and nothing is performed until cleanUp is asked for', async () => {
    const { app, runner, store } = await interrupted({ phase: 'steps', stepId: 'save', mutates: true, startedAt: 40 });
    const [r] = await runner.recover();
    expect(r).toMatchObject({ outcome: 'uncertain', failed: { stepId: 'save', position: 3 }, metrics: { abandonedAt: { reason: 'interrupted' } }, teardown: { state: 'pending' } });
    expect(app.log).toEqual([]);
    expect(await runner.recover()).toEqual([]);
    expect(await runner.cleanUp('qaj_1')).toMatchObject({ outcome: 'uncertain', teardown: { state: 'done' } });
    expect(app.log).toEqual(['navigate /reset']);
    await expect(runner.cleanUp('qaj_1')).rejects.toThrow('no teardown waiting');
    expect((await store.get('qaj_1'))?.report?.teardown.state).toBe('done');
  });
  it('an interrupted reading step is only untested; before the first step there is nothing to clean up', async () => {
    const a = await interrupted({ phase: 'steps', stepId: 'theme', mutates: false, startedAt: 40 });
    expect((await a.runner.recover())[0]!.outcome).toBe('untested');
    const b = await interrupted(undefined);
    expect((await b.runner.recover())[0]).toMatchObject({ outcome: 'untested', teardown: { state: 'not_needed' } });
  });
});

describe('shortest reproduction', () => {
  const broken = async (over: Partial<JourneyDefinition> = {}, tweak: (a: FakeApp) => void = () => {}) => {
    const s = setup();
    // The defect: the status never appears. Without a title the page says something else, so the title step is needed.
    s.app.bug.silentSave = true;
    tweak(s.app);
    return { ...s, r: await s.run(journey(over), { minimize: true }) };
  };
  it('drops a step only when a re-run on reset data fails in the same way without it', async () => {
    const { app, r } = await broken({ steps: [journey().steps[1]!, { id: 'scroll', action: { type: 'scroll', direction: 'down' } }, journey().steps[2]!] });
    expect(r.reproduction).toMatchObject({ minimized: true, reruns: 3, stepIds: ['start', 'title', 'save'], steps: [`Open ${BASE}/notes`, 'Type "Sample" into "Title"', 'Click button "Save"'] });
    // Each re-run was followed by a reset, and none is mixed into the journey's own steps.
    expect(app.log.filter((l) => l === 'navigate /reset')).toHaveLength(4);
    expect(r.steps.filter((s) => s.id === 'save')).toHaveLength(1);
    expect(app.log.at(-1)).toBe('navigate /reset');
  });
  it('says why it did not try: not resettable, approvals needed, a goal failure, not asked', async () => {
    expect((await broken({ resettable: false })).r.reproduction).toMatchObject({ minimized: false, reruns: 0, note: expect.stringContaining('not marked as resettable') });
    expect((await broken({}, (a) => (a.approvalMs = 10))).r.reproduction).toMatchObject({ minimized: false, reruns: 0, note: expect.stringContaining('needs approvals') });
    expect((await broken({}, (a) => (a.bug = { falseSave: true }))).r.reproduction).toMatchObject({ minimized: false, reruns: 0, note: expect.stringContaining('only a failed step') });
    const s = setup();
    s.app.bug.silentSave = true;
    expect((await s.run()).reproduction).toMatchObject({ minimized: false, reruns: 0 });
  });
  it('a failure that does not come back is called intermittent, not shortened', async () => {
    const { r } = await broken({}, (a) => {
      let saves = 0;
      a.onAct = (x) => x.type === 'click' && x.target.name === 'Save' && ++saves === 2 && delete a.bug.silentSave;
    });
    expect(r.reproduction).toMatchObject({ minimized: false, reruns: 1, note: expect.stringContaining('intermittent') });
  });
});

describe('storage', () => {
  it('keeps runs in a database of its own', async () => {
    const factory = new IDBFactory();
    const store = new IndexedDbJourneyStore(() => openJourneyDatabase('qa-test', factory));
    const { run } = setup({ store });
    const r = await run();
    expect((await store.list()).map((x) => [x.id, x.status, x.report?.outcome])).toEqual([[r.runId, 'ended', 'pass']]);
    await store.delete(r.runId);
    expect(await store.get(r.runId)).toBeUndefined();
  });
  it('a run that cannot be recorded does not act', async () => {
    const calls = vi.fn();
    const store = new MemoryJourneyStore();
    store.put = () => Promise.reject(new Error('disk full'));
    await expect(setup({ store, executeAction: calls }).run()).rejects.toThrow('disk full');
    expect(calls).not.toHaveBeenCalled();
  });
});
