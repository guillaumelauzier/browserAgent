/**
 * The owner's routine-action baseline (#174, #238, #239), benchmarked through the whole pipeline: scope, compile or
 * query parse, plan, plan approval (supervised), dispatch through the REAL BrowserController with its approval gate,
 * read-back on the page, report. The model fails the run if it is called. `npm run bench:routine`.
 *
 * One BENCH line per scenario: model calls, prompt tokens, retries, mutating browser actions per run, median and p95
 * wall time, and the owner's live baseline for the same kind of task. Synthetic page; the content script is a fake,
 * so the times are the extension's own overhead measured in CI or the container: NOT live-certified Chrome timings,
 * and NOT comparable one-to-one with the owner's live numbers, which include a real page and a local model.
 */
import { describe, expect, it } from 'vitest';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { PageInspection } from '../../src/shared/types/results';
import { routinePage, ROUTINE_URL, type RoutineOptions } from '../agent/routineFixture';
import { FakeContent, FakeNavigation, FakeTabs, tab } from '../integration/fakes';
import { runTask, type BrowserOp, type CallView, type syntheticSite, type Wire } from './inferenceHarness';

const RUNS = 15;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;
const never = (c: CallView): Wire => {
  throw new Error(`the model must not be called (${c.purpose})`);
};

/** The routine page behind the real BrowserController: snapshots, resolves and actions go through FakeContent. */
function routineSite(o: RoutineOptions = {}) {
  const page = routinePage(o);
  const tabs = new FakeTabs();
  tabs.tabs.set(1, tab({ id: 1, url: ROUTINE_URL, title: 'Synthetic routine form' }));
  const ops: BrowserOp[] = [];
  const content = new FakeContent({
    pageInfo: () => ({ url: ROUTINE_URL, title: 'Synthetic routine form', readyState: 'complete', documentId: 'd1' }),
    snapshot: () => {
      const s = page.snapshot();
      ops.push({ type: 'content:snapshot', resultChars: JSON.stringify(s).length });
      return s;
    },
    resolve: (body: { target: { ref?: string } }) => {
      const el = page.elements().find((e) => e.ref === body.target.ref);
      if (!el) throw Object.assign(new Error('not found'), { code: 'TARGET_NOT_FOUND' });
      return el;
    },
    perform: (body: { action: BrowserAction }) => {
      const ref = 'target' in body.action && body.action.target && 'ref' in body.action.target ? body.action.target.ref : undefined;
      const target = page.elements().find((e) => e.ref === ref);
      const applied = page.apply(body.action);
      return { verification: { status: applied ? 'verified' : 'failed', evidence: [applied ? 'synthetic page changed' : 'no change'] }, ...(target && { target }) };
    },
    inspect: () => ({ url: ROUTINE_URL, title: 'Synthetic routine form', lang: 'en', meta: {}, headings: [], links: [], text: 'Synthetic routine form.' }) as unknown as PageInspection,
    extractText: () => ({ text: 'Synthetic routine form.', truncated: false }),
    waitFor: () => ({ satisfied: true, elapsedMs: 0 }),
  } as never);
  const nav = new FakeNavigation(tabs);
  const site = { tabs, content, nav, ops, current: () => ({ url: ROUTINE_URL }), reset: () => undefined } as unknown as ReturnType<typeof syntheticSite>;
  return { site, page };
}

type Budget = 'query' | 'single' | 'click_verify' | 'multi_step';
const BUDGET_MS: Record<Budget, number> = { query: 1_000, single: 1_000, click_verify: 3_000, multi_step: 5_000 };

interface Scenario {
  name: string;
  instruction: string;
  budget: Budget;
  /** The owner's live observation for this kind of task (main before the deterministic work); text only. */
  baseline: string;
  options?: RoutineOptions;
  /** Mutating browser actions expected per run (clicks, typing, selection, checks). */
  mutations: number;
  check?: (p: ReturnType<typeof routinePage>) => void;
}

const SCENARIOS: Scenario[] = [
  { name: 'single_text_entry', instruction: 'Type "Bob" into the Name field', budget: 'single', baseline: '17–27 ms, 0 model calls', mutations: 1, check: (p) => expect(p.state.name).toBe('Bob') },
  { name: 'checkbox', instruction: 'Check the Terms checkbox', budget: 'single', baseline: '66 ms, 0 model calls', mutations: 1, check: (p) => expect(p.state.terms).toBe(true) },
  { name: 'checkbox_idempotent', instruction: 'Check the Terms checkbox', budget: 'single', baseline: '0 mutations, 0 model calls', options: { terms: true }, mutations: 0 },
  { name: 'text_replacement', instruction: 'Replace the text in the Name field with "Bob"', budget: 'single', baseline: '47 s of AI processing', mutations: 1, check: (p) => expect(p.state.name).toBe('Bob') },
  { name: 'text_partial_replace', instruction: 'Replace "Call" with "Phone" in the Notes field', budget: 'single', baseline: '47 s of AI processing (replacement)', mutations: 1, check: (p) => expect(p.state.notes).toBe('Phone back') },
  { name: 'text_clear', instruction: 'Clear the Notes field', budget: 'single', baseline: 'not measured (model path on main)', mutations: 1, check: (p) => expect(p.state.notes).toBe('') },
  { name: 'text_append', instruction: 'Append " (urgent)" to the Notes field', budget: 'single', baseline: 'not measured (model path on main)', mutations: 1, check: (p) => expect(p.state.notes).toBe('Call back (urgent)') },
  { name: 'element_count', instruction: 'How many Delete buttons are there?', budget: 'query', baseline: '42 s, 6 model calls', mutations: 0 },
  { name: 'value_assertion', instruction: 'Verify that the Name field is "Alice"', budget: 'query', baseline: 'not measured (model path on main)', mutations: 0 },
  { name: 'dropdown_inspection', instruction: 'What are the dropdown options?', budget: 'query', baseline: 'invalid model output, repeated retries', mutations: 0 },
  { name: 'dropdown_selection', instruction: 'Set the Country dropdown to Japan', budget: 'single', baseline: 'invalid model output, repeated retries', mutations: 1, check: (p) => expect(p.state.country).toBe('jp') },
  { name: 'selective_removal', instruction: 'Click the 2nd Delete button and verify there are exactly 2 Delete buttons', budget: 'click_verify', baseline: '40.8 s, 7 model calls', mutations: 1, check: (p) => expect(p.state.rows).toEqual([1, 3]) },
  { name: 'bounded_repetition', instruction: 'Click the Add item button 3 times and verify there are exactly 6 Delete buttons', budget: 'click_verify', baseline: 'not measured (model path on main)', mutations: 3, check: (p) => expect(p.state.rows).toHaveLength(6) },
  {
    name: 'combined_routine',
    instruction: 'Type Bob into the Name field, check the Terms checkbox and select "Canada" from the Country dropdown',
    budget: 'multi_step',
    baseline: 'complex planning, timeouts',
    mutations: 3,
    check: (p) => expect(p.state).toMatchObject({ name: 'Bob', terms: true, country: 'ca', submitted: 0 }),
  },
  {
    name: 'combined_routine_5_steps',
    instruction: 'Clear the Notes field. Type "bob@example.test" into the Email field, check the Terms checkbox and set the Country dropdown to Japan. Click the last Delete button.',
    budget: 'multi_step',
    baseline: 'complex planning, timeouts',
    mutations: 5,
    check: (p) => expect(p.state).toMatchObject({ notes: '', email: 'bob@example.test', terms: true, country: 'jp', rows: [1, 2], submitted: 0 }),
  },
];

const MUTATING = new Set(['click', 'type', 'select', 'check', 'pressKey', 'navigate', 'scroll']);

async function bench(s: Scenario) {
  const wall: number[] = [];
  let modelCalls = 0;
  let promptTokens = 0;
  let retries = 0;
  let mutations = 0;
  for (let i = 0; i < RUNS; i++) {
    const { site, page } = routineSite(s.options);
    const t0 = performance.now();
    const r = await runTask({ instruction: s.instruction, site, decide: never });
    wall.push(performance.now() - t0);
    expect(r.task.status, s.name).toBe('completed');
    modelCalls += r.calls.length + r.task.stats.modelCalls;
    promptTokens += r.calls.reduce((a, c) => a + c.promptTokens, 0) + (r.task.metrics?.model.promptTokens ?? 0);
    retries += r.task.metrics?.model.retries ?? 0;
    mutations += r.actions.filter((a) => MUTATING.has(a.type)).length;
    s.check?.(page);
  }
  const line = { op: s.name, runs: RUNS, modelCalls, promptTokens, retries, mutationsPerRun: mutations / RUNS, medianMs: +pct(wall, 50).toFixed(2), p95Ms: +pct(wall, 95).toFixed(2), budgetMs: BUDGET_MS[s.budget], ownerBaseline: s.baseline };
  console.log(`BENCH ${JSON.stringify(line)}`);
  expect(modelCalls).toBe(0);
  expect(promptTokens).toBe(0);
  expect(retries).toBe(0);
  expect(line.mutationsPerRun).toBe(s.mutations);
  expect(line.p95Ms).toBeLessThan(BUDGET_MS[s.budget]);
}

describe('owner routine baseline (synthetic; real BrowserController; 0 model calls; budget per kind)', () => {
  for (const s of SCENARIOS) it(s.name, () => bench(s));
});
