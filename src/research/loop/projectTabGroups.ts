/**
 * Project tab groups (#66 follow-up, owner decisions 2026-12-19): the pure
 * part of how each research project's Chrome tab group looks, how it is
 * found again after a browser restart, and what closing it does.
 *
 * Nothing here calls Chrome, opens, moves, closes or groups a tab. The
 * session-tab service (./sessionTabs.ts) executes these plans through its
 * optional TabGroupsPort.
 */
import { sameConversation } from './identity';
import { conversationRef } from './isolation';
import type { SessionTabAssociation } from './SessionTabPlan';

/** Chrome's tab-group colours (chrome.tabGroups.Color), in Chrome's own order. */
export const TAB_GROUP_COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'] as const;
export type TabGroupColor = (typeof TAB_GROUP_COLORS)[number];

export const isTabGroupColor = (v: unknown): v is TabGroupColor => typeof v === 'string' && (TAB_GROUP_COLORS as readonly string[]).includes(v);

/**
 * How one project's tab group looks. Stored locally (chrome.storage.local,
 * with the session-tab preferences); never synced or logged.
 */
export interface ProjectGroupStyle {
  color: TabGroupColor;
  /** `auto`: assigned by project order; `owner`: chosen by the owner (in the extension or in Chrome) and never reassigned. */
  colorSource: 'auto' | 'owner';
  /** Groups start expanded (owner decision); the owner collapses or expands each project. */
  collapsed: boolean;
}

/** Keeps only valid stored styles (a corrupted entry falls back to automatic assignment). */
export function normalizeGroupStyles(raw: unknown): Record<string, ProjectGroupStyle> {
  const out: Record<string, ProjectGroupStyle> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue;
    const s = v as Record<string, unknown>;
    if (!isTabGroupColor(s.color)) continue;
    out[id] = { color: s.color, colorSource: s.colorSource === 'owner' ? 'owner' : 'auto', collapsed: s.collapsed === true };
  }
  return out;
}

/**
 * Gives every listed project without a style an automatic colour, in the
 * given (stable) order: the first of Chrome's nine colours, in Chrome's order,
 * that no other project uses yet; once all nine are taken, the colours cycle
 * by the number of projects already coloured. A project keeps its colour once
 * assigned (it is stored), so adding or deleting another project never
 * recolours it. New styles start expanded. Pure: returns a new record.
 */
export function assignGroupStyles(projectIds: readonly string[], styles: Readonly<Record<string, ProjectGroupStyle>>): Record<string, ProjectGroupStyle> {
  const out = { ...styles };
  for (const id of projectIds) {
    if (out[id]) continue;
    const used = new Set(Object.values(out).map((s) => s.color));
    const free = TAB_GROUP_COLORS.find((c) => !used.has(c));
    out[id] = { color: free ?? TAB_GROUP_COLORS[Object.keys(out).length % TAB_GROUP_COLORS.length]!, colorSource: 'auto', collapsed: false };
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Group identity across restarts (items 10, 11, 85)                    */
/* ------------------------------------------------------------------ */

/** A live Chrome tab group, as the TabGroupsPort reports it. */
export interface LiveTabGroup {
  id: number;
  title: string;
  color?: TabGroupColor;
  collapsed?: boolean;
  /** Tabs in the group, when the port can list them. */
  tabIds: number[];
}

export interface GroupReconcileInput {
  /** The project's expected group title (sessionGroupTitle of its name). */
  title: string;
  /** The group id stored for the project, if any. */
  storedId?: number;
  /** Whether the stored group still exists. */
  storedAlive: boolean;
  /** Tabs mapped to the project's sessions (re-bound after a restart). */
  mappedTabIds: readonly number[];
  /** Live groups that might be the project's (same title, or holding one of its mapped tabs). */
  candidates: readonly LiveTabGroup[];
  /** Group ids already stored for other projects: never adopted twice. */
  claimed: ReadonlySet<number>;
}

export type GroupReconcileDecision =
  | { kind: 'keep'; groupId: number }
  | { kind: 'adopt'; groupId: number; mappedTabs: number }
  /** The stored id is gone and nothing can be adopted: forget it; the next open creates a group. */
  | { kind: 'drop' }
  | { kind: 'none' };

/**
 * Finds a project's group again (Chrome gives restored groups new ids). A
 * stored group that still exists is kept. Otherwise a live group is adopted
 * only if it holds at least one of the project's mapped conversation tabs and
 * either its title is the project's group title, or it is untitled and holds
 * nothing but the project's mapped tabs (QA-BUG-196-A/B: the group was created
 * but its id was never stored, or Chrome refused its title, so it looks like
 * an owner's group; an untitled group with any other tab still is one). A
 * group with unrelated tabs only, a group another project already claims, or
 * a tie between two groups is never adopted. Without a match the stored id is
 * dropped and the next open creates the group. Pure.
 */
export function reconcileProjectGroup(input: GroupReconcileInput): GroupReconcileDecision {
  if (input.storedId !== undefined && input.storedAlive) return { kind: 'keep', groupId: input.storedId };
  const mapped = new Set(input.mappedTabIds);
  const scored = input.candidates
    .filter((g) => !input.claimed.has(g.id) && (g.title === input.title || (g.title === '' && g.tabIds.length > 0 && g.tabIds.every((t) => mapped.has(t)))))
    .map((g) => ({ id: g.id, hits: g.tabIds.filter((t) => mapped.has(t)).length }))
    .filter((g) => g.hits > 0)
    .sort((a, b) => b.hits - a.hits);
  const best = scored[0];
  if (best && (scored.length === 1 || scored[1]!.hits < best.hits)) return { kind: 'adopt', groupId: best.id, mappedTabs: best.hits };
  return input.storedId !== undefined ? { kind: 'drop' } : { kind: 'none' };
}

/* ------------------------------------------------------------------ */
/* Closing a project group (item 13)                                    */
/* ------------------------------------------------------------------ */

export interface GroupCloseTab {
  tabId: number;
  /** The tab's title, shown in the owner's confirmation (extension pages only, never logged). */
  title: string;
  /** The session the tab shows, when it is mapped. */
  sessionId?: string;
  label?: string;
  /** `close`: BrowserAgent opened it and it still shows its conversation. `ungroup`: the owner's tab, or a tab that left its conversation; it stays open. */
  action: 'close' | 'ungroup';
  reason: 'opened_by_extension' | 'owner_tab' | 'left_conversation' | 'unmapped_in_group';
}

export interface GroupClosePlanInput {
  projectId: string;
  associations: readonly SessionTabAssociation[];
  /** Session id → configured conversation URL and label (never shown). */
  sessions: ReadonlyMap<string, { url: string; label: string }>;
  /** Every open tab. */
  tabs: readonly { id: number; url: string; title?: string }[];
  /** Tabs currently in the project's live group (empty when there is no group). */
  groupTabIds: readonly number[];
}

/**
 * What closing a project's group does, tab by tab: a tab BrowserAgent opened
 * for one of the project's sessions (or for an earlier coordinator
 * generation) and still showing that conversation is closed; every other tab
 * in the group (the owner's own tabs, mapped or not, and tabs that left their
 * conversation) is ungrouped and stays open. Tabs outside the group that are
 * not BrowserAgent's are not listed and never touched. Pure.
 */
export function planGroupClose(input: GroupClosePlanInput): GroupCloseTab[] {
  const tabs = new Map(input.tabs.map((t) => [t.id, t]));
  const inGroup = new Set(input.groupTabIds);
  const rows = new Map<number, GroupCloseTab>();
  for (const a of input.associations) {
    if (a.projectId !== input.projectId) continue;
    const session = input.sessions.get(a.sessionId);
    for (const old of a.previous ?? []) {
      const tab = tabs.get(old.tabId);
      if (!tab || rows.has(tab.id)) continue;
      if (old.owned && conversationRef(tab.url) === old.ref) rows.set(tab.id, { tabId: tab.id, title: tab.title ?? '', sessionId: a.sessionId, ...(session && { label: session.label }), action: 'close', reason: 'opened_by_extension' });
    }
    if (a.tabId === undefined) continue;
    const tab = tabs.get(a.tabId);
    if (!tab || rows.has(tab.id)) continue;
    const showing = !!session && sameConversation(tab.url, session.url);
    const base = { tabId: tab.id, title: tab.title ?? '', sessionId: a.sessionId, ...(session && { label: session.label }) };
    if (a.owned && showing) rows.set(tab.id, { ...base, action: 'close', reason: 'opened_by_extension' });
    else if (inGroup.has(tab.id)) rows.set(tab.id, { ...base, action: 'ungroup', reason: showing ? 'owner_tab' : 'left_conversation' });
  }
  for (const id of input.groupTabIds) {
    const tab = tabs.get(id);
    if (!tab || rows.has(id)) continue;
    rows.set(id, { tabId: id, title: tab.title ?? '', action: 'ungroup', reason: 'unmapped_in_group' });
  }
  return [...rows.values()];
}

/* ------------------------------------------------------------------ */
/* Staggered opening of many projects (owner decision)                  */
/* ------------------------------------------------------------------ */

/**
 * Splits a plan's actions into batches of at most `size` new tabs (reuses
 * ride along with the batch they appear in), keeping the plan's order. Pure.
 */
export function staggerBatches<T extends { kind: string }>(actions: readonly T[], size: number): T[][] {
  const n = Math.max(1, Math.floor(size));
  const out: T[][] = [];
  let cur: T[] = [];
  let opens = 0;
  for (const a of actions) {
    if (a.kind === 'open' && opens === n) {
      out.push(cur);
      cur = [];
      opens = 0;
    }
    cur.push(a);
    if (a.kind === 'open') opens++;
  }
  if (cur.length) out.push(cur);
  return out;
}
