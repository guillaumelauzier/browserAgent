import { describe, expect, it } from 'vitest';
import { canonicalJson, validateWorkflowDefinition, walkSteps, WORKFLOW_LIMITS } from '../../src/workflows/schema';
import type { WorkflowDefinition } from '../../src/workflows/types';
import { sampleWorkflow } from '../workflowFixtures';

const errorsOf = (raw: unknown) => {
  const r = validateWorkflowDefinition(raw);
  return r.ok ? [] : r.errors;
};
const paths = (raw: unknown) => errorsOf(raw).map((e) => e.path);

describe('validateWorkflowDefinition — positive', () => {
  it('accepts a complete definition and normalises it to plain JSON', () => {
    const r = validateWorkflowDefinition(sampleWorkflow({ allowedDomains: ['Example.TEST'] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Stored in the format this build writes (PERF-12: format 2); a format 1 definition is valid format 2.
    expect(r.definition.schemaVersion).toBe(2);
    expect(r.definition.allowedDomains).toEqual(['example.test']);
    expect([...walkSteps(r.definition.steps)].map((s) => s.path.join('/'))).toEqual(['open', 'each', 'each/search', 'each/check', 'each/check/read', 'each/check/ask']);
  });

  it('accepts every action type and literal URLs inside allowedDomains', () => {
    const actions = [
      { type: 'navigate', url: 'https://www.example.test/a' },
      { type: 'openTab', url: 'https://example.test/', active: false },
      { type: 'back' },
      { type: 'forward' },
      { type: 'reload', timeoutMs: 1000 },
      { type: 'closeTab' },
      { type: 'switchTab' },
      { type: 'listTabs' },
      { type: 'snapshot', viewportOnly: true, maxElements: 50 },
      { type: 'click', target: { text: 'Next', exact: true, nth: 1 } },
      { type: 'type', target: { label: 'Note' }, text: '', clear: false },
      { type: 'pressKey', key: 'Escape' },
      { type: 'scroll', direction: 'down', amount: 400 },
      { type: 'select', target: { name: 'Country' }, value: 'CA' },
      { type: 'check', target: { label: 'Agree' }, checked: true },
      { type: 'extractText', maxLength: 500 },
      { type: 'waitFor', condition: { kind: 'idle', quietMs: 200 } },
      { type: 'screenshot', format: 'jpeg', quality: 70 },
    ];
    const def = sampleWorkflow({ steps: actions.map((action, i) => ({ id: `s${i}`, type: 'action', action, idempotent: false })) as WorkflowDefinition['steps'] });
    expect(errorsOf(def)).toEqual([]);
  });

  it('canonical JSON ignores key order and undefined fields', () => {
    expect(canonicalJson({ b: 1, a: [{ y: 2, x: undefined, z: 'q' }] })).toBe(canonicalJson({ a: [{ z: 'q', y: 2 }], b: 1 }));
  });
});

describe('validateWorkflowDefinition — negative', () => {
  it('rejects non-objects and unsupported formats', () => {
    expect(paths(null)).toEqual(['']);
    expect(paths([])).toEqual(['']);
    expect(paths({ ...sampleWorkflow(), schemaVersion: 3 })).toEqual(['schemaVersion']);
    expect(paths({ ...sampleWorkflow(), schemaVersion: 1 })).toEqual([]);
    expect(paths({ ...sampleWorkflow(), schemaVersion: 2 })).toEqual([]);
  });

  it('rejects bad header fields and unknown keys', () => {
    expect(paths({ ...sampleWorkflow(), id: 'has space', name: ' ', version: 0, extra: true })).toEqual(expect.arrayContaining(['id', 'name', 'version', 'extra']));
    expect(paths({ ...sampleWorkflow(), version: 1.5 })).toContain('version');
    expect(paths({ ...sampleWorkflow(), parameters: undefined, completionCriteria: 'x' })).toEqual(expect.arrayContaining(['parameters', 'completionCriteria']));
  });

  it('rejects duplicate and mistyped parameters', () => {
    const p = paths(
      sampleWorkflow({
        parameters: [
          { name: 'orders', type: 'column', required: true },
          { name: 'orders', type: 'string', required: true },
          { name: 'n', type: 'number', required: false, default: 'three' },
          { name: 'u', type: 'url', required: false, default: 'javascript:alert(1)' },
          { name: '1bad', type: 'date' as never, required: 'yes' as never },
        ],
      }),
    );
    expect(p).toEqual(expect.arrayContaining(['parameters[1].name', 'parameters[2].default', 'parameters[3].default', 'parameters[4].name', 'parameters[4].type', 'parameters[4].required']));
  });

  it('rejects duplicate step ids across nesting levels and empty bodies', () => {
    const def = sampleWorkflow();
    (def.steps[1] as { body: WorkflowDefinition['steps'] }).body.push({ id: 'open', type: 'pauseForUser', message: 'x' });
    expect(paths(def)).toContain('steps[1].body[2].id');
    expect(paths(sampleWorkflow({ steps: [] }))).toEqual(['steps']);
    expect(paths(sampleWorkflow({ steps: [{ id: 'i', type: 'if', condition: 'c', then: [] }] }))).toEqual(['steps[0].then']);
  });

  it('refuses automatic retries of non-idempotent and agent steps, and non-retryable error codes', () => {
    const p = paths(
      sampleWorkflow({
        steps: [
          { id: 'a', type: 'action', action: { type: 'click', target: { text: 'Pay' } }, idempotent: false, retry: { maxAttempts: 2, backoffMs: 0, retryOn: ['TIMEOUT'] } },
          { id: 'b', type: 'agent', instruction: 'Do it', retry: { maxAttempts: 3, backoffMs: 0, retryOn: ['MODEL_ERROR'] } },
          { id: 'c', type: 'action', action: { type: 'reload' }, idempotent: true, retry: { maxAttempts: 2, backoffMs: 0, retryOn: ['APPROVAL_REJECTED', 'POLICY_BLOCKED'] } },
          { id: 'd', type: 'action', action: { type: 'reload' }, idempotent: true, retry: { maxAttempts: 99, backoffMs: -1, retryOn: [] } },
        ],
      }),
    );
    expect(p).toEqual(
      expect.arrayContaining(['steps[0].retry.maxAttempts', 'steps[1].retry.maxAttempts', 'steps[2].retry.retryOn[0]', 'steps[2].retry.retryOn[1]', 'steps[3].retry.maxAttempts', 'steps[3].retry.backoffMs', 'steps[3].retry.retryOn']),
    );
    // A single attempt is fine for a non-idempotent step.
    expect(errorsOf(sampleWorkflow({ steps: [{ id: 'a', type: 'action', action: { type: 'reload' }, idempotent: false, retry: { maxAttempts: 1, backoffMs: 0, retryOn: ['TIMEOUT'] } }] }))).toEqual([]);
  });

  it('rejects unsafe or unstable actions', () => {
    const step = (action: unknown) => ({ id: 'x', type: 'action', action, idempotent: false });
    const bad: [unknown, string][] = [
      [{ type: 'eval', code: '1' }, 'steps[0].action.type'],
      [{ type: 'navigate', url: 'chrome://settings' }, 'steps[0].action.url'],
      [{ type: 'navigate', url: 'https://evil.invalid/' }, 'steps[0].action.url'],
      [{ type: 'navigate', url: 'https://evil.invalid/{{orders}}' }, 'steps[0].action.url'],
      [{ type: 'navigate', url: 'ftp://{{start}}' }, 'steps[0].action.url'],
      [{ type: 'click', target: { ref: 'e12' } }, 'steps[0].action.target.ref'],
      [{ type: 'click', target: {} }, 'steps[0].action.target'],
      [{ type: 'click', target: { text: 'Go' }, tabId: 3 }, 'steps[0].action.tabId'],
      [{ type: 'click', target: { text: 'Go' }, force: true }, 'steps[0].action.force'],
      [{ type: 'check', target: { text: 'Go' } }, 'steps[0].action.checked'],
      [{ type: 'waitFor', condition: { kind: 'forever' } }, 'steps[0].action.condition.kind'],
      [{ type: 'screenshot', format: 'gif' }, 'steps[0].action.format'],
      [{ type: 'reload', timeoutMs: 10_000_000 }, 'steps[0].action.timeoutMs'],
    ];
    for (const [action, path] of bad) expect(paths(sampleWorkflow({ steps: [step(action)] as never })), JSON.stringify(action)).toContain(path);
  });

  it('checks template variables against parameters and loop scope', () => {
    const p = paths(
      sampleWorkflow({
        steps: [
          { id: 'a', type: 'agent', instruction: 'Use {{missing}} and {{order}}' },
          { id: 'b', type: 'agent', instruction: 'Broken {{ order' },
          { id: 'c', type: 'forEach', items: 'nope', as: 'orders', body: [{ id: 'd', type: 'pauseForUser', message: '{{orders}}' }] },
        ],
      }),
    );
    expect(p).toEqual(expect.arrayContaining(['steps[0].instruction', 'steps[1].instruction', 'steps[2].items', 'steps[2].as']));
    expect(errorsOf(sampleWorkflow({ steps: [{ id: 'a', type: 'agent', instruction: 'Use {{missing}}' }] }))[0]!.message).toMatch(/missing/);
  });

  it('rejects malformed allowedDomains', () => {
    for (const d of [[], ['*'], ['https://example.test/'], ['example.test:8080'], [42]]) {
      expect(paths(sampleWorkflow({ allowedDomains: d as string[] }))).toEqual(expect.arrayContaining([expect.stringMatching(/^allowedDomains/)]));
    }
  });

  it('enforces depth and size limits', () => {
    let body: WorkflowDefinition['steps'] = [{ id: 'leaf', type: 'pauseForUser', message: 'm' }];
    for (let i = 0; i < WORKFLOW_LIMITS.maxDepth; i++) body = [{ id: `n${i}`, type: 'if', condition: 'c', then: body }];
    expect(paths(sampleWorkflow({ steps: body }))).toEqual([expect.stringMatching(/\.then$/)]);
    const many = Array.from({ length: WORKFLOW_LIMITS.maxSteps + 1 }, (_, i) => ({ id: `s${i}`, type: 'pauseForUser' as const, message: 'm' }));
    expect(paths(sampleWorkflow({ steps: many }))).toEqual([`steps[${WORKFLOW_LIMITS.maxSteps}]`]);
  });
});
