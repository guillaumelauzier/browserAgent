/**
 * Multi-tab ownership and execution budgets for agent tasks (issue #20).
 *
 * Ownership: a task may act only on tabs it owns: the tab it was started in
 * (granted by the user) and tabs it opened itself. Targeting any other tab,
 * explicitly by id or by switching to it, is refused before execution, so a
 * model steered by page content cannot operate on the user's other tabs.
 * Listing tabs only shows owned tabs. A tab owned by another unfinished task
 * cannot be granted to a new task.
 *
 * Budgets: actions, model calls, running time and concurrently open tabs are
 * capped per task. Reaching a cap is checked before the next decision or
 * action (never mid-action, so no operation is left uncertain) and pauses the
 * task; the user can raise the limit and resume, or stop.
 */
import type { BrowserAction } from '../../shared/types/actions';
import { domainMatches } from '../../shared/util/url';
import type { TabInfo } from '../../shared/types/results';
import type { AgentLimits } from '../../shared/types/settings';
import { redactUrl, redactUrlsInText } from '../../security/audit/AuditLog';
import { TERMINAL_STATUSES, type TaskRecord } from '../types';

export interface GuardRefusal {
  code: 'TAB_NOT_OWNED' | 'BUDGET_EXCEEDED' | 'POLICY_BLOCKED';
  message: string;
}

/** Tabs the task may act on (legacy records: just its current tab). */
export function ownedTabs(task: Pick<TaskRecord, 'ownedTabs' | 'tabId'>): number[] {
  if (task.ownedTabs) return task.ownedTabs;
  return task.tabId !== undefined ? [task.tabId] : [];
}

/**
 * Whether the task may perform `action` (already bound to the task's tab).
 * A task without any tab (started with no tab) keeps the legacy behaviour
 * for actions without an explicit tab id: they go to the working tab.
 */
export function checkTabAccess(task: Pick<TaskRecord, 'ownedTabs' | 'tabId' | 'openedTabs'>, action: BrowserAction, limits: Pick<AgentLimits, 'maxTabsPerTask'>): GuardRefusal | undefined {
  if (action.type === 'listTabs') return undefined;
  if (action.type === 'openTab') {
    const open = task.openedTabs?.length ?? 0;
    if (open >= limits.maxTabsPerTask) {
      return { code: 'BUDGET_EXCEEDED', message: `This task already has ${open} tab(s) open (limit ${limits.maxTabsPerTask}). Close one of them (closeTab) or continue in an open tab.` };
    }
    return undefined;
  }
  const target = action.tabId ?? task.tabId;
  if (target === undefined) return undefined;
  const owned = ownedTabs(task);
  if (owned.includes(target)) return undefined;
  return {
    code: 'TAB_NOT_OWNED',
    message: `Tab ${target} does not belong to this task, so the action was not performed. This task may only use tab(s) ${owned.join(', ') || '(none)'} and tabs it opens.`,
  };
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/**
 * A workflow's allowedDomains (M5), on top of the global domain rules: the
 * task may only open addresses on those hosts, and may only act while its
 * page is on one of them (a page can redirect elsewhere). Listing, closing
 * and switching its own tabs stay allowed.
 */
export function checkAllowedDomains(task: Pick<TaskRecord, 'allowedDomains' | 'currentUrl'>, action: BrowserAction): GuardRefusal | undefined {
  const domains = task.allowedDomains;
  if (!domains?.length) return undefined;
  if (action.type === 'listTabs' || action.type === 'closeTab' || action.type === 'switchTab') return undefined;
  const url = action.type === 'navigate' || action.type === 'openTab' ? action.url : task.currentUrl;
  const host = hostOf(url);
  if (host && domains.some((d) => domainMatches(host, d))) return undefined;
  return {
    code: 'POLICY_BLOCKED',
    message: `${action.type === 'navigate' || action.type === 'openTab' ? `"${url}" is` : `The current page (${url ?? 'unknown'}) is`} outside this workflow's allowed sites (${domains.join(', ')}), so the action was not performed.`,
  };
}

/** Updates ownership and the current tab after a tab action succeeded. */
export function recordTabResult(task: TaskRecord, action: BrowserAction, result: unknown): void {
  const owned = new Set(ownedTabs(task));
  if (action.type === 'openTab') {
    const id = (result as { id?: number } | undefined)?.id;
    if (typeof id !== 'number') return;
    owned.add(id);
    task.openedTabs = [...new Set([...(task.openedTabs ?? []), id])];
    task.tabId = id;
  } else if (action.type === 'switchTab') {
    const id = (result as { id?: number } | undefined)?.id;
    if (typeof id === 'number') task.tabId = id;
  } else if (action.type === 'closeTab') {
    const closed = action.tabId ?? task.tabId;
    if (closed === undefined) return;
    owned.delete(closed);
    task.openedTabs = (task.openedTabs ?? []).filter((t) => t !== closed);
    if (task.tabId === closed) {
      const next = [...owned].pop();
      if (next !== undefined) task.tabId = next;
      else delete task.tabId;
    }
  } else {
    return;
  }
  task.ownedTabs = [...owned];
}

/** Filter the inventory before it reaches task state, the user, or a model. */
export function visibleTabs(
  task: Pick<TaskRecord, 'ownedTabs' | 'tabId' | 'scope' | 'instruction'>,
  tabs: readonly TabInfo[],
  requestedTabId?: number,
): TabInfo[] {
  const owned = new Set(ownedTabs(task));
  const requestedIds = /\btabs?\s+(?:ids?\s+)?(#?\d+(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)#?\d+)*)\b/i.exec(task.instruction)?.[1];
  const ids = requestedIds?.match(/\d+/g)?.map(Number);
  const requestedWindow = /\b(?:in|from)\s+(?:the\s+)?window\s+(?:id\s+)?#?(\d+)\b/i.exec(task.instruction)?.[1];
  const currentWindow = /\b(?:this|current|active)\s+window\b/i.test(task.instruction);
  const anchor = tabs.find((t) => t.id === (task.scope?.tabId ?? task.tabId));
  const windowId = requestedWindow === undefined ? undefined : Number(requestedWindow);
  if (currentWindow && anchor?.windowId === undefined) return [];
  return tabs.filter((t) =>
    owned.has(t.id) &&
    (requestedTabId === undefined || t.id === requestedTabId) &&
    (!ids || ids.includes(t.id)) &&
    (windowId === undefined || t.windowId === windowId) &&
    (!currentWindow || t.windowId === anchor?.windowId),
  ).map((t) => ({ ...t, url: redactUrl(t.url), title: redactUrlsInText(t.title) }));
}

/** An unfinished task (other than `exceptId`) that owns `tabId`. */
export function tabHolder(tabId: number, tasks: TaskRecord[], exceptId?: string): TaskRecord | undefined {
  return tasks.find((t) => t.id !== exceptId && !TERMINAL_STATUSES.includes(t.status) && ownedTabs(t).includes(tabId));
}

export interface BudgetUsage {
  actions: number;
  modelCalls: number;
  activeMs: number;
}

/** The first exhausted run budget, if any. */
export function checkRunBudget(limits: Pick<AgentLimits, 'maxActionsPerTask' | 'maxModelCallsPerTask' | 'maxTaskMinutes'>, u: BudgetUsage): GuardRefusal | undefined {
  if (u.actions >= limits.maxActionsPerTask) {
    return { code: 'BUDGET_EXCEEDED', message: `Paused after ${u.actions} actions: the per-task limit was reached. Raise it in Settings → Agent limits, then Resume, or stop the task.` };
  }
  if (u.modelCalls >= limits.maxModelCallsPerTask) {
    return { code: 'BUDGET_EXCEEDED', message: `Paused after ${u.modelCalls} model calls: the per-task limit was reached. Raise it in Settings → Agent limits, then Resume, or stop the task.` };
  }
  if (u.activeMs >= limits.maxTaskMinutes * 60_000) {
    return { code: 'BUDGET_EXCEEDED', message: `Paused after ${Math.round(u.activeMs / 60_000)} minute(s) of running: the per-task time limit was reached. Raise it in Settings → Agent limits, then Resume, or stop the task.` };
  }
  return undefined;
}

/** Actions that load a page: counted against a workflow's maxPages (same set as the workflow engine). */
export const PAGE_LOAD_ACTIONS: ReadonlySet<BrowserAction['type']> = new Set(['navigate', 'openTab', 'back', 'forward', 'reload']);

/**
 * The limits a workflow run gave this task (what was left of its budget, M5).
 * Checked before each decision (actions) and before a page load is
 * dispatched, so the task never goes past the workflow's budget and nothing
 * is left half-done. Without `action`, only the action limit is checked.
 */
export function checkWorkflowLimits(task: Pick<TaskRecord, 'workflowLimits' | 'stats' | 'pageLoads'>, action?: BrowserAction): GuardRefusal | undefined {
  const l = task.workflowLimits;
  if (!l) return undefined;
  if (l.maxActions !== undefined && task.stats.actions >= l.maxActions) {
    return { code: 'BUDGET_EXCEEDED', message: `The workflow's budget allowed this step ${l.maxActions} browser action(s), and they are used up.` };
  }
  const pages = task.pageLoads ?? 0;
  if (action && PAGE_LOAD_ACTIONS.has(action.type) && l.maxPages !== undefined && pages >= l.maxPages) {
    return { code: 'BUDGET_EXCEEDED', message: `The workflow's budget allowed this step ${l.maxPages} page load(s), and they are used up.` };
  }
  return undefined;
}
