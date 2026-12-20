/**
 * The owner's routine-action baseline (#174, #238, #239): every wording below sent the task through model planning
 * on main @ 051d18d. Text replacement took 47 s of AI processing, selective removal 40.8 s and 7 model calls, dropdown
 * inspection failed with invalid model output, and combined routine actions over-planned and timed out. Here each one
 * is compiled (or evaluated) in code, executed through the orchestrator's usual checks, verified on the page, and
 * makes 0 model calls. Ambiguous or out-of-range requests are the owner's to settle: nothing is guessed.
 *
 * Synthetic page and fakes only; not live certification.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { TaskRecord } from '../../src/agent/types';
import { DEFAULT_SETTINGS, mergeSettings, type ExecutionMode } from '../../src/shared/types/settings';
import { Model } from '../agent/interactionFixture';
import { routinePage, ROUTINE_URL, type RoutineOptions } from '../agent/routineFixture';

function setup(o: RoutineOptions = {}, mode: ExecutionMode = 'supervised', model = new Model()) {
  const page = routinePage(o);
  let preflights = 0;
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: page.execute,
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: mode }),
    getTab: async (id) => ({ id, windowId: 1, url: ROUTINE_URL, title: 'Synthetic routine form', active: true, status: 'complete', agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    preflight: async () => {
      preflights++;
    },
    nativeRoutes: true,
  });
  const run = async (instruction: string): Promise<TaskRecord> => {
    let t = await orch.start({ instruction, tabId: 1 });
    await orch.idle(t.id);
    t = await orch.get(t.id);
    if (t.status === 'awaiting_plan_approval') {
      await orch.approvePlan(t.id, true);
      await orch.idle(t.id);
      t = await orch.get(t.id);
    }
    return t;
  };
  return { orch, run, page, model, preflights: () => preflights };
}

const acted = (p: ReturnType<typeof routinePage>) => p.actions.map((a) => a.type);

describe('text replacement, clearing, appending (owner baseline: 47 s of AI processing)', () => {
  it('"Replace the text in the Name field with "Bob"": one typed replacement, read back, 0 model calls', async () => {
    const s = setup();
    const t = await s.run('Replace the text in the Name field with "Bob"');
    expect(t.status).toBe('completed');
    expect(s.model.calls).toBe(0);
    expect(s.page.state.name).toBe('Bob');
    expect(s.page.actions).toEqual([expect.objectContaining({ type: 'type', text: 'Bob', clear: true, pressEnter: false })]);
    expect(t.summary).toContain('Verified on the page: the "Name" field value is "Bob"');
  });

  for (const wording of ['Change the Name field to Bob', 'Set the Name field to "Bob"', 'Update the Name field to Bob', "Replace the Name field's value with Bob"]) {
    it(`equivalent wording "${wording}": the same replacement, 0 model calls`, async () => {
      const s = setup();
      const t = await s.run(wording);
      expect(t.status).toBe('completed');
      expect(s.model.calls).toBe(0);
      expect(s.page.state.name).toBe('Bob');
    });
  }

  it('"Replace "Call" with "Phone" in the Notes field": only that text changes', async () => {
    const s = setup();
    const t = await s.run('Replace "Call" with "Phone" in the Notes field');
    expect(t.status).toBe('completed');
    expect(s.model.calls).toBe(0);
    expect(s.page.state.notes).toBe('Phone back');
    expect(t.interaction?.edits).toEqual({ s1: 'Phone back' });
  });

  it('text to replace that is not in the field: the owner is asked, nothing typed, no model', async () => {
    const s = setup();
    const t = await s.run('Replace "Smith" with "Jones" in the Name field');
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ question: expect.stringContaining('does not contain "Smith"') });
    expect(acted(s.page)).toEqual([]);
    expect(s.model.calls).toBe(0);
  });

  it('text to replace that occurs twice: ambiguous, the owner is asked, nothing typed', async () => {
    const s = setup({ notes: 'call and call' });
    const t = await s.run('Replace "call" with "ring" in the Notes field');
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ question: expect.stringContaining('more than once') });
    expect(acted(s.page)).toEqual([]);
    expect(s.model.calls).toBe(0);
  });

  it('"Clear the Notes field and verify that the Notes field is empty"', async () => {
    const s = setup();
    const t = await s.run('Clear the Notes field and verify that the Notes field is empty');
    expect(t.status).toBe('completed');
    expect(s.model.calls).toBe(0);
    expect(s.page.state.notes).toBe('');
    expect(t.summary).toContain('Verified on the page: the "Notes" field is empty');
  });

  it('clearing an empty field is idempotent: nothing is typed', async () => {
    const s = setup({ notes: '' });
    const t = await s.run('Empty the Notes field');
    expect(t.status).toBe('completed');
    expect(acted(s.page)).toEqual([]);
    expect(t.summary).toContain('was already empty');
  });

  it('"Append " (urgent)" to the Notes field": types only the added text at the end, verifies the whole value', async () => {
    const s = setup();
    const t = await s.run('Append " (urgent)" to the Notes field and verify that the Notes field contains "(urgent)"');
    expect(t.status).toBe('completed');
    expect(s.model.calls).toBe(0);
    expect(s.page.state.notes).toBe('Call back (urgent)');
    expect(s.page.actions).toEqual([expect.objectContaining({ type: 'type', text: ' (urgent)', clear: false })]);
  });

  it('a page that ignores the edit: not completed on the model\'s word; the read-back shows the real value', async () => {
    const model = new Model(undefined, () => ['step_done', { evidence: 'Done.' }]);
    const s = setup({ ignoresTyping: true }, 'supervised', model);
    const t = await s.run('Clear the Notes field');
    expect(s.page.state.notes).toBe('Call back');
    expect(t.status).not.toBe('completed');
    expect(t.log.some((l) => /After the edit, the "Notes" field reads "Call back", not ""/.test(l.text))).toBe(true);
  });
});

describe('first, last, numbered elements and bounded repetition (owner baseline: removal 40.8 s, 7 model calls)', () => {
  it('"Click the 2nd Delete button": exactly that row is removed, 0 model calls', async () => {
    const s = setup();
    const t = await s.run('Click the 2nd Delete button');
    expect(t.status).toBe('completed');
    expect(s.model.calls).toBe(0);
    expect(s.page.state.rows).toEqual([1, 3]);
    expect(s.page.actions).toEqual([expect.objectContaining({ type: 'click', target: expect.objectContaining({ ref: 'row2' }) })]);
  });

  for (const [wording, rows] of [
    ['Click the last Delete button', [1, 2]],
    ['Click the first Delete button', [2, 3]],
    ['Click Delete button number 3', [1, 2]],
    ['Click the Delete button #1', [2, 3]],
  ] as const) {
    it(`"${wording}"`, async () => {
      const s = setup();
      const t = await s.run(wording);
      expect(t.status).toBe('completed');
      expect(s.model.calls).toBe(0);
      expect(s.page.state.rows).toEqual(rows);
    });
  }

  it('"Click the first Delete button twice and verify there is exactly 1 Delete button": resolved again before each click', async () => {
    const s = setup();
    const t = await s.run('Click the first Delete button twice and verify there is exactly 1 Delete button');
    expect(t.status).toBe('completed');
    expect(s.model.calls).toBe(0);
    expect(s.page.state.rows).toEqual([3]);
    expect(s.page.actions.map((a) => ('target' in a && a.target && 'ref' in a.target ? a.target.ref : ''))).toEqual(['row1', 'row2']);
    expect(t.summary).toContain('Verified on the page: 1 visible "Delete" button(s) (expected exactly 1)');
  });

  it('"Click the Add item button 3 times and verify there are exactly 6 Delete buttons": exact-count verification', async () => {
    const s = setup();
    const t = await s.run('Click the Add item button 3 times and verify there are exactly 6 Delete buttons');
    expect(t.status).toBe('completed');
    expect(s.model.calls).toBe(0);
    expect(s.page.state.rows).toHaveLength(6);
    expect(acted(s.page)).toEqual(['click', 'click', 'click']);
  });

  it('a position past the matches: the owner is asked, nothing is clicked, the model never picks another control', async () => {
    const s = setup();
    const t = await s.run('Click the 5th Delete button');
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ question: expect.stringContaining('only 3 visible, enabled matches') });
    expect(acted(s.page)).toEqual([]);
    expect(s.model.calls).toBe(0);
  });

  it('repetition is bounded: "Click the Delete button 500 times" is not compiled (the model path decides, unchanged)', async () => {
    const s = setup();
    const t = await s.run('Click the Delete button 500 times');
    expect(t.complexity?.taskClass).not.toBe('deterministic_interaction');
    expect(s.model.calls).toBeGreaterThan(0);
  });

  it('"Check checkbox 1": the first checkbox by position; idempotent on a second run', async () => {
    const s = setup();
    expect((await s.run('Check checkbox 1')).status).toBe('completed');
    expect(s.page.state.terms).toBe(true);
    const t = await s.run('Check checkbox 1');
    expect(t.status).toBe('completed');
    expect(acted(s.page)).toEqual(['check']);
    expect(s.model.calls).toBe(0);
  });
});

describe('dropdown selection (owner baseline: invalid model output and repeated retries)', () => {
  for (const wording of ['Set the Country dropdown to Japan', 'Change the Country dropdown to "Japan"', 'Select Japan from the Country dropdown', 'Choose Japan in the Country list']) {
    it(`"${wording}": selected and verified, 0 model calls`, async () => {
      const s = setup();
      const t = await s.run(wording);
      expect(t.status).toBe('completed');
      expect(s.model.calls).toBe(0);
      expect(s.page.state.country).toBe('jp');
    });
  }
});

describe('combined routine actions in one plan (owner baseline: complex planning and timeouts)', () => {
  it('commas and "and": three primitives, one plan, 0 model calls, every step verified, routing says so', async () => {
    const s = setup();
    const t = await s.run('Type Bob into the Name field, check the Terms checkbox and select "Canada" from the Country dropdown');
    expect(t.status).toBe('completed');
    expect(s.model.calls).toBe(0);
    expect(t.plan?.steps.map((x) => (x.kind === 'subgoal' ? x.primitive?.kind : undefined))).toEqual(['type', 'check', 'select']);
    expect(s.page.state).toMatchObject({ name: 'Bob', terms: true, country: 'ca', submitted: 0 });
    // Routing and reporting agree: compiled, no model; never "multi-step workflow" alongside 0 model calls.
    expect(t.complexity).toMatchObject({ complexity: 'deterministic', taskClass: 'deterministic_interaction', native: { outcome: 'executed' } });
    expect(t.metrics?.routing?.rationale).toBe('compiled routine: deterministic primitives, no model (Milestone 02)');
    expect(t.summarySource).toBe('deterministic');
    expect(t.summary).toContain('Completed 3 plan steps: 3 verified, 0 failed.');
  });

  it('"Fill the Name field with Bob, then click Save": a control named without its kind', async () => {
    const s = setup();
    const t = await s.run('Fill the Name field with Bob, then click Save');
    expect(t.status).toBe('completed');
    expect(s.model.calls).toBe(0);
    expect(s.page.state).toMatchObject({ name: 'Bob', saves: 1 });
  });

  it('a five-step routine across sentences: under the budget, 0 model calls, no submit', async () => {
    const s = setup();
    const t0 = performance.now();
    const t = await s.run('Clear the Notes field. Type "bob@example.test" into the Email field, check the Terms checkbox and set the Country dropdown to Japan. Click the last Delete button.');
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(t.status).toBe('completed');
    expect(s.model.calls).toBe(0);
    expect(s.page.state).toMatchObject({ notes: '', email: 'bob@example.test', terms: true, country: 'jp', rows: [1, 2], submitted: 0 });
  });

  it('a protection stated as a clause is kept: the protected checkbox is compared before completion', async () => {
    const s = setup();
    const t = await s.run('Type Bob into the Name field and leave the Newsletter checkbox unchanged');
    expect(t.status).toBe('completed');
    expect(s.model.calls).toBe(0);
    expect(t.interaction?.protected).toEqual([expect.objectContaining({ label: 'the "Newsletter" checkbox' })]);
  });

  it('a prohibition clause stays a constraint: "Type Bob into the Name field and do not submit"', async () => {
    const s = setup();
    const t = await s.run('Type Bob into the Name field and do not submit');
    expect(t.status).toBe('completed');
    expect(t.spec?.constraints).toContain('Nothing is submitted.');
    expect(s.page.state.submitted).toBe(0);
  });

  it('a clause the compiler does not understand sends the whole instruction to the model path, unchanged', async () => {
    const s = setup();
    const t = await s.run('Type Bob into the Name field and make the form look nicer');
    expect(t.complexity?.taskClass).not.toBe('deterministic_interaction');
    expect(s.model.calls).toBeGreaterThan(0);
  });

  it('a routine compiled whole skips the local-server preflight; a model task keeps it', async () => {
    const s = setup();
    await s.run('Type Bob into the Name field, check the Terms checkbox');
    expect(s.preflights()).toBe(0);
    await s.run('Make the form look nicer');
    expect(s.preflights()).toBe(1);
  });
});

describe('read-only checks and dropdown inspection: answered in code, nothing changed', () => {
  for (const [wording, outcome, text] of [
    ['Verify that the Name field is "Alice"', 'passed', 'Assertion passed'],
    ['Verify that the Name field is "Bob"', 'failed', 'Assertion failed'],
    ['Verify that the Name field contains exactly "Alice"', 'passed', 'Assertion passed'],
    ['Is the Email field empty?', 'answered', 'Yes'],
    ['Verify that the Notes field is empty', 'failed', 'Assertion failed'],
    ['What is in the Notes field?', 'answered', 'Call back'],
    ['What are the dropdown options?', 'answered', '"Japan"'],
    ['List the Country dropdown options', 'answered', '"Canada"'],
    ['Which options can I choose in the Country dropdown?', 'answered', '"France"'],
    ['Is checkbox 2 checked?', 'answered', 'Yes'],
    ['Is the Delete button #3 enabled?', 'answered', 'Yes'],
  ] as const) {
    it(`"${wording}" → ${outcome}`, async () => {
      const s = setup();
      const t = await s.run(wording);
      expect(t.status).toBe('completed');
      expect(s.model.calls).toBe(0);
      expect(acted(s.page)).toEqual([]);
      expect(t.domQuery?.outcome).toBe(outcome);
      expect(t.summary).toContain(text);
    });
  }
});
