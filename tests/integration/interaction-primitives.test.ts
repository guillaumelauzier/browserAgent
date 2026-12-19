/**
 * Milestone 02 deterministic interaction primitives (Live Tests 06 and 07).
 *
 * Live Test 06: "Enter 12345 into the number input and verify its value. Do not
 * submit anything." completed with an empty field on the model's word. Here the
 * value is typed and read back from the DOM, false model claims never complete
 * a task, and nothing is submitted.
 * Live Test 07: a dropdown selection took 8 model calls. Every primitive below
 * runs with zero model calls when the instruction is unambiguous.
 *
 * Synthetic page and fakes only.
 */
import { describe, expect, it } from 'vitest';
import { compileInstruction } from '../../src/agent/deterministic/primitives';
import { Model, page, setup } from '../agent/interactionFixture';

const LT06 = 'Enter 12345 into the number input and verify its value. Do not submit anything.';

const types = (p: ReturnType<typeof page>) => p.actions.map((a) => a.type);

describe('Live Test 06: enter a value and verify it on the page; no false completion', () => {
  for (const mode of ['autonomous', 'supervised'] as const) {
    it(`the exact prompt (${mode}): typed once, read back as "12345" from the DOM, nothing submitted, 0 model calls`, async () => {
      const model = new Model();
      const s = setup(model, page(), mode);
      const started = performance.now();
      const t = await s.run(LT06);
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(t.status).toBe('completed');
      expect(model.calls).toBe(0);
      expect(s.page.state.number).toBe('12345');
      expect(s.page.state.submitted).toBe(0);
      expect(s.page.actions).toEqual([expect.objectContaining({ type: 'type', text: '12345', clear: true, pressEnter: false, target: expect.objectContaining({ ref: 'e1' }) })]);
      expect(t.stats.failed).toBe(0);
      expect(t.log.some((l) => l.kind === 'result' && l.text === 'VERIFIED: the "number" field value is "12345" (read from the page)')).toBe(true);
      expect(t.summary).toBe('Entered "12345" into the "number" field (verified: the field\'s value is "12345"). Verified on the page: the "number" field value is "12345". Completed 2 plan steps: 1 verified, 0 failed.');
    });
  }

  it('the field stays empty (the page ignores typing) and the model claims success: the task is NOT completed', async () => {
    // After the engine's read-back fails, the model takes over and declares the step done with a false claim.
    const model = new Model(undefined, () => ['step_done', { evidence: 'The number input contains 12345.' }]);
    const s = setup(model, page({ ignoresTyping: true }));
    const t = await s.run(LT06);
    expect(s.page.state.number).toBe('');
    expect(t.status).not.toBe('completed');
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'question', question: expect.stringContaining('value is "", expected "12345"') });
    expect(t.log.some((l) => /Not completed: the page shows the "number" field value is "", expected "12345"/.test(l.text))).toBe(true);
    expect(s.page.state.submitted).toBe(0);
  });

  it('a model that claims the value without typing anything (no execution evidence) cannot complete the task', async () => {
    // Not compiled (an extra sentence the compiler does not take): the model plans a step the engine cannot run.
    const model = new Model([{ id: 's1', kind: 'subgoal', description: 'Make sure the form has the right number' }], () => ['step_done', { evidence: 'I remember entering 12345; the input contains 12345.' }]);
    const s = setup(model);
    const t = await s.run(`${LT06} Then summarize the form.`);
    expect(types(s.page)).toEqual([]);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ question: expect.stringContaining('expected "12345"') });
  });

  it('an incorrect value on the page (the page rewrites it) is reported, never claimed', async () => {
    const model = new Model(undefined, () => ['step_done', { evidence: 'Done.' }]);
    const s = setup(model, page({ rewrites: (v) => `${v}9` }));
    const t = await s.run(LT06);
    expect(s.page.state.number).toBe('123459');
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ question: expect.stringContaining('value is "123459", expected "12345"') });
  });

  it('a value the field cannot hold is not typed: the owner is asked', async () => {
    const s = setup(new Model());
    const t = await s.run('Enter abc into the number input and verify its value.');
    expect(types(s.page)).toEqual([]);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ question: expect.stringContaining('"abc" is not a number') });
  });

  it('"Do not submit anything": Enter, a submit button and Enter-after-typing are refused for the model', async () => {
    const proposals: [string, Record<string, unknown>][] = [
      ['press_key', { key: 'Enter' }],
      ['click', { ref: 'e8' }],
      ['type_text', { ref: 'e2', text: '5', press_enter: true }],
      ['give_up', { reason: 'stop' }],
    ];
    const model = new Model([{ id: 's1', kind: 'subgoal', description: 'Finish the form' }], (n) => proposals[Math.min(n - 1, proposals.length - 1)]!);
    const s = setup(model);
    const t = await s.run(`${LT06} Then summarize the form.`);
    expect(s.page.state.submitted).toBe(0);
    const refused = t.log.filter((l) => /^REFUSED \(POLICY_BLOCKED\): The owner said not to submit anything/.test(l.text));
    expect(refused.length).toBeGreaterThanOrEqual(2);
  });

  it('ambiguous field (two number inputs): nothing is typed by the engine; the model is asked to handle it', async () => {
    const model = new Model(undefined, () => ['give_up', { reason: 'Two number inputs.' }]);
    const s = setup(model, page({ twoNumberInputs: true }));
    const t = await s.run(LT06);
    expect(types(s.page)).toEqual([]);
    expect(model.calls).toBeGreaterThan(0);
    expect(t.log.some((l) => /2 matching controls/.test(l.text))).toBe(true);
  });

  it('a password field is never filled by the engine', async () => {
    const s = setup(new Model(undefined, () => ['give_up', { reason: 'The owner fills passwords.' }]));
    await s.run('Enter hunter2 into the Password field.');
    expect(types(s.page)).toEqual([]);
  });
});

describe('Live Test 07 and the other primitives: zero model calls for unambiguous interactions', () => {
  const zero = async (instruction: string) => {
    const model = new Model();
    const s = setup(model);
    const t = await s.run(instruction);
    expect(t.status, `${instruction}: ${t.error ?? ''}`).toBe('completed');
    expect(model.calls).toBe(0);
    expect(t.stats.failed).toBe(0);
    expect((t.metrics?.primitives ?? []).every((p) => p.ok)).toBe(true);
    return { t, s };
  };

  it('select and verify: "Select Option 2 from the dropdown and verify the selection."', async () => {
    const { t, s } = await zero('Select Option 2 from the dropdown and verify the selection.');
    expect(s.page.actions).toEqual([expect.objectContaining({ type: 'select', value: 'Option 2', target: expect.objectContaining({ ref: 'e3' }) })]);
    expect(t.summary).toContain('Selected "Option 2" in the dropdown');
  });

  it('check and uncheck, with the result read back; a box already in the asked state is left alone', async () => {
    const { t, s } = await zero('Check the checkbox 1 checkbox. Uncheck the checkbox 2 checkbox. Verify that the checkbox 1 checkbox is checked.');
    expect(s.page.actions.map((a) => [a.type, (a as { checked?: boolean }).checked])).toEqual([
      ['check', true],
      ['check', false],
    ]);
    expect(t.summary).toContain('Verified on the page: "checkbox 1" is checked.');
    const again = await zero('Check the checkbox 1 checkbox.');
    void again;
    const s2 = setup(new Model());
    const t2 = await s2.run('Check the checkbox 2 checkbox.');
    expect(t2.status).toBe('completed');
    expect(types(s2.page)).toEqual([]);
    expect(t2.summary).toContain('was already checked');
  });

  it('radio buttons: "Select the Express radio button"', async () => {
    const { s } = await zero('Select the Express radio button.');
    expect(s.page.state.express).toBe(true);
  });

  it('scroll: a bare single action takes the PERF-13 native route (one parser per form), still 0 model calls', async () => {
    const { s, t } = await zero('Scroll to the bottom of the page.');
    expect(s.page.actions).toEqual([expect.objectContaining({ type: 'scroll', direction: 'bottom' })]);
    expect(t.complexity?.native?.outcome).toBe('executed');
    // With a postcondition, the compiler takes it: scrolled and verified.
    const both = await zero('Scroll to the bottom of the page. Count the Delete buttons.');
    expect(both.t.summary).toContain('Scrolled to the bottom (verified');
  });

  it('open a tab and verify its address', async () => {
    const { s, t } = await zero('Open https://docs.example.test/guide in a new tab.');
    expect(s.page.actions).toEqual([expect.objectContaining({ type: 'openTab', url: 'https://docs.example.test/guide', active: true })]);
    expect(t.summary).toContain('Opened https://docs.example.test/guide in a new tab (verified)');
  });

  it('click, wait for the element, count it', async () => {
    const { t, s } = await zero('Click the Add Element button. Wait for the Delete button to appear. Count the Delete buttons.');
    expect(types(s.page)).toEqual(['click']);
    expect(t.variables.count_delete).toBe(1);
    expect(t.summary).toContain('Counted 1 visible "Delete" button(s) on the page.');
  });

  it('an ordered sequence: type, select, check, verify — in order, each verified, no model call', async () => {
    const { t, s } = await zero('Enter 5 into the Quantity field. Select Option 1 from the dropdown. Check the checkbox 1 checkbox. Verify that the checkbox 1 checkbox is checked.');
    expect(types(s.page)).toEqual(['type', 'select', 'check']);
    expect(s.page.state).toMatchObject({ quantity: '5', select: '1', check1: true, submitted: 0 });
    expect(t.completed).toEqual(['s1', 's2', 's3', 's4']);
  });

  it('anything that needs reasoning is not compiled (the model plans it)', () => {
    for (const i of ['Find the cheapest flight', 'Click the Add Element button and summarize the page', 'Enter my address into the form', 'Select the best option from the dropdown and explain why']) {
      expect(compileInstruction(i), i).toBeUndefined();
    }
  });

  it('wait for an element that never appears: bounded (no endless polling), then the model', async () => {
    const model = new Model(undefined, () => ['give_up', { reason: 'It did not appear.' }]);
    const s = setup(model);
    const t = await s.run('Wait for the Delete button to appear. Click the Delete button.');
    expect(types(s.page)).toEqual([]);
    expect(t.log.some((l) => /did not appear within 5 s/.test(l.text))).toBe(true);
  });
});

const LT08 = 'Ensure the first checkbox is checked. Leave the second checkbox unchanged.';

describe('Live Test 08: idempotent state setting with protected siblings', () => {
  for (const mode of ['autonomous', 'supervised'] as const) {
    it(`the exact prompt (${mode}): one check of the first box, the second untouched and verified unchanged, completed with 0 model calls`, async () => {
      const model = new Model();
      const s = setup(model, page(), mode);
      const started = performance.now();
      const t = await s.run(LT08);
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(t.status).toBe('completed');
      expect(model.calls).toBe(0);
      expect(s.page.actions).toEqual([expect.objectContaining({ type: 'check', checked: true, target: expect.objectContaining({ ref: 'e4' }) })]);
      expect(s.page.state).toMatchObject({ check1: true, check2: true, submitted: 0 });
      expect(t.stats.failed).toBe(0);
      expect(t.plan!.steps.map((x) => x.description)).toEqual(['Make sure the first checkbox is checked']);
      expect(t.spec!.constraints).toContain('the second checkbox is left unchanged.');
      expect(t.log.some((l) => l.text === 'Protected: the second checkbox is checked and will be left unchanged.')).toBe(true);
      expect(t.log.some((l) => l.text === 'VERIFIED: the second checkbox is unchanged (checked)')).toBe(true);
      expect(t.summary).toBe('Checked the first checkbox once (verified on the page: it is checked). Left unchanged as asked (verified): the second checkbox is unchanged (checked). Completed 1 plan step: 1 verified, 0 failed.');
    });
  }

  it('already checked: no mutation at all, still completed and verified', async () => {
    const model = new Model();
    const s = setup(model, page({ check1: true }));
    const t = await s.run(LT08);
    expect(t.status).toBe('completed');
    expect(model.calls).toBe(0);
    expect(s.page.actions).toEqual([]);
    expect(t.summary).toContain('The first checkbox was already checked; nothing changed (verified on the page).');
  });

  it('running the same instruction twice toggles nothing the second time', async () => {
    const p = page();
    const s = setup(new Model(), p);
    await s.run(LT08);
    const after = p.actions.length;
    const t2 = await s.run(LT08);
    expect(t2.status).toBe('completed');
    expect(p.actions.length).toBe(after);
    expect(p.state).toMatchObject({ check1: true, check2: true });
  });

  it('the page flips the protected sibling: the task is NOT completed, and the change is reported with before/after', async () => {
    const s = setup(new Model(), page({ sideEffect: true }));
    const t = await s.run(LT08);
    expect(s.page.state.check2).toBe(false);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'question', question: expect.stringContaining('the second checkbox, which you asked to leave unchanged, is now unchecked (it was checked)') });
  });

  it('the model path: the protected sibling is refused, and re-toggling the achieved state is refused', async () => {
    const proposals: [string, Record<string, unknown>][] = [
      ['click', { ref: 'e4' }],
      ['click', { ref: 'e5' }],
      ['set_checked', { ref: 'e5', checked: false }],
      ['click', { ref: 'e4' }],
      ['step_done', { evidence: 'The first checkbox is checked.' }],
    ];
    const model = new Model([{ id: 's1', kind: 'subgoal', description: 'Set the checkboxes as asked' }], (n) => proposals[Math.min(n - 1, proposals.length - 1)]!);
    const s = setup(model);
    const t = await s.run(`${LT08} Then summarize the page.`);
    expect(s.page.state).toMatchObject({ check1: true, check2: true });
    const refusals = t.log.filter((l) => l.text.startsWith('REFUSED')).map((l) => l.text);
    expect(refusals.filter((r) => r.includes('leave the second checkbox unchanged'))).toHaveLength(1);
    // The refused ref is then withdrawn from the model's view of the page, so a second try is refused too.
    expect(refusals.some((r) => r.includes('e5 is not on the current page'))).toBe(true);
    expect(s.page.actions.filter((a) => 'target' in a && (a.target as { ref?: string }).ref === 'e5')).toEqual([]);
    expect(refusals.some((r) => r.includes('The first checkbox is already checked, as the owner asked'))).toBe(true);
    expect(t.status).toBe('completed');
    expect(t.summary).toContain('the second checkbox is unchanged (checked)');
  });

  it('a protected element that cannot be identified: the owner is asked before anything changes', async () => {
    const s = setup(new Model());
    const t = await s.run('Ensure the first checkbox is checked. Leave the fifth checkbox unchanged.');
    expect(s.page.actions).toEqual([]);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ question: expect.stringContaining('cannot promise to leave it unchanged') });
  });

  it('a contradiction (change and leave the same element) is not compiled', () => {
    expect(compileInstruction('Check the first checkbox. Leave the first checkbox unchanged.')).toBeUndefined();
    expect(compileInstruction('Ensure the first checkbox is checked. Do not change the second checkbox.')).toMatchObject({ constraints: { protect: [{ kind: 'toggle', target: { ordinal: 2, role: 'checkbox' } }] } });
  });

  it('the same idempotent approach: radio, input value, switch, expandable section', async () => {
    const run = async (instruction: string, p = page()) => {
      const model = new Model();
      const s = setup(model, p);
      const t = await s.run(instruction);
      expect(t.status, `${instruction}: ${t.error ?? ''}`).toBe('completed');
      expect(model.calls).toBe(0);
      return { t, p };
    };
    // Radio: selected once, then not again.
    const radio = page();
    await run('Ensure the Express radio button is selected.', radio);
    await run('Ensure the Express radio button is selected.', radio);
    expect(radio.actions.filter((a) => a.type === 'check')).toHaveLength(1);
    // Input value already present: not retyped.
    const input = await run('Make sure the Quantity field is 5.', page({ quantity: '5' }));
    expect(input.p.actions).toEqual([]);
    expect(input.t.summary).toContain('already had the value "5"');
    const typed = await run('Make sure the Quantity field is 5.');
    expect(typed.p.actions).toEqual([expect.objectContaining({ type: 'type', text: '5', pressEnter: false })]);
    // Switch: already on → nothing; off → one change.
    expect((await run('Ensure the Dark mode switch is on.')).p.actions).toEqual([]);
    const off = await run('Turn off the Dark mode switch.');
    expect(off.p.actions).toEqual([expect.objectContaining({ type: 'check', checked: false })]);
    expect(off.t.summary).toContain('Turned off the "Dark mode" switch once (verified on the page: it is off)');
    // Expandable section: one click to expand, none when already expanded.
    const sec = page();
    const e1 = await run('Ensure the Shipping details section is expanded.', sec);
    await run('Expand the Shipping details section.', sec);
    expect(sec.actions.filter((a) => a.type === 'click')).toHaveLength(1);
    expect(sec.state.shipping).toBe(true);
    expect(e1.t.summary).toContain('Expanded the "Shipping details" section once (verified on the page)');
  });

  it('the compiler: ensure/turn/expand forms and protected forms', () => {
    const c = (i: string) => compileInstruction(i)?.steps;
    expect(c('Make sure the last checkbox is unchecked.')).toEqual([{ kind: 'check', target: { name: '', role: 'checkbox', ordinal: -1 }, checked: false }]);
    expect(c('Ensure that the Remember me checkbox is ticked.')).toEqual([{ kind: 'check', target: { name: 'Remember me', role: 'checkbox' }, checked: true }]);
    expect(c('Turn the Wi-Fi switch off.')).toEqual([{ kind: 'check', target: { name: 'Wi-Fi', role: 'switch' }, checked: false }]);
    expect(c('Collapse the first panel.')).toEqual([{ kind: 'expand', target: { name: '', role: 'section', ordinal: 1 }, expanded: false }]);
    expect(c('Ensure Option 2 is selected in the dropdown.')).toEqual([{ kind: 'select', field: {}, option: 'Option 2' }, { kind: 'verify', check: { kind: 'selected', option: 'Option 2' } }]);
    expect(c('Check the second checkbox.')).toEqual([{ kind: 'check', target: { name: '', role: 'checkbox', ordinal: 2 }, checked: true }]);
    expect(c('Verify that the first checkbox is checked.')).toBeUndefined(); // verification alone is not a task
    expect(compileInstruction('Uncheck the first checkbox. Keep the second checkbox as it is. Verify that the second checkbox is unchanged.')?.constraints.protect).toHaveLength(2);
    // Not a toggle, or needs reasoning: the model.
    expect(c('Ensure the form is correct.')).toBeUndefined();
    expect(c('Toggle the first checkbox.')).toBeUndefined();
  });
});
