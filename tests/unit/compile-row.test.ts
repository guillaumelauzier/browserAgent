import { describe, expect, it } from 'vitest';
import type { AgentLogEntry, RecordedAction, TaskRecord } from '../../src/agent/types';
import { compileRow } from '../../src/workflows/compileRow';
import { withRowEvidence } from '../../src/agent/orchestrator/actionRecord';

const FORM = 'https://forms.example.test/contact';
const field = (name: string) => ({ role: 'textbox', name });
const type = (name: string, typed?: string): RecordedAction => ({ action: { type: 'type', target: field(name), text: '' }, host: 'forms.example.test', page: FORM, ...(typed && { typed }) });
const submit = (landed?: string): RecordedAction => ({ action: { type: 'click', target: { role: 'button', name: 'Submit' } }, host: 'forms.example.test', page: FORM, ...(landed && { landed }) });
const task = (...recorded: RecordedAction[]): TaskRecord =>
  ({
    id: 't1', instruction: 'row', status: 'completed', completed: ['s1'], variables: {}, plan: { steps: [{ id: 's1', kind: 'subgoal', description: 'Fill in the form' }], revision: 1 },
    log: recorded.map((r): AgentLogEntry => ({ at: 0, kind: 'result', text: '', stepKey: 's1', actionType: r.action.type, outcome: { success: true, verification: 'verified' }, recorded: r })),
  }) as unknown as TaskRecord;
const run = (t: TaskRecord, inputs: Record<string, string> = { name: 'Ada' }, instruction = 'Type {{name}} into Name, then click Submit') =>
  compileRow(t, { instruction, used: [...instruction.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!), inputs }, 0);
const refused = (r: ReturnType<typeof run>) => (r.ok ? 'compiled' : r.refused);
const THANKS = 'https://forms.example.test/thanks?ref=1';

describe('compileRow', () => {
  it('binds the typed column, checks where the click led, and returns to the first page', () => {
    const r = run(task(type('Name', 'name'), submit(THANKS)));
    if (!r.ok) throw new Error(r.refused);
    expect(r.compiled.variables).toEqual(['name']);
    expect(r.compiled.definition.steps.map((s) => (s.type === 'action' ? s.action.type : ''))).toEqual(['navigate', 'type', 'click']);
    expect(r.compiled.definition.steps[2]).toMatchObject({ idempotent: false, expect: [{ kind: 'url', equals: 'https://forms.example.test/thanks' }] });
  });

  it('refuses what could differ from row to row or could not be checked', () => {
    expect(refused(run(task(type('Name'), submit(THANKS))))).toMatch(/not exactly one column/);
    expect(refused(run(task(type('Name', 'name'), submit())))).toMatch(/cannot be checked/);
    expect(refused(run(task(type('Name', 'name'), submit('https://forms.example.test/orders/1234'))))).toMatch(/cannot be checked/);
    // The page it led to is where it already was: that shows nothing.
    expect(refused(run(task(type('Name', 'name'), submit(`${FORM}?error=1`))))).toMatch(/cannot be checked/);
    expect(refused(run(task(type('Name', 'name'), submit(THANKS)), { name: 'Ada', size: 'L' }, 'Type {{name}}, pick the plan for {{size}}, click Submit'))).toMatch(/\{\{size\}\} was not typed/);
    const open: RecordedAction = { action: { type: 'click', target: { role: 'link', name: 'Profile of Ada' } }, page: FORM, host: 'forms.example.test' };
    expect(refused(run(task(open, type('Name', 'name'), submit(THANKS))))).toMatch(/contains this row/);
    const away: RecordedAction = { action: { type: 'navigate', url: 'https://other.example.net/x' }, page: FORM, host: 'forms.example.test' };
    expect(refused(run(task(away, type('Name', 'name'), submit(THANKS))))).toMatch(/does not name/);
    expect(refused(run(task({ ...type('Name', 'name'), sensitive: true }, submit(THANKS))))).toMatch(/sensitive/);
  });

  it('never opens LinkedIn, as a step or as the page a row starts on', () => {
    const li = 'https://www.linkedin.com/in/synthetic-person';
    const nav: RecordedAction = { action: { type: 'navigate', url: li }, page: li, host: 'www.linkedin.com' };
    const onLi = (r: RecordedAction): RecordedAction => ({ ...r, page: li, host: 'www.linkedin.com' });
    expect(refused(run(task(nav, type('Name', 'name'), submit(THANKS))))).toMatch(/handled manually/);
    expect(refused(run(task(onLi(type('Name', 'name')), onLi(submit(THANKS)))))).toMatch(/handled manually/);
  });

  it('a short value inside another word is not the row’s value', () => {
    expect(run(task(type('Name', 'name'), submit(THANKS)), { name: 'mit' }).ok).toBe(true); // "Submit"
  });

  it('a selected value is bound to its column', () => {
    const select: RecordedAction = { action: { type: 'select', target: { role: 'combobox', name: 'Country' }, value: 'Canada' }, page: FORM, host: 'forms.example.test' };
    const r = run(task(select, submit(THANKS)), { country: 'Canada' }, 'Select {{country}}, click Submit');
    if (!r.ok) throw new Error(r.refused);
    expect(r.compiled.definition.steps[1]).toMatchObject({ action: { value: '{{country}}' } });
  });
});

describe('withRowEvidence', () => {
  const action = { type: 'type' as const, target: field('Name'), text: 'Ada' };
  const base = type('Name');
  it('keeps the column name only, and nothing when two columns hold the same text', () => {
    const one = withRowEvidence(base, { action, variables: { name: 'Ada', row_number: 2 } });
    expect(one.typed).toBe('name');
    expect(JSON.stringify(one)).not.toContain('Ada');
    expect(withRowEvidence(base, { action, variables: { name: 'Ada', nick: 'Ada' } }).typed).toBeUndefined();
    expect(withRowEvidence(base, { action: { ...action, text: 'Dear Ada' }, variables: { name: 'Ada' } }).typed).toBeUndefined();
  });
});
