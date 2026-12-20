/**
 * PERF-09 (#174): code completes an act step after a verified action when its
 * criterion is machine-checkable (src/agent/verification/stepCriterion.ts),
 * through the REAL orchestrator and BrowserController (policy, approvals,
 * verification) with a scripted model that records every request.
 *
 * Only verified results count: an action without observable change, a click on
 * another element, a refused action, a condition step or a profile with
 * `completeVerifiedSteps` off all leave the step to the model, as before.
 *
 * Synthetic pages and a mock model only: mock results on a Linux container,
 * not live certification.
 */
import { describe, expect, it } from 'vitest';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { Settings } from '../../src/shared/types/settings';
import { element, runTask, syntheticSite, type CallView, type SitePage, type Wire } from '../perf/inferenceHarness';

const ORIGIN = 'https://shop.example.test';
const page = (path: string, title: string, p: Partial<SitePage> = {}): SitePage => ({ url: `${ORIGIN}${path}`, title, elements: [], text: `${title}. Synthetic text.`, headings: [title], links: [], ...p });

function site(o: { unverifiedRefs?: string[] } = {}) {
  const results = page('/results', 'Synthetic Shop — Results', {
    elements: [element({ ref: 'e1', role: 'link', tag: 'a', name: 'Synthetic Widget A', href: `${ORIGIN}/item/a` }), element({ ref: 'e2', role: 'link', tag: 'a', name: 'Synthetic Widget B', href: `${ORIGIN}/item/b` })],
  });
  const a = page('/item/a', 'Synthetic Widget A');
  const b = page('/item/b', 'Synthetic Widget B');
  const s = syntheticSite({ [results.url]: results, [a.url]: a, [b.url]: b }, results.url);
  if (o.unverifiedRefs?.length) {
    // The click runs but the browser observes no change (uncertain): verification is not "verified".
    const perform = s.content.handlers.perform as (body: { action: BrowserAction }) => { verification: { status: string; evidence: string[] } };
    s.content.handlers.perform = ((body: { action: BrowserAction }) => {
      const r = perform(body);
      const ref = 'target' in body.action && body.action.target && 'ref' in body.action.target ? body.action.target.ref : undefined;
      return ref && o.unverifiedRefs!.includes(ref) ? { ...r, verification: { status: 'no_observable_change', evidence: [] } } : r;
    }) as never;
  }
  return s;
}

const STEP = 'Open the result "Synthetic Widget A"';

/** `clicks`: the refs the model clicks, in order; afterwards it reports step_done. */
function model(clicks: string[], o: { condition?: boolean } = {}) {
  let i = 0;
  return (c: CallView): Wire => {
    if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'Open Synthetic Widget A', inputs: {}, constraints: [], success_criteria: ['The item page is open'] } };
    if (c.purpose === 'plan') {
      const steps: unknown[] = [{ id: 's1', kind: 'subgoal', description: STEP }];
      if (o.condition) steps.push({ id: 'c1', kind: 'condition', description: 'Is "Synthetic Widget A" open?', when: 'The item page is open', then: [{ id: 'c1a', kind: 'subgoal', description: 'Remember that the synthetic item is open as verdict' }], else: [] });
      return { name: 'submit_plan', args: { steps } };
    }
    if (c.purpose === 'condition') return { name: 'evaluate_condition', args: { result: true, evidence: 'The synthetic item page is open.' } };
    if (c.purpose === 'decide') return i < clicks.length ? { name: 'click', args: { ref: clicks[i++]! } } : { name: 'step_done', args: { evidence: 'The synthetic item page is open.' } };
    return 'Synthetic summary.';
  };
}

async function run(clicks: string[], o: { profile?: Settings['performance']; unverifiedRefs?: string[]; condition?: boolean } = {}) {
  const r = await runTask({
    instruction: 'On this synthetic shop, open the result Synthetic Widget A',
    site: site(o),
    decide: model(clicks, o),
    nativeRoutes: false,
    ...(o.profile && { settings: (s: Settings) => (s.performance = o.profile!) }),
  });
  const decisions = r.calls.filter((c) => c.purpose === 'decide').map((c) => c.answer);
  const inCode = r.task.log.filter((e) => e.kind === 'thought' && /^Step done in code: /.test(e.text));
  return { r, task: r.task, decisions, inCode };
}

describe('PERF-09: code completes verified steps', () => {
  it('Balanced (default): a verified click on the named result completes the step with no step_done decision', async () => {
    for (const profile of [undefined, { profile: 'balanced' as const }, { profile: 'fast' as const }]) {
      const x = await run(['e1'], { ...(profile && { profile }) });
      expect(x.task.status).toBe('completed');
      expect(x.decisions).toEqual(['click']);
      expect(x.inCode.map((e) => e.stepKey)).toEqual(['s1']);
      expect(x.inCode[0]!.text).toMatch(/clicked link "Synthetic Widget A" \(verified\)/);
      expect(x.task.completed).toContain('s1');
      expect(x.task.stats).toMatchObject({ actions: 1, verified: 1, unverified: 0, failed: 0 });
    }
  });

  it('completeVerifiedSteps off (Advanced, or a Balanced override): the model reports step_done as before', async () => {
    for (const profile of [{ profile: 'advanced' as const }, { profile: 'balanced' as const, overrides: { balanced: { completeVerifiedSteps: false } } }]) {
      const x = await run(['e1'], { profile });
      expect(x.task.status).toBe('completed');
      expect(x.decisions).toEqual(['click', 'step_done']);
      expect(x.inCode).toHaveLength(0);
    }
  });

  it('an uncertain result (no observable change) never completes the step in code: the model is asked, and step_done is checked as before', async () => {
    const x = await run(['e1'], { unverifiedRefs: ['e1'] });
    expect(x.inCode).toHaveLength(0);
    expect(x.decisions[0]).toBe('click');
    expect(x.decisions.slice(1)).toContain('step_done');
    expect(x.task.stats.unverified).toBe(1);
    // ResultVerifier still rejects the first step_done after an action with no observable change (unchanged recovery).
    expect(x.r.calls.some((c) => c.purpose === 'decide' && /Your step_done was not accepted/.test(c.canonical))).toBe(true);
  });

  it('a verified click on another element is not the criterion: the model decides next', async () => {
    const x = await run(['e2']);
    expect(x.inCode).toHaveLength(0);
    expect(x.decisions).toEqual(['click', 'step_done']);
  });

  it('a refused proposal is not a result: the step completes in code only after the later verified click', async () => {
    const x = await run(['e99', 'e1']);
    expect(x.task.status).toBe('completed');
    expect(x.decisions).toEqual(['click', 'click']);
    expect(x.task.log.some((e) => e.kind === 'result' && /^REFUSED/.test(e.text))).toBe(true);
    expect(x.inCode.map((e) => e.stepKey)).toEqual(['s1']);
  });

  it('a condition step is never decided in code, and a step with no browser action keeps its step_done decision', async () => {
    const x = await run(['e1'], { condition: true });
    expect(x.task.status).toBe('completed');
    expect(x.r.calls.filter((c) => c.purpose === 'condition')).toHaveLength(1);
    expect(x.inCode.map((e) => e.stepKey)).toEqual(['s1']);
    // The then-branch step has no browser action, so nothing for code to check: the model reports it done.
    expect(x.decisions).toEqual(['click', 'step_done']);
  });
});
