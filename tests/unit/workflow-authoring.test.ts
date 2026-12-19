/** M5 phase 5.3: recording replayable actions, drafting a workflow from a task, and the example library. Synthetic data only. */
import { describe, expect, it } from 'vitest';
import { describeTarget, recordAction } from '../../src/agent/orchestrator/actionRecord';
import { checkWorkflowLimits } from '../../src/agent/orchestrator/taskGuards';
import type { AgentLogEntry, RecordedAction, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import { draftFromTask } from '../../src/workflows/authoring';
import { WORKFLOW_EXAMPLES } from '../../src/workflows/examples';
import { validateWorkflowDefinition } from '../../src/workflows/schema';
import { el, fail, ok } from '../agent/helpers';

const PAGE = 'https://shop.example/catalog?q=Synthetic';

describe('recordAction', () => {
  it('replaces the ref with the role and accessible name the controller resolved, and drops tab ids', () => {
    const a: BrowserAction = { type: 'click', target: { ref: 'e7' }, tabId: 4, timeoutMs: 100 };
    expect(recordAction(a, { ...ok(a), target: el({ ref: 'e7', role: 'link', name: '  Example   product ' }) }, PAGE)).toEqual({ action: { type: 'click', target: { role: 'link', name: 'Example product' } }, host: 'shop.example' });
  });

  it('never keeps typed text, and marks sensitive fields', () => {
    const a: BrowserAction = { type: 'type', target: { ref: 'e2' }, text: 'Synthetic value 0000', pressEnter: true };
    const r = recordAction(a, { ...ok(a), target: el({ role: 'textbox', name: 'Password', sensitiveField: 'password' }) }, PAGE)!;
    expect(r).toEqual({ action: { type: 'type', target: { role: 'textbox', name: 'Password' }, text: '', pressEnter: true }, host: 'shop.example', sensitive: true });
    expect(JSON.stringify(r)).not.toContain('Synthetic value');
  });

  it('leaves out failures, observation, tab switching and point clicks', () => {
    const click: BrowserAction = { type: 'click', target: { ref: 'e1' } };
    expect(recordAction(click, fail(click, 'TARGET_NOT_FOUND'), PAGE)).toBeUndefined();
    for (const a of [{ type: 'snapshot' }, { type: 'screenshot' }, { type: 'listTabs' }, { type: 'switchTab', tabId: 2 }, { type: 'closeTab' }] as BrowserAction[]) {
      expect(recordAction(a, ok(a), PAGE)).toBeUndefined();
    }
    const at: BrowserAction = { type: 'clickAt', x: 1, y: 2, description: 'canvas', expect: { documentId: 'd', scrollX: 0, scrollY: 0, viewportWidth: 1, viewportHeight: 1 } };
    expect(recordAction(at, ok(at), PAGE)).toBeUndefined();
  });

  it('keeps targets without a ref and actions without a target as they are', () => {
    const nav: BrowserAction = { type: 'navigate', url: 'https://shop.example/a' };
    expect(recordAction(nav, ok(nav), undefined)).toEqual({ action: nav });
    const read: BrowserAction = { type: 'extractText', target: { selector: 'h1' } };
    expect(recordAction(read, ok(read), PAGE)).toEqual({ action: read, host: 'shop.example' });
  });

  it('falls back to visible text, then gives up on a ref it cannot describe', () => {
    expect(describeTarget({ ref: 'e1' }, el({ role: 'button', name: '', text: 'Next' }))).toEqual({ role: 'button', text: 'Next' });
    expect(describeTarget({ ref: 'e1' }, el({ role: 'button', name: '' }))).toBeUndefined();
    expect(describeTarget({ ref: 'e1' }, undefined)).toBeUndefined();
    // Text with template braces cannot be stored literally in a workflow.
    expect(describeTarget({ ref: 'e1' }, el({ role: 'button', name: '{{x}}' }))).toBeUndefined();
  });
});

describe('checkWorkflowLimits', () => {
  const stats = (actions: number) => ({ actions, verified: 0, unverified: 0, failed: 0, modelCalls: 0 });
  it('refuses at the action limit and at the page limit, only for page loads', () => {
    expect(checkWorkflowLimits({ stats: stats(5) })).toBeUndefined();
    expect(checkWorkflowLimits({ stats: stats(2), workflowLimits: { maxActions: 2 } })?.code).toBe('BUDGET_EXCEEDED');
    expect(checkWorkflowLimits({ stats: stats(1), workflowLimits: { maxActions: 2 } })).toBeUndefined();
    const limits = { stats: stats(0), pageLoads: 1, workflowLimits: { maxPages: 1 } };
    expect(checkWorkflowLimits(limits, { type: 'navigate', url: 'https://shop.example/' })?.message).toContain('1 page load(s)');
    expect(checkWorkflowLimits(limits, { type: 'reload' })?.code).toBe('BUDGET_EXCEEDED');
    expect(checkWorkflowLimits(limits, { type: 'click', target: { name: 'x' } })).toBeUndefined();
    expect(checkWorkflowLimits(limits)).toBeUndefined();
  });
});

function task(recorded: (RecordedAction | undefined)[], over: Partial<TaskRecord> = {}): TaskRecord {
  const log: AgentLogEntry[] = recorded.map((r, i) => ({ at: i, kind: 'result', text: 'OK', outcome: { success: !!r, verification: 'verified' }, ...(r && { recorded: r }) }));
  return {
    id: 'task_1',
    instruction: 'Search the Synthetic shop for Example widgets',
    status: 'completed',
    mode: 'autonomous',
    variables: {},
    completed: [],
    log: [{ at: 0, kind: 'info', text: 'Started' }, ...log],
    stats: { actions: recorded.length, verified: 0, unverified: 0, failed: 0, modelCalls: 3 },
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

const search = { role: 'searchbox', name: 'Search' };
const SHOP: (RecordedAction | undefined)[] = [
  { action: { type: 'navigate', url: 'https://shop.example/' } },
  { action: { type: 'type', target: search, text: '' }, host: 'shop.example' },
  { action: { type: 'pressKey', key: 'Enter', target: search }, host: 'shop.example' },
  undefined, // a failed action: never recorded
  { action: { type: 'click', target: { role: 'link', name: 'Example widget' } }, host: 'shop.example' },
  { action: { type: 'type', target: search, text: '' }, host: 'shop.example' },
  { action: { type: 'type', target: { role: 'textbox', name: 'Password' }, text: '' }, host: 'login.example', sensitive: true },
  { action: { type: 'extractText', target: { role: 'main', name: 'Results' } }, host: 'login.example' },
];

describe('draftFromTask', () => {
  it('builds a valid draft: described targets, a parameter per typed field, allowed sites and a budget', () => {
    const d = draftFromTask(task(SHOP), new Set(), Date.UTC(2026, 0, 2));
    expect(d.problems).toEqual([]);
    expect(validateWorkflowDefinition(d.definition).ok).toBe(true);
    const def = d.definition;
    expect(def).toMatchObject({ id: 'from-task-search-the-synthetic-shop-for-example-wi', version: 1, name: 'Draft: Search the Synthetic shop for Example widgets', allowedDomains: ['login.example', 'shop.example'], budget: { maxActions: 19, maxPages: 4 } });
    expect(def.description).toContain('2026-01-02');
    expect(def.steps.map((s) => (s.type === 'action' ? s.action.type : s.type))).toEqual(['navigate', 'type', 'pressKey', 'click', 'type', 'type', 'extractText']);
    expect(def.steps.map((s) => s.id)).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7']);
    // The same field typed twice shares one parameter; typed values are templates, never literal text.
    expect(def.parameters.map((p) => [p.name, p.type, p.required, p.default])).toEqual([
      ['text_1', 'string', true, undefined],
      ['text_2', 'string', true, undefined],
    ]);
    expect(def.parameters[1]!.description).toContain('sensitive');
    expect(def.steps[1]).toMatchObject({ action: { type: 'type', text: '{{text_1}}' }, idempotent: true });
    expect(def.steps[4]).toMatchObject({ action: { text: '{{text_1}}' } });
    expect(def.steps[5]).toMatchObject({ action: { text: '{{text_2}}' } });
    // Idempotence follows the agent's own rules: pressing Enter and clicking are not repeatable blindly.
    expect(def.steps.map((s) => (s.type === 'action' ? s.idempotent : null))).toEqual([true, true, false, false, true, true, true]);
    expect(JSON.stringify(def)).not.toMatch(/"ref"|tabId/);
    expect(d.notes.join(' ')).toContain('text_1, text_2');
  });

  it('is only a draft: it is not published, and picks an id the library does not use', () => {
    const existing = new Set(['from-task-search-the-synthetic-shop-for-example-wi', 'from-task-search-the-synthetic-shop-for-example-wi-2']);
    expect(draftFromTask(task(SHOP), existing).definition.id).toBe('from-task-search-the-synthetic-shop-for-example-wi-3');
  });

  it('notes a draft that does not start by opening a page, and a task that did not complete', () => {
    const d = draftFromTask(task(SHOP.slice(4), { status: 'stopped' }));
    expect(d.problems).toEqual([]);
    expect(d.notes.join(' ')).toMatch(/ended as stopped/);
    expect(d.notes.join(' ')).toMatch(/starts on whatever page is open/);
  });

  it('refuses unfinished tasks and tasks with nothing to repeat', () => {
    expect(() => draftFromTask(task(SHOP, { status: 'running' }))).toThrow('Only a finished task');
    expect(() => draftFromTask(task([undefined, undefined]))).toThrow('no successful actions');
  });

  it('leaves out actions that cannot be stored literally', () => {
    const d = draftFromTask(task([{ action: { type: 'navigate', url: 'https://shop.example/{{x}}' } }, { action: { type: 'navigate', url: 'chrome://settings' } }, { action: { type: 'reload' }, host: 'shop.example' }]));
    expect(d.definition.steps).toHaveLength(1);
    expect(d.notes.join(' ')).toContain('2 action(s) were left out');
    expect(d.problems).toEqual([]);
  });
});

describe('built-in examples', () => {
  it('every example is a valid, synthetic definition with a unique id', () => {
    expect(WORKFLOW_EXAMPLES.length).toBeGreaterThanOrEqual(4);
    expect(new Set(WORKFLOW_EXAMPLES.map((e) => e.definition.id)).size).toBe(WORKFLOW_EXAMPLES.length);
    for (const ex of WORKFLOW_EXAMPLES) {
      const v = validateWorkflowDefinition(ex.definition);
      expect(v.ok ? [] : v.errors, ex.definition.id).toEqual([]);
      expect(ex.definition.allowedDomains).toEqual(['example.com']);
      expect(ex.definition.budget).toBeDefined();
    }
  });
});
