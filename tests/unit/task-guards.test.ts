import { describe, expect, it } from 'vitest';
import { checkRunBudget, checkTabAccess, ownedTabs, recordTabResult, tabHolder, visibleTabs } from '../../src/agent/orchestrator/taskGuards';
import { ACTION_TOOLS, parseDecision } from '../../src/agent/tools/browserTools';
import type { TaskRecord } from '../../src/agent/types';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { sanitize } from '../../src/storage/settings/SettingsStore';
import { call } from '../agent/helpers';

const task = (p: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 't1',
  instruction: 'x',
  status: 'running',
  mode: 'autonomous',
  variables: {},
  completed: [],
  log: [],
  stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 },
  createdAt: 0,
  updatedAt: 0,
  ...p,
});
const limits = { maxTabsPerTask: 2 };
const tab = (id: number, agentControlled = false) => ({ id, windowId: 1, url: `https://t${id}.test/`, title: '', active: false, status: 'complete' as const, agentControlled });

describe('tab ownership', () => {
  it('allows owned tabs and refuses others', () => {
    const t = task({ tabId: 1, ownedTabs: [1, 5] });
    expect(checkTabAccess(t, { type: 'click', target: { ref: 'e1' }, tabId: 1 }, limits)).toBeUndefined();
    expect(checkTabAccess(t, { type: 'switchTab', tabId: 5 }, limits)).toBeUndefined();
    expect(checkTabAccess(t, { type: 'switchTab', tabId: 2 }, limits)).toMatchObject({ code: 'TAB_NOT_OWNED' });
    expect(checkTabAccess(t, { type: 'closeTab', tabId: 2 }, limits)).toMatchObject({ code: 'TAB_NOT_OWNED' });
    expect(checkTabAccess(t, { type: 'listTabs' }, limits)).toBeUndefined();
  });

  it('derives ownership for legacy records and leaves tab-less tasks on the working tab', () => {
    expect(ownedTabs(task({ tabId: 3 }))).toEqual([3]);
    expect(ownedTabs(task())).toEqual([]);
    expect(checkTabAccess(task(), { type: 'click', target: { ref: 'e1' } }, limits)).toBeUndefined();
    expect(checkTabAccess(task(), { type: 'switchTab', tabId: 9 }, limits)).toMatchObject({ code: 'TAB_NOT_OWNED' });
  });

  it('caps concurrently open tabs the task opened', () => {
    expect(checkTabAccess(task({ openedTabs: [7] }), { type: 'openTab', url: 'https://a.test' }, limits)).toBeUndefined();
    expect(checkTabAccess(task({ openedTabs: [7, 8] }), { type: 'openTab', url: 'https://a.test' }, limits)).toMatchObject({ code: 'BUDGET_EXCEEDED' });
  });

  it('records opened, switched and closed tabs', () => {
    const t = task({ tabId: 1, ownedTabs: [1] });
    recordTabResult(t, { type: 'openTab', url: 'https://a.test' }, tab(7));
    expect(t).toMatchObject({ tabId: 7, ownedTabs: [1, 7], openedTabs: [7] });
    recordTabResult(t, { type: 'switchTab', tabId: 1 }, tab(1));
    expect(t.tabId).toBe(1);
    recordTabResult(t, { type: 'closeTab', tabId: 7 }, undefined);
    expect(t).toMatchObject({ tabId: 1, ownedTabs: [1], openedTabs: [] });
    recordTabResult(t, { type: 'closeTab' }, undefined);
    expect(t.tabId).toBeUndefined();
    expect(t.ownedTabs).toEqual([]);
    recordTabResult(t, { type: 'click', target: { ref: 'e1' } }, undefined);
    expect(t.ownedTabs).toEqual([]);
  });

  it('intersects requested tab and window IDs with ownership, even when URLs are identical', () => {
    const url = 'https://research.example.test/conversation/synthetic';
    const tabs = [
      { ...tab(103, true), url, windowId: 90, title: 'Other project' },
      { ...tab(41), url, windowId: 90, title: 'Project A' },
      { ...tab(72, true), url, windowId: 92, title: 'Project A in another window' },
    ];
    const owner = task({ tabId: 41, ownedTabs: [41, 72] });
    expect(visibleTabs(owner, tabs).map((t) => t.id)).toEqual([41, 72]);
    expect(visibleTabs(owner, tabs, 103)).toEqual([]);
    expect(visibleTabs(owner, tabs, 72).map((t) => t.id)).toEqual([72]);
    expect(visibleTabs({ ...owner, instruction: 'List only tabs 41, 72 and 103 in this window' }, tabs).map((t) => t.id)).toEqual([41]);
    expect(visibleTabs({ ...owner, instruction: 'List tabs in window 92' }, tabs).map((t) => t.id)).toEqual([72]);
    expect(visibleTabs({ ...owner, instruction: 'List tab 1' }, tabs)).toEqual([]);
    expect(visibleTabs({ ...owner, instruction: 'List tabs in this window' }, tabs.slice(2))).toEqual([]);
    expect(visibleTabs(task(), tabs)).toEqual([]);
    expect(visibleTabs(task({ ownedTabs: [] }), tabs)).toEqual([]);
  });

  it('finds the unfinished task holding a tab', () => {
    const tasks = [task({ id: 'a', status: 'completed', tabId: 1 }), task({ id: 'b', status: 'paused', ownedTabs: [2, 3] }), task({ id: 'c', status: 'awaiting_user', tabId: 4 })];
    expect(tabHolder(1, tasks)).toBeUndefined();
    expect(tabHolder(3, tasks)?.id).toBe('b');
    expect(tabHolder(4, tasks)?.id).toBe('c');
    expect(tabHolder(4, tasks, 'c')).toBeUndefined();
  });
});

describe('execution budgets', () => {
  const l = { maxActionsPerTask: 10, maxModelCallsPerTask: 20, maxTaskMinutes: 2 };
  it('reports the first exhausted budget', () => {
    expect(checkRunBudget(l, { actions: 9, modelCalls: 19, activeMs: 119_999 })).toBeUndefined();
    expect(checkRunBudget(l, { actions: 10, modelCalls: 0, activeMs: 0 })?.message).toMatch(/10 actions.*limit/);
    expect(checkRunBudget(l, { actions: 0, modelCalls: 20, activeMs: 0 })?.message).toMatch(/20 model calls/);
    expect(checkRunBudget(l, { actions: 0, modelCalls: 0, activeMs: 120_000 })?.message).toMatch(/2 minute\(s\).*time limit/);
  });

  it('has defaults, merges older stored settings and clamps values', () => {
    const merged = mergeSettings(DEFAULT_SETTINGS, { agent: { maxActionsPerTask: 50 } });
    expect(merged.agent).toEqual({ maxActionsPerTask: 50, maxDecisionsPerStep: 25, maxModelCallsPerTask: 150, maxTabsPerTask: 5, maxTaskMinutes: 30 });
    const s = sanitize(mergeSettings(DEFAULT_SETTINGS, { agent: { maxModelCallsPerTask: 1, maxTabsPerTask: 99, maxTaskMinutes: Number.NaN } }));
    expect(s.agent).toMatchObject({ maxModelCallsPerTask: 10, maxTabsPerTask: 20, maxTaskMinutes: 1 });
  });

  it('parses the close_tab tool', () => {
    expect(parseDecision(call('close_tab', { tab_id: 7 }), ACTION_TOOLS)).toEqual({ kind: 'action', action: { type: 'closeTab', tabId: 7 } });
    expect(parseDecision(call('close_tab'), ACTION_TOOLS)).toEqual({ kind: 'action', action: { type: 'closeTab' } });
  });
});
