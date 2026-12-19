/**
 * Milestone 02 deterministic interaction engine benchmark. `npm run bench:primitives`.
 *
 * Every primitive (type, select, check/uncheck, radio, switch, expand, scroll,
 * open tab, wait, count, verify), and Live Tests 06, 07 and 08 before/after,
 * run through the whole orchestrator with a scripted model and a fake page.
 * "Before" is the model-driven path the live runs took (the model acts, then
 * declares the step done); "after" is the compiled instruction.
 *
 * Model calls and browser actions are counted; times are the extension's own
 * overhead with fakes. Not a live Chrome, Ollama or Apple Silicon measurement.
 */
import { describe, expect, it } from 'vitest';
import { Model, page, setup } from '../agent/interactionFixture';

const RUNS = 25;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;
const fmt = (xs: number[]) => `median ${pct(xs, 50).toFixed(2)} ms, p95 ${pct(xs, 95).toFixed(2)} ms`;

async function measure(instruction: string, make = () => ({ model: new Model(), page: page() })) {
  const times: number[] = [];
  let calls = 0;
  let actions = 0;
  for (let i = 0; i < RUNS; i++) {
    const { model, page: p } = make();
    const s = setup(model, p);
    const t0 = performance.now();
    const t = await s.run(instruction);
    times.push(performance.now() - t0);
    expect(t.status, `${instruction}: ${t.error ?? ''}`).toBe('completed');
    expect(t.stats.failed).toBe(0);
    calls = model.calls;
    actions = p.actions.length;
  }
  return { times, calls, actions };
}

describe('deterministic interaction primitives benchmark (Milestone 02)', () => {
  it('every primitive: zero model calls, one action at most per state change', async () => {
    const cases: [string, string, number][] = [
      ['type + verify', 'Enter 5 into the Quantity field and verify its value.', 1],
      ['select + verify', 'Select Option 2 from the dropdown and verify the selection.', 1],
      ['check', 'Check the checkbox 1 checkbox.', 1],
      ['uncheck', 'Uncheck the checkbox 2 checkbox.', 1],
      ['check (already)', 'Check the checkbox 2 checkbox.', 0],
      ['radio', 'Select the Express radio button.', 1],
      ['switch (already on)', 'Ensure the Dark mode switch is on.', 0],
      ['switch off', 'Turn off the Dark mode switch.', 1],
      ['expand section', 'Expand the Shipping details section.', 1],
      ['scroll', 'Scroll to the bottom of the page.', 1],
      ['open tab', 'Open https://docs.example.test/guide in a new tab.', 1],
      ['click + wait + count', 'Click the Add Element button. Wait for the Delete button to appear. Count the Delete buttons.', 1],
      ['ordered sequence', 'Enter 5 into the Quantity field. Select Option 1 from the dropdown. Check the checkbox 1 checkbox. Verify that the checkbox 1 checkbox is checked.', 3],
    ];
    const rows: string[] = [];
    for (const [name, instruction, want] of cases) {
      const r = await measure(instruction);
      expect(r.calls, name).toBe(0);
      expect(r.actions, name).toBe(want);
      rows.push(`${name.padEnd(22)} model calls ${r.calls}, actions ${r.actions}; ${fmt(r.times)}`);
    }
    console.log(`\nPrimitives (${RUNS} runs each; fakes; not a live measurement)\n${rows.join('\n')}\n`);
  });

  it('Live Tests 06, 07, 08 before/after', async () => {
    const step = (description: string) => [{ id: 's1', kind: 'subgoal' as const, description }];
    const scenarios = [
      {
        name: 'LT06 type+verify',
        instruction: 'Enter 12345 into the number input and verify its value. Do not submit anything.',
        before: () => ({ model: new Model(step('Fill the number field as asked'), (n) => (n === 1 ? ['type_text', { ref: 'e1', text: '12345' }] : ['step_done', { evidence: 'The value is 12345.' }])), page: page() }),
      },
      {
        name: 'LT07 dropdown',
        instruction: 'Select Option 2 from the dropdown and verify the selection.',
        before: () => ({ model: new Model(step('Choose the requested option'), (n) => (n === 1 ? ['select_option', { ref: 'e3', value: 'Option 2' }] : ['step_done', { evidence: 'Option 2 is selected.' }])), page: page() }),
      },
      {
        name: 'LT08 ensure checkbox',
        instruction: 'Ensure the first checkbox is checked. Leave the second checkbox unchanged.',
        before: () => ({ model: new Model(step('Set the checkboxes as asked'), (n) => (n === 1 ? ['set_checked', { ref: 'e4', checked: true }] : ['step_done', { evidence: 'The first checkbox is checked.' }])), page: page() }),
      },
    ];
    const rows: string[] = [];
    for (const sc of scenarios) {
      // "Before": the same instruction with an extra sentence the compiler does not take, so the model drives it.
      const before = await measure(`${sc.instruction} Then summarize the page.`, sc.before);
      const after = await measure(sc.instruction);
      expect(after.calls).toBe(0);
      expect(after.actions).toBe(1);
      expect(before.calls).toBeGreaterThan(after.calls);
      rows.push(`${sc.name.padEnd(22)} before: model calls ${before.calls}, actions ${before.actions}; ${fmt(before.times)}`);
      rows.push(`${''.padEnd(22)} after:  model calls ${after.calls}, actions ${after.actions}; ${fmt(after.times)}`);
    }
    console.log(`\nLive Tests 06–08 before/after (${RUNS} runs each; fakes; not a live measurement)\n${rows.join('\n')}\n`);
  });
});
