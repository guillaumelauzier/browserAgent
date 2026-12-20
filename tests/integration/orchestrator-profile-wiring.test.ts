/**
 * PERF-15 follow-up (#174): the performance profile's `maxElementsPerDecision`,
 * `pruneTools` and `summaryFromLog` take effect at runtime, resolved once per
 * run, through the REAL orchestrator and BrowserController (policy, approvals)
 * with a scripted model that records every request. Balanced behaves exactly as
 * before the wiring; invalid stored values fall back through validatePerformance;
 * approvals and verification are identical under every profile.
 *
 * Synthetic pages and a mock model only: these are mock results on a Linux
 * container, not live certification.
 */
import { describe, expect, it } from 'vitest';
import { toolsFor } from '../../src/agent/tools/browserTools';
import type { ResolvedElement } from '../../src/shared/types/results';
import type { PerformanceSettings, Settings } from '../../src/shared/types/settings';
import { element, runTask, syntheticSite, type CallView, type SitePage, type Wire } from '../perf/inferenceHarness';

const ORIGIN = 'https://shop.example.test';
const FILLER = 300;
const page = (path: string, title: string, p: Partial<SitePage> = {}): SitePage => ({ url: `${ORIGIN}${path}`, title, elements: [], text: `${title}. Synthetic text.`, headings: [title], links: [], ...p });

function site() {
  const filler: ResolvedElement[] = Array.from({ length: FILLER }, (_, i) => element({ ref: `e${i + 10}`, role: 'link', tag: 'a', name: `Synthetic filler ${i}` }));
  const form = page('/contact', 'Synthetic Contact Form', {
    elements: [element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true, inForm: true }), element({ ref: 'e3', role: 'button', tag: 'button', type: 'submit', name: 'Submit', inForm: true }), ...filler],
  });
  const thanks = page('/thanks', 'Synthetic Thanks');
  return syntheticSite({ [form.url]: form, [thanks.url]: thanks }, form.url, { onSubmit: { [form.url]: thanks.url } });
}

/** Step text whose PERF-05 needs are known (form, choice), so pruning applies when the profile allows it. */
const STEP = 'Press Submit on the synthetic form';

function model() {
  return (c: CallView): Wire => {
    if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'Submit the synthetic form', inputs: {}, constraints: [], success_criteria: [] } };
    if (c.purpose === 'plan') return { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: STEP }] } };
    if (c.purpose === 'decide') return c.n === 1 ? { name: 'click', args: { ref: 'e3' } } : { name: 'step_done', args: { evidence: 'The thanks page is shown.' } };
    return 'Synthetic summary.';
  };
}

/** Runs the same act task with `performance` stored as given (undefined: absent, as before profiles existed). */
async function run(performance: unknown, o: { summaryFromLog?: boolean } = {}) {
  const views: CallView[] = [];
  const decide = model();
  const r = await runTask({
    instruction: 'Submit the synthetic contact form',
    site: site(),
    decide: (c) => (views.push(c), decide(c)),
    nativeRoutes: false,
    ...(o.summaryFromLog !== undefined && { summaryFromLog: o.summaryFromLog }),
    settings: (s: Settings) => {
      if (performance === undefined) delete (s as { performance?: unknown }).performance;
      else (s as { performance?: unknown }).performance = performance;
    },
  });
  const decisions = views.filter((v) => v.purpose === 'decide');
  expect(decisions.length).toBeGreaterThan(0);
  const first = decisions[0]!;
  const listed = (first.user.match(/^\[e\d+\] /gm) ?? []).length;
  const snapshots = r.content.calls.filter((c) => c.type === 'snapshot').map((c) => (c.body as { options?: { maxElements?: number } }).options?.maxElements);
  expect(snapshots.length).toBeGreaterThan(0);
  return { r, task: r.task, views, decisions, first, listed, snapshots, summaryCalls: views.filter((v) => v.purpose === 'summary').length };
}

const custom = (overrides: Record<string, unknown>, profile = 'balanced'): PerformanceSettings => ({ profile, overrides: { [profile]: overrides } }) as PerformanceSettings;
const fullActTools = toolsFor('act').map((t) => t.name).sort();

describe('PERF-15 wiring: Balanced is a no-op', () => {
  it('absent settings and an explicit Balanced profile behave as before the wiring (100 elements, pruned tools, log summary)', async () => {
    for (const perf of [undefined, { profile: 'balanced' }]) {
      const b = await run(perf);
      expect(b.task.status).toBe('completed');
      // Snapshot read at 200 as before, 100 listed (the PERF-07 default), the rest counted.
      expect(b.snapshots.every((m) => m === 200)).toBe(true);
      expect(b.listed).toBe(100);
      expect(b.first.user).toContain(`(+${FILLER + 2 - 100} more elements not shown`);
      // PERF-05 pruning is on: fewer tools than the step's full set.
      expect(b.first.tools.length).toBeLessThan(fullActTools.length);
      expect(b.first.tools).not.toContain('navigate');
      // PERF-24: an all-verified act task's summary comes from the log, with no summary call.
      expect(b.task.summarySource).toBe('log');
      expect(b.summaryCalls).toBe(0);
    }
  });

  it('every Balanced default written out as an override is the same as no override', async () => {
    const plain = await run({ profile: 'balanced' });
    const explicit = await run(custom({ maxElementsPerDecision: 100, pruneTools: true, summaryFromLog: true }));
    expect(explicit.views.map((v) => [v.purpose, v.tools, v.user])).toEqual(plain.views.map((v) => [v.purpose, v.tools, v.user]));
    expect(explicit.snapshots).toEqual(plain.snapshots);
    expect(explicit.task.summary).toBe(plain.task.summary);
  });
});

describe('PERF-15 wiring: each parameter changes behaviour under a custom profile', () => {
  it('maxElementsPerDecision: lists that many elements per decision', async () => {
    const small = await run(custom({ maxElementsPerDecision: 40 }));
    expect(small.listed).toBe(40);
    expect(small.first.user).toContain(`(+${FILLER + 2 - 40} more elements not shown`);
    expect(small.snapshots.every((m) => m === 200)).toBe(true);
    // Fast and Advanced defaults (60, 150).
    expect((await run({ profile: 'fast' })).listed).toBe(60);
    expect((await run({ profile: 'advanced' })).listed).toBe(150);
  });

  it('maxElementsPerDecision above 200: the snapshot reads that many so they can be listed', async () => {
    const big = await run(custom({ maxElementsPerDecision: 250 }));
    expect(big.snapshots.every((m) => m === 250)).toBe(true);
    expect(big.listed).toBe(250);
    expect(big.first.user).toContain(`(+${FILLER + 2 - 250} more elements not shown`);
  });

  it('pruneTools off: the step is offered its full tool set (the set a pruned offer widens to)', async () => {
    const off = await run(custom({ pruneTools: false }));
    expect([...off.first.tools].sort()).toEqual(fullActTools);
    const on = await run({ profile: 'balanced' });
    expect(on.first.tools.length).toBeLessThan(off.first.tools.length);
    // Advanced defaults to off; Fast to on.
    expect([...(await run({ profile: 'advanced' })).first.tools].sort()).toEqual(fullActTools);
    expect((await run({ profile: 'fast' })).first.tools).toEqual(on.first.tools);
  });

  it('summaryFromLog off: the model writes the summary of an all-verified task', async () => {
    const off = await run(custom({ summaryFromLog: false }));
    expect(off.task.status).toBe('completed');
    expect(off.task.summarySource).toBeUndefined();
    expect(off.summaryCalls).toBe(1);
    expect(off.task.summary).toBe('Synthetic summary.');
    const adv = await run({ profile: 'advanced' });
    expect(adv.summaryCalls).toBe(1);
    expect(adv.task.summarySource).toBeUndefined();
  });

  it('summaryFromLog on in the profile does not override the orchestrator option being off', async () => {
    const r = await run({ profile: 'fast' }, { summaryFromLog: false });
    expect(r.summaryCalls).toBe(1);
    expect(r.task.summarySource).toBeUndefined();
  });

  it('a native route still summarises from the log when the profile turns summaryFromLog off', async () => {
    const r = await runTask({
      instruction: 'Click the Submit button',
      site: site(),
      decide: () => {
        throw new Error('the model must not be called');
      },
      settings: (s) => void ((s as { performance?: unknown }).performance = custom({ summaryFromLog: false }, 'advanced')),
    });
    expect(r.task.status).toBe('completed');
    expect(r.task.complexity?.native?.outcome).toBe('executed');
    expect(r.calls).toHaveLength(0);
    expect(r.task.summarySource).toBe('log');
  });
});

describe('PERF-15 wiring: invalid or missing values fall back via validatePerformance', () => {
  const hostile: [string, unknown][] = [
    ['out-of-range and wrong-typed overrides', custom({ maxElementsPerDecision: 0, pruneTools: 'no', summaryFromLog: 1 })],
    ['a fractional and a huge element count', custom({ maxElementsPerDecision: 1.5 })],
    ['an element count above the bound', custom({ maxElementsPerDecision: 1_001 })],
    ['an unknown profile', { profile: 'turbo', overrides: { turbo: { maxElementsPerDecision: 5, pruneTools: false } } }],
    ['a non-object', 'fast'],
    ['null overrides', { profile: 'balanced', overrides: null }],
  ];
  for (const [name, perf] of hostile) {
    it(name, async () => {
      const r = await run(perf);
      expect(r.listed).toBe(100);
      expect(r.snapshots.every((m) => m === 200)).toBe(true);
      expect(r.first.tools.length).toBeLessThan(fullActTools.length);
      expect(r.task.summarySource).toBe('log');
    });
  }
});

describe('PERF-15 wiring: approvals, policy and verification are never relaxed', () => {
  it('plan approval, per-action approvals, audit and verification are identical under every profile and a custom one', async () => {
    const shape = async (perf: unknown) => {
      const r = await run(perf);
      return {
        status: r.task.status,
        approvalsAsked: r.r.approvalsAsked,
        approvalRequests: r.r.approvalRequests.map((a) => ({ summary: a.summary, reasons: a.reasons })),
        auditEntries: r.r.audit.length,
        actions: r.r.actions,
        stats: { actions: r.task.stats.actions, verified: r.task.stats.verified, unverified: r.task.stats.unverified, failed: r.task.stats.failed },
        report: { authorization: r.task.report?.authorization, actions: r.task.report?.actions },
      };
    };
    const base = await shape({ profile: 'balanced' });
    // The controller asked for the submit approval in supervised mode.
    expect(base.approvalsAsked).toBeGreaterThan(0);
    expect(base.stats.verified).toBeGreaterThan(0);
    for (const perf of [{ profile: 'fast' }, { profile: 'advanced' }, custom({ maxElementsPerDecision: 1, pruneTools: false, summaryFromLog: false }, 'fast')]) {
      expect(await shape(perf)).toEqual(base);
    }
  });
});
