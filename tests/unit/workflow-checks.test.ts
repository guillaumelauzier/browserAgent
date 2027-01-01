/** PERF-12: typed step checks — evaluation on a snapshot, and validation in workflow format 2. */
import { describe, expect, it } from 'vitest';
import type { PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { describeCheck, evaluateChecks, matchesTarget } from '../../src/workflows/checks';
import { renderChecks } from '../../src/workflows/inputs';
import { validateWorkflowDefinition } from '../../src/workflows/schema';
import type { StepCheck, WorkflowDefinition } from '../../src/workflows/types';
import { el } from '../agent/helpers';

const snap = (elements: ResolvedElement[], o: Partial<PageSnapshot> = {}): PageSnapshot => ({
  url: 'https://forms.example.test/a',
  title: 'Synthetic Orders',
  documentId: 'd',
  viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 },
  elements,
  truncated: 0,
  frames: [],
  headings: [],
  ...o,
});
const del = (ref: string) => el({ ref, role: 'button', name: 'Delete', tag: 'button' });
const field = el({ ref: 'f', role: 'textbox', name: 'Quantity', tag: 'input', value: '12', editable: true });
const box = el({ ref: 'c', role: 'checkbox', name: 'Accept  Terms', tag: 'input', checked: true });
const secret = el({ ref: 'p', role: 'textbox', name: 'Password', tag: 'input', value: 'hunter2', sensitiveField: 'password', editable: true });
const D = { role: 'button', name: 'Delete' };

describe('evaluateChecks', () => {
  it('matches by role and name after whitespace and case folding; invisible elements and CSS selectors never match', () => {
    expect(matchesTarget(box, { role: 'checkbox', name: 'accept terms' })).toBe(true);
    expect(matchesTarget(box, { role: 'button', name: 'Accept terms' })).toBe(false);
    expect(matchesTarget({ ...box, visible: false }, { name: 'Accept terms' })).toBe(false);
    expect(matchesTarget(box, { selector: '#c' })).toBe(false);
    expect(matchesTarget(box, {})).toBe(false);
  });

  it('url and title checks read the tab record and the snapshot', () => {
    const page = { url: 'https://www.forms.example.test/a/b?x=1', snapshot: snap([]) };
    expect(evaluateChecks([{ kind: 'url', equals: 'https://forms.example.test/a' }, { kind: 'url', host: 'www.forms.example.test' }, { kind: 'title', contains: 'orders' }], page)).toEqual({ ok: true });
    expect(evaluateChecks([{ kind: 'url', equals: 'https://forms.example.test/c' }], page)).toEqual({ ok: false, failed: 'expected the tab is at https://forms.example.test/c, but the tab is at https://www.forms.example.test/a/b?x=1' });
  });

  it('count, added and absent are exact; a truncated snapshot cannot prove a count', () => {
    const page = { snapshot: snap([del('a'), del('b')]) };
    expect(evaluateChecks([{ kind: 'element', target: D, count: 2 }], page)).toEqual({ ok: true });
    expect(evaluateChecks([{ kind: 'element', target: D, added: 1 }], page, new Map([[JSON.stringify(D), 1]]))).toEqual({ ok: true });
    expect(evaluateChecks([{ kind: 'element', target: D, added: 1 }], page, new Map([[JSON.stringify(D), 2]]))).toMatchObject({ ok: false, failed: expect.stringContaining('0 appeared (before 2, after 2)') });
    expect(evaluateChecks([{ kind: 'element', target: D, added: 1 }], page)).toMatchObject({ ok: false, failed: expect.stringContaining('no count from before') });
    expect(evaluateChecks([{ kind: 'element', target: D, absent: true }], page)).toMatchObject({ ok: false });
    expect(evaluateChecks([{ kind: 'element', target: D, count: 2 }], { snapshot: snap([del('a'), del('b')], { truncated: 4 }) })).toMatchObject({ ok: false, failed: expect.stringContaining('could not be counted') });
  });

  it('a state check needs exactly one match (strict), then compares value, checked and expanded', () => {
    expect(evaluateChecks([{ kind: 'element', target: { role: 'textbox', name: 'Quantity' }, value: ' 12 ' }], { snapshot: snap([field]) })).toEqual({ ok: true });
    expect(evaluateChecks([{ kind: 'element', target: { role: 'checkbox', name: 'Accept terms' }, checked: false }], { snapshot: snap([box]) })).toMatchObject({ ok: false, failed: expect.stringContaining('it is checked') });
    expect(evaluateChecks([{ kind: 'element', target: D }], { snapshot: snap([del('a'), del('b')]) })).toMatchObject({ ok: false, failed: expect.stringContaining('2 match (ambiguous)') });
    expect(evaluateChecks([{ kind: 'element', target: D }], {})).toMatchObject({ ok: false, failed: expect.stringContaining('could not be read') });
  });

  it('distinguishes an unavailable slot from an enabled slot or missing state evidence', () => {
    const target = { role: 'radio', name: '09:45' };
    const slot = el({ ref: 'slot', ...target, tag: 'input' });
    const check: StepCheck = { kind: 'element', target, disabled: true };
    expect(evaluateChecks([check], { snapshot: snap([{ ...slot, disabled: true }]) })).toEqual({ ok: true });
    expect(evaluateChecks([check], { snapshot: snap([{ ...slot, disabled: false }]) })).toMatchObject({ ok: false, failed: expect.stringContaining('it is enabled') });
    const unknown = { ...slot };
    delete unknown.disabled;
    expect(evaluateChecks([check], { snapshot: snap([unknown]) })).toMatchObject({ ok: false, failed: expect.stringContaining('not known') });
    expect(evaluateChecks([check], { snapshot: snap([{ ...slot, disabled: true }, { ...slot, disabled: false }]) })).toMatchObject({ ok: false, failed: expect.stringContaining('ambiguous') });
  });

  it('cannot establish a unique disabled slot from a partial snapshot', () => {
    const target = { role: 'radio', name: '09:45' };
    const slot = el({ ref: 'slot', ...target, disabled: true });
    const snapshot = snap([slot], { truncated: 2 });
    expect(evaluateChecks([{ kind: 'element', target, disabled: true }], { snapshot }))
      .toMatchObject({ ok: false, unknown: true });
    expect(evaluateChecks([{ kind: 'element', target, absent: true }], { snapshot }))
      .toEqual({ ok: false, failed: 'expected no visible radio "09:45", but 1 are visible' });
  });

  it('distinguishes a blank form value from an unavailable value', () => {
    const checks: StepCheck[] = [{ kind: 'element', target: { name: 'Quantity' }, value: '' }];
    expect(evaluateChecks(checks, { snapshot: snap([{ ...field, value: '' }]) })).toEqual({ ok: true });
    expect(evaluateChecks(checks, { snapshot: snap([{ ...field, value: undefined }]) }))
      .toMatchObject({ ok: false, unknown: true });
  });

  it("never writes a sensitive field's value into the failure", () => {
    const r = evaluateChecks([{ kind: 'element', target: { name: 'Password' }, value: 'x' }], { snapshot: snap([secret]) });
    expect(r).toEqual({ ok: false, failed: 'expected "Password" is value "x", but its value is different' });
  });

  it('templates in checks are rendered from the run inputs; describeCheck reads for the owner', () => {
    const c: StepCheck[] = [{ kind: 'element', target: { role: 'textbox', name: 'Quantity' }, value: '{{qty}}' }];
    expect(renderChecks(c, { qty: 12 })).toEqual([{ kind: 'element', target: { role: 'textbox', name: 'Quantity' }, value: '12' }]);
    expect(describeCheck({ kind: 'element', target: D, added: 1 })).toBe('1 new visible button "Delete"');
  });
});

describe('workflow format 2: typed checks are validated', () => {
  const def = (step: Record<string, unknown>): WorkflowDefinition =>
    ({ id: 'wf', name: 'n', description: '', version: 1, parameters: [{ name: 'qty', type: 'string', required: true }], steps: [{ id: 's1', type: 'action', action: { type: 'click', target: { name: 'Add' } }, idempotent: false, ...step }], completionCriteria: [] }) as WorkflowDefinition;
  const errors = (step: Record<string, unknown>) => {
    const r = validateWorkflowDefinition(def(step));
    return r.ok ? [] : r.errors.map((e) => `${e.path}: ${e.message}`);
  };
  it('validates a disabled state without allowing it on count checks', () => {
    expect(errors({ expect: [{ kind: 'element', target: D, disabled: true }] })).toEqual([]);
    expect(errors({ expect: [{ kind: 'element', target: D, disabled: 'yes' }] })).not.toEqual([]);
    expect(errors({ expect: [{ kind: 'element', target: D, disabled: true, count: 1 }] })).toEqual([expect.stringContaining('do not combine')]);
  });
  it('accepts well-formed checks with templates', () => {
    expect(errors({ require: [{ kind: 'url', host: 'forms.example.test' }], expect: [{ kind: 'element', target: { role: 'textbox', name: 'Quantity' }, value: '{{qty}}' }, { kind: 'element', target: D, added: 1 }] })).toEqual([]);
  });
  it('refuses refs, unknown kinds and fields, unknown variables, mixed counts and states, and "added" before the action', () => {
    expect(errors({ expect: [{ kind: 'element', target: { ref: 'e1' } }] })).toEqual(expect.arrayContaining([expect.stringContaining('steps[0].expect[0].target.ref')]));
    expect(errors({ expect: [{ kind: 'pixel' }] })).toEqual(['steps[0].expect[0].kind: Must be one of url, title, element.']);
    expect(errors({ expect: [{ kind: 'title', contains: 'x', extra: 1 }] })).toEqual(['steps[0].expect[0].extra: Unknown field.']);
    expect(errors({ expect: [{ kind: 'title', contains: '{{nope}}' }] })).toEqual(['steps[0].expect[0].contains: Unknown template variable "nope".']);
    expect(errors({ expect: [{ kind: 'element', target: D, count: 1, checked: true }] })).toEqual([expect.stringContaining('do not combine')]);
    expect(errors({ require: [{ kind: 'element', target: D, added: 1 }] })).toEqual([expect.stringContaining('only be checked after it')]);
    expect(errors({ expect: [] })).toEqual([expect.stringContaining('non-empty list')]);
    expect(errors({ expect: [{ kind: 'url' }] })).toEqual([expect.stringContaining('equals) or the host')]);
  });
});
