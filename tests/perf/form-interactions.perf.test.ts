// @vitest-environment jsdom
/**
 * #239 / #174: deterministic form interactions benchmark. `npm run bench:forms`.
 *
 * Each operation runs through the REAL ExecutionOrchestrator, BrowserController (policy, approvals), and the
 * content-side PageController (TypingController, FormController) on the synthetic fixture page
 * tests/fixtures/forms/form-interactions.html in jsdom, in supervised mode with the plan approved (as the owner does),
 * the production orchestrator flags and a model that counts calls. Asserted per operation: completed, 0 model calls,
 * and under 2 000 ms from the approval to the end of the task. BENCH lines give median and p95.
 *
 * SYNTHETIC: Linux container, jsdom, fakes for the Chrome tab APIs. Not a live Chrome, not the owner's M3 Pro.
 * Real-browser numbers come from tests/e2e/form-interactions.spec.ts (still synthetic) and the owner's live check in
 * docs/FORM-INTERACTIONS.md.
 */
import '../setup';
import { describe, expect, it } from 'vitest';
import { loadFormPage, makeFormEnv, submits } from '../agent/formFixture';

const RUNS = 20;
const BUDGET_MS = 2_000;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;

const OPERATIONS: [name: string, instruction: string, prepare?: string][] = [
  ['type text', 'Type "Synthetic Person" into the Full name field'],
  ['type email', 'Type "person@example.test" into the Contact email field'],
  ['type number', 'Enter 42 into the Quantity field and verify its value'],
  ['type textarea', 'Type "Synthetic note" into the Notes field'],
  ['select (label != value)', 'Select Pro from the Plan dropdown and verify the selection'],
  ['check', 'Check the News checkbox'],
  ['uncheck', 'Uncheck the Updates checkbox'],
  ['radio', 'Select the Express radio button'],
  ['switch', 'Turn on the Alerts switch'],
  ['idempotent repeat (multi-field, already done)', 'Type "Synthetic Person" into the Full name field. Check the News checkbox. Turn on the Alerts switch.', 'Type "Synthetic Person" into the Full name field. Check the News checkbox. Turn on the Alerts switch.'],
  [
    'multi-field form',
    'Type "person@example.test" into the Contact email field. Type "Synthetic Person" into the Full name field. Enter 7 into the Quantity field. Select Pro from the Plan dropdown. Check the News checkbox. Select the Express radio button. Leave the Beta features checkbox unchanged. Do not submit the form.',
  ],
];

describe('#239 form interactions benchmark (real BrowserController with approval, synthetic page)', () => {
  it('every simple operation: 0 model calls and under 2 s after approval', async () => {
    const lines: string[] = [];
    for (const [name, instruction, prepare] of OPERATIONS) {
      const times: number[] = [];
      let actions = 0;
      for (let i = 0; i < RUNS; i++) {
        loadFormPage();
        const e = makeFormEnv({ mode: 'supervised' });
        if (prepare) expect((await e.run(prepare)).task.status).toBe('completed');
        const before = e.performed.length;
        const { task, afterApprovalMs, planApproval } = await e.run(instruction);
        expect(task.status, `${name}: ${task.error ?? JSON.stringify(task.pending ?? {})}`).toBe('completed');
        expect(planApproval).toBe(true);
        expect(e.model.calls).toBe(0);
        expect(submits()).toBe(0);
        expect(afterApprovalMs).toBeLessThan(BUDGET_MS);
        times.push(afterApprovalMs);
        actions = e.performed.length - before;
      }
      lines.push(`BENCH forms ${name}: runs=${RUNS} model_calls=0 actions=${actions} after_approval median=${pct(times, 50).toFixed(1)} ms p95=${pct(times, 95).toFixed(1)} ms max=${Math.max(...times).toFixed(1)} ms (budget ${BUDGET_MS} ms; synthetic, jsdom)`);
    }
    console.log(lines.join('\n'));
  });
});
