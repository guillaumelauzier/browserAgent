import { describe, expect, it } from 'vitest';
import { ACTION_TOOLS, ToolArgumentError, isIdempotent, parseDecision, toolsFor } from '../../src/agent/tools/browserTools';
import { validatePlan } from '../../src/agent/planner/TaskPlanner';
import { parseTaskSpec } from '../../src/agent/interpreter/TaskInterpreter';
import { call } from '../agent/helpers';

const act = toolsFor('act');
const cond = toolsFor('condition');

describe('parseDecision', () => {
  it('maps tool calls to browser actions', () => {
    expect(parseDecision(call('click', { ref: 'e12', reason: 'open it' }), act)).toEqual({ kind: 'action', action: { type: 'click', target: { ref: 'e12' } }, reason: 'open it' });
    expect(parseDecision(call('type_text', { ref: 'e2', text: 'hi', press_enter: true }), act)).toEqual({
      kind: 'action',
      action: { type: 'type', target: { ref: 'e2' }, text: 'hi', pressEnter: true },
    });
    expect(parseDecision(call('scroll', {}), act)).toEqual({ kind: 'action', action: { type: 'scroll', direction: 'down' } });
    expect(parseDecision(call('extract_text', {}), act)).toMatchObject({ action: { type: 'extractText', maxLength: 6000 } });
    expect(parseDecision(call('wait_for_text', { text: 'Done' }), act)).toMatchObject({ action: { type: 'waitFor', condition: { kind: 'text', text: 'Done' }, timeoutMs: 10000 } });
  });

  it('maps control tools', () => {
    expect(parseDecision(call('remember', { key: 'price', value: 12 }), act)).toEqual({ kind: 'remember', key: 'price', value: 12 });
    expect(parseDecision(call('step_done', { evidence: 'Counter shows 3' }), act)).toEqual({ kind: 'step_done', evidence: 'Counter shows 3' });
    expect(parseDecision(call('evaluate_condition', { result: false, evidence: 'no banner' }), cond)).toEqual({ kind: 'condition_result', result: false, evidence: 'no banner' });
    expect(parseDecision(call('step_done', { evidence: 'Pause icon', from_screenshot: true }), act)).toEqual({ kind: 'step_done', evidence: 'Pause icon', visual: true });
    expect(parseDecision(call('step_done', { evidence: 'x', from_screenshot: false }), act)).toEqual({ kind: 'step_done', evidence: 'x' });
    expect(parseDecision(call('evaluate_condition', { result: true, evidence: 'banner', from_screenshot: true }), cond)).toEqual({ kind: 'condition_result', result: true, evidence: 'banner', visual: true });
  });

  it('rejects bad refs, bad JSON, unknown and unavailable tools', () => {
    expect(() => parseDecision(call('click', { ref: '#submit' }), act)).toThrow(ToolArgumentError);
    expect(() => parseDecision(call('click', {}), act)).toThrow(/ref/);
    expect(() => parseDecision({ id: 'x', name: 'click', arguments: '{nope' }, act)).toThrow(/valid JSON/);
    expect(() => parseDecision(call('delete_everything'), act)).toThrow(/not available/);
    expect(() => parseDecision(call('remember', { key: 'bad key', value: 1 }), act)).toThrow(/key/);
    expect(() => parseDecision(call('scroll', { direction: 'sideways' }), act)).toThrow(/direction/);
    expect(() => parseDecision(call('wait_for_text', { text: 'x', timeout_ms: 999999 }), act)).toThrow(/timeout_ms/);
  });

  it('condition steps only get read-only tools', () => {
    const names = cond.map((t) => t.name);
    expect(names).toContain('evaluate_condition');
    expect(names).not.toContain('click');
    expect(names).not.toContain('type_text');
    expect(() => parseDecision(call('click', { ref: 'e1' }), cond)).toThrow(/not available/);
    expect(act.map((t) => t.name)).not.toContain('evaluate_condition');
    expect(ACTION_TOOLS.length).toBeGreaterThan(10);
  });
});

describe('isIdempotent', () => {
  it('classifies actions', () => {
    expect(isIdempotent({ type: 'navigate', url: 'https://a.test' })).toBe(true);
    expect(isIdempotent({ type: 'extractText' })).toBe(true);
    expect(isIdempotent({ type: 'click', target: { ref: 'e1' } })).toBe(false);
    expect(isIdempotent({ type: 'type', target: { ref: 'e1' }, text: 'x' })).toBe(true);
    expect(isIdempotent({ type: 'type', target: { ref: 'e1' }, text: 'x', clear: false })).toBe(false);
    expect(isIdempotent({ type: 'type', target: { ref: 'e1' }, text: 'x', pressEnter: true })).toBe(false);
    expect(isIdempotent({ type: 'pressKey', key: 'Enter' })).toBe(false);
    expect(isIdempotent({ type: 'openTab', url: 'https://a.test' })).toBe(false);
  });
});

describe('validatePlan', () => {
  it('accepts nested plans and fixes duplicate ids', () => {
    const steps = validatePlan([
      { id: 'a', kind: 'subgoal', description: 'Open the site' },
      { id: 'a', kind: 'condition', description: 'If logged out', when: 'a login form is shown', then: [{ kind: 'ask_user', description: 'Ask the user to log in' }] },
      { id: 'l', kind: 'loop', description: 'Each item', over: 'items', as: 'item', body: [{ kind: 'subgoal', description: 'Open item' }] },
    ]);
    expect(steps.map((s) => s.id)).toEqual(['a', 'a_2', 'l']);
    expect(steps[1]).toMatchObject({ kind: 'condition', then: [{ kind: 'ask_user', question: 'Ask the user to log in' }] });
  });

  it('rejects malformed plans', () => {
    expect(() => validatePlan([])).toThrow(/non-empty/);
    expect(() => validatePlan([{ kind: 'subgoal' }])).toThrow(/description/);
    expect(() => validatePlan([{ kind: 'hack', description: 'x' }])).toThrow(/kind/);
    expect(() => validatePlan([{ kind: 'loop', description: 'x', over: 'not a var', as: 'i', body: [{ kind: 'subgoal', description: 'y' }] }])).toThrow(/over/);
    expect(() => validatePlan([{ kind: 'condition', description: 'x', then: [{ kind: 'subgoal', description: 'y' }] }])).toThrow(/when/);
    const many = Array.from({ length: 41 }, (_, i) => ({ kind: 'subgoal', description: `step ${i}` }));
    expect(() => validatePlan(many)).toThrow(/too many/);
    const deep = (d: number): unknown => (d === 0 ? [{ kind: 'subgoal', description: 'leaf' }] : [{ kind: 'condition', description: 'c', when: 'w', then: deep(d - 1) }]);
    expect(() => validatePlan(deep(4))).toThrow(/nested/);
  });
});

describe('parseTaskSpec', () => {
  it('requires a goal and normalises lists', () => {
    const spec = parseTaskSpec(call('submit_task', { goal: 'Increase the counter', constraints: ['no purchases'], success_criteria: ['shows 3'], inputs: { n: 3 } }));
    expect(spec.goal).toBe('Increase the counter');
    expect(spec.constraints).toEqual(['no purchases']);
    expect(() => parseTaskSpec(call('submit_task', {}))).toThrow();
  });
});
