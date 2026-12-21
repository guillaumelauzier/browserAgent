/**
 * #238 benchmark: deterministic DOM queries and assertions through the whole task pipeline (scope, plan, approval,
 * dispatch through the REAL BrowserController, evidence, report) with a model that fails the run if it is called.
 * One BENCH line per query kind: model calls, prompt tokens, retries, browser actions, median and p95 wall time, and
 * the evaluation time in code. `npm run bench:domquery`.
 *
 * Synthetic pages; the browser is simulated (the content script is a fake), so the times are the extension's own
 * overhead, measured in CI or the container: NOT live-certified Chrome timings.
 */
import { describe, expect, it } from 'vitest';
import type { ResolvedElement, SelectOption } from '../../src/shared/types/results';
import { parseDomQueryJson } from '../../src/agent/domQueryJson';
import { element, runTask, syntheticSite, type CallView, type SitePage, type Wire } from './inferenceHarness';

const ORIGIN = 'https://bench.example.test';
const RUNS = 15;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;

const never = (c: CallView): Wire => {
  throw new Error(`the model must not be called (${c.purpose})`);
};

const options = (n: number): SelectOption[] => Array.from({ length: n }, (_, i) => ({ text: `Synthetic option ${i + 1}`, value: `o${i + 1}`, selected: i === 0, disabled: false, ...(i >= n / 2 && { group: 'Second half' }) }));

/** The owner's case: 2 visible and 1 hidden Delete buttons, plus a small synthetic form. */
function smallPage(): ResolvedElement[] {
  return [
    element({ ref: 'e1', role: 'button', tag: 'button', name: 'Delete' }),
    element({ ref: 'e2', role: 'button', tag: 'button', name: 'Delete' }),
    element({ ref: 'e3', role: 'button', tag: 'button', name: 'Delete', visible: false, inViewport: false }),
    element({ ref: 'e4', role: 'button', tag: 'button', name: 'Save', disabled: true }),
    element({ ref: 'e5', role: 'checkbox', tag: 'input', type: 'checkbox', name: 'Terms', checked: true }),
    element({ ref: 'e6', role: 'radio', tag: 'input', type: 'radio', name: 'Express', checked: false }),
    element({ ref: 'e7', role: 'textbox', tag: 'input', type: 'email', name: 'Email', editable: true, value: 'person@example.test' }),
    element({ ref: 'e8', role: 'combobox', tag: 'select', name: 'Country', value: 'o1', selectedText: 'Synthetic option 1', optionCount: 12, options: options(12) }),
  ];
}

/** About 500 interactive elements: rows of Delete/Edit buttons and links, some hidden, and a 200-option dropdown. */
function largePage(): ResolvedElement[] {
  const out: ResolvedElement[] = [];
  for (let i = 0; i < 165; i++) {
    out.push(element({ ref: `e${3 * i + 1}`, role: 'button', tag: 'button', name: 'Delete', ...(i % 11 === 0 && { visible: false, inViewport: false }) }));
    out.push(element({ ref: `e${3 * i + 2}`, role: 'button', tag: 'button', name: 'Edit' }));
    out.push(element({ ref: `e${3 * i + 3}`, role: 'link', tag: 'a', name: `Synthetic row ${i + 1}`, href: `${ORIGIN}/row/${i + 1}` }));
  }
  out.push(element({ ref: 'e900', role: 'combobox', tag: 'select', name: 'Item', value: 'o1', selectedText: 'Synthetic option 1', optionCount: 350, options: options(200) }));
  return out;
}

function site(elements: ResolvedElement[]) {
  const p: SitePage = { url: `${ORIGIN}/list`, title: 'Synthetic list', text: 'Synthetic list. Order saved.', headings: ['Synthetic list'], links: [], elements };
  return syntheticSite({ [p.url]: p }, p.url);
}

/** Every supported query kind, on the small page, with its expected outcome. */
const KINDS: [string, string, string][] = [
  ['count', 'How many visible Delete buttons are there?', 'answered'],
  ['count_assert_pass', 'There are exactly 2 Delete buttons', 'passed'],
  ['count_assert_fail', 'Verify that there are exactly 3 Delete buttons', 'failed'],
  ['exists', 'Is there a Save button?', 'answered'],
  ['state_disabled', 'Is the Save button disabled?', 'answered'],
  ['nth', 'Is the 2nd Delete button enabled?', 'answered'],
  ['last', 'Verify that the last Delete button is enabled', 'passed'],
  ['nth_out_of_range', 'Is the 5th Delete button enabled?', 'inconclusive'],
  ['visibility', 'Is the Delete button visible?', 'inconclusive'],
  ['checkbox', 'Is the Terms checkbox checked?', 'answered'],
  ['radio', 'Is the Express radio button selected?', 'answered'],
  ['value', 'What is the value of the Email field?', 'answered'],
  ['value_assert', 'Verify that the Email field contains "example.test"', 'passed'],
  ['selected', 'Which option is selected in the Country dropdown?', 'answered'],
  ['options_list', 'What are the options in the Country dropdown?', 'answered'],
  ['options_count', 'How many options does the Country dropdown have?', 'answered'],
  ['options_has', "Is 'Synthetic option 3' an option in the Country dropdown?", 'answered'],
  ['text', 'Verify that the page shows "Order saved"', 'passed'],
  ['text_absent_pass', 'Verify the page does not show "Order pending"', 'passed'],
  ['text_absent_fail', 'Verify the page does not show "Order saved"', 'failed'],
  ['options_json', 'List Country dropdown options as JSON', 'answered'],
];

/** Larger pages: ~500 elements, and a 200-option dropdown (350 in all, the list capped). */
const LARGE: [string, string, string][] = [
  ['large_count_500', 'How many visible Delete buttons are there?', 'answered'],
  ['large_count_assert_500', 'There are exactly 150 Delete buttons', 'passed'],
  ['large_options_200', 'List the options of the Item dropdown', 'answered'],
];

async function bench(name: string, instruction: string, outcome: string, elements: () => ResolvedElement[]) {
  const wall: number[] = [];
  const evalMs: number[] = [];
  let modelCalls = 0;
  let promptTokens = 0;
  let retries = 0;
  let actions = 0;
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    const r = await runTask({ instruction, site: site(elements()), decide: never });
    wall.push(performance.now() - t0);
    expect(r.task.status, name).toBe('completed');
    expect(r.task.domQuery?.outcome, name).toBe(outcome);
    if (name === 'options_json') expect(parseDomQueryJson(r.task.summary ?? '')?.options).toHaveLength(12);
    modelCalls += r.calls.length + r.task.stats.modelCalls;
    promptTokens += r.calls.reduce((a, c) => a + c.promptTokens, 0) + (r.task.metrics?.model.promptTokens ?? 0);
    retries += r.task.metrics?.model.retries ?? 0;
    actions += r.actions.length;
    evalMs.push(r.task.domQuery!.evalMs);
  }
  const line = { op: name, runs: RUNS, modelCalls, promptTokens, retries, browserActionsPerRun: actions / RUNS, medianMs: +pct(wall, 50).toFixed(2), p95Ms: +pct(wall, 95).toFixed(2), evalMedianMs: +pct(evalMs, 50).toFixed(3) };
  console.log(`BENCH ${JSON.stringify(line)}`);
  expect(modelCalls).toBe(0);
  expect(promptTokens).toBe(0);
  expect(retries).toBe(0);
  expect(line.browserActionsPerRun).toBe(1);
  expect(line.p95Ms).toBeLessThan(1_000);
}

describe('#238 deterministic DOM query benchmark (synthetic; 0 model calls, 0 retries, 0 prompt tokens, < 1 s)', () => {
  for (const [name, instruction, outcome] of KINDS) it(name, () => bench(name, instruction, outcome, smallPage));
  for (const [name, instruction, outcome] of LARGE) it(name, () => bench(name, instruction, outcome, largePage));
});
