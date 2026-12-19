import { describe, expect, it } from 'vitest';
import { checkAllowedDomains } from '../../src/agent/orchestrator/taskGuards';
import { checkInputs, clipOutput, itemsOf, renderAction, renderText, RUN_LIMITS, withinDomains } from '../../src/workflows/inputs';
import { usesModel } from '../../src/workflows/WorkflowRunner';
import type { WorkflowDefinition } from '../../src/workflows/types';

const def: WorkflowDefinition = {
  id: 'w',
  name: 'w',
  description: '',
  version: 1,
  parameters: [
    { name: 'site', type: 'url', required: true },
    { name: 'count', type: 'number', required: false, default: 2 },
    { name: 'dry', type: 'boolean', required: false },
    { name: 'names', type: 'string', required: false },
  ],
  steps: [{ id: 'p', type: 'pauseForUser', message: 'x' }],
  completionCriteria: [],
};

describe('run inputs', () => {
  it('coerces, applies defaults and reports every problem', () => {
    expect(checkInputs(def, { site: 'shop.test/a', dry: 'true', count: '5' })).toEqual({ ok: true, values: { site: 'https://shop.test/a', count: 5, dry: true } });
    expect(checkInputs(def, { site: 'shop.test' })).toEqual({ ok: true, values: { site: 'https://shop.test/', count: 2 } });
    const bad = checkInputs(def, { site: 'javascript:alert(1)', count: 'many', dry: 'yes', other: 1 });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.problems.map((p) => p.name)).toEqual(['other', 'site', 'count', 'dry']);
    expect(checkInputs(def, {})).toMatchObject({ ok: false, problems: [{ name: 'site', message: 'Required.' }] });
    expect(checkInputs(def, { site: 'https://a.test', names: 'x'.repeat(RUN_LIMITS.maxValueLength + 1) }).ok).toBe(false);
  });

  it('loop items: lists as given, text split into non-empty lines, capped', () => {
    expect(itemsOf('Ada\n\n  Grace \r\nLin')).toEqual(['Ada', 'Grace', 'Lin']);
    expect(itemsOf(['a', ' b '])).toEqual(['a', 'b']);
    expect(itemsOf(undefined)).toEqual([]);
    expect(() => itemsOf(Array.from({ length: RUN_LIMITS.maxItems + 1 }, (_, i) => `i${i}`))).toThrow(/at most 500 items/);
  });
});

describe('templates', () => {
  it('fills values once: a value that looks like a template stays text', () => {
    expect(renderText('Hi {{ name }}, {{name}}!', { name: '{{site}}' })).toBe('Hi {{site}}, {{site}}!');
    expect(renderText('{{o.a.b}} {{o.x}}', { o: { a: { b: 3 } } })).toBe('3 ');
    expect(() => renderText('{{missing}}', {})).toThrow(/has no value/);
  });

  it('renders every string field of an action, never its type, and checks addresses', () => {
    expect(renderAction({ type: 'type', target: { label: '{{f}}' }, text: '{{v}}' }, { f: 'Email', v: 'a@b.test' })).toEqual({ type: 'type', target: { label: 'Email' }, text: 'a@b.test' });
    expect(renderAction({ type: 'navigate', url: '{{site}}/x' }, { site: 'shop.test' })).toEqual({ type: 'navigate', url: 'https://shop.test/x' });
    expect(() => renderAction({ type: 'navigate', url: '{{site}}' }, { site: 'chrome://settings' })).toThrow(/not an address/);
  });

  it('allowed sites and output clipping', () => {
    expect(withinDomains('https://a.shop.test/x', ['*.shop.test'])).toBe(true);
    expect(withinDomains('https://evil.test/', ['shop.test'])).toBe(false);
    expect(withinDomains(undefined, ['shop.test'])).toBe(false);
    expect(withinDomains(undefined, undefined)).toBe(true);
    expect((clipOutput('x'.repeat(RUN_LIMITS.maxOutputLength + 10)) as string).length).toBe(RUN_LIMITS.maxOutputLength + 1);
    expect(clipOutput({ a: 1 })).toEqual({ a: 1 });
    expect(usesModel(def.steps)).toBe(false);
    expect(usesModel([{ id: 'l', type: 'forEach', items: 'names', as: 'n', body: [{ id: 'a', type: 'agent', instruction: 'x' }] }])).toBe(true);
  });
});

describe("agent tasks keep to a workflow's allowed sites", () => {
  const task = { allowedDomains: ['shop.test'], currentUrl: 'https://shop.test/cart' };
  it('refuses opening or acting outside them, before anything runs', () => {
    expect(checkAllowedDomains(task, { type: 'navigate', url: 'https://shop.test/a' })).toBeUndefined();
    expect(checkAllowedDomains(task, { type: 'click', target: { ref: 'e1' } })).toBeUndefined();
    expect(checkAllowedDomains(task, { type: 'openTab', url: 'https://evil.test/' })).toMatchObject({ code: 'POLICY_BLOCKED', message: expect.stringContaining('"https://evil.test/" is outside') });
    expect(checkAllowedDomains({ ...task, currentUrl: 'https://login.other.test/' }, { type: 'type', target: { ref: 'e1' }, text: 'x' })).toMatchObject({ code: 'POLICY_BLOCKED' });
    expect(checkAllowedDomains({ ...task, currentUrl: 'https://login.other.test/' }, { type: 'closeTab' })).toBeUndefined();
    expect(checkAllowedDomains({ currentUrl: 'https://anything.test/' }, { type: 'click', target: { ref: 'e1' } })).toBeUndefined();
  });
});
