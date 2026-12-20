/**
 * Project tab groups (#66 follow-up): pure colour assignment, group
 * reconciliation after a restart, close plans, staggered batches, the
 * preferences migration and many-project planning. Synthetic names only.
 */
import { describe, expect, it } from 'vitest';
import {
  TAB_GROUP_COLORS,
  assignGroupStyles,
  isTabGroupColor,
  normalizeGroupStyles,
  planGroupClose,
  reconcileProjectGroup,
  staggerBatches,
  type LiveTabGroup,
} from '../../src/research/loop/projectTabGroups';
import {
  DEFAULT_SESSION_TAB_PREFERENCES,
  MAX_SESSION_TABS_PER_OPEN,
  SESSION_TAB_PREFS_VERSION,
  migrateSessionTabPreferences,
  planOpenSessions,
  scopeHasProject,
  type ConfiguredSessionTab,
  type SessionTabAssociation,
  type SessionTabProject,
} from '../../src/research/loop/SessionTabPlan';
import { conversationRef } from '../../src/research/loop/isolation';

describe('group colours', () => {
  it("uses Chrome's nine colours in Chrome's order", () => {
    expect(TAB_GROUP_COLORS).toEqual(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);
    expect(isTabGroupColor('cyan')).toBe(true);
    expect(isTabGroupColor('magenta')).toBe(false);
    expect(isTabGroupColor(3)).toBe(false);
  });

  it('assigns colours by stable project order, distinct for the first nine, then cycling; new groups start expanded', () => {
    const ids = Array.from({ length: 11 }, (_, i) => `p${i}`);
    const styles = assignGroupStyles(ids, {});
    expect(ids.slice(0, 9).map((id) => styles[id]!.color)).toEqual([...TAB_GROUP_COLORS]);
    expect(styles.p9!.color).toBe('grey');
    expect(styles.p10!.color).toBe('blue');
    expect(Object.values(styles).every((s) => s.colorSource === 'auto' && s.collapsed === false)).toBe(true);
    // Deterministic.
    expect(assignGroupStyles(ids, {})).toEqual(styles);
  });

  it('is stable: an assigned colour never changes; a new project takes the first free colour; owner colours are kept', () => {
    const first = assignGroupStyles(['a', 'b', 'c'], {});
    const { b: _gone, ...rest } = first;
    const next = assignGroupStyles(['d', 'a', 'c'], { ...rest, a: { color: 'orange', colorSource: 'owner', collapsed: true } });
    expect(next.a).toEqual({ color: 'orange', colorSource: 'owner', collapsed: true });
    expect(next.c).toEqual(first.c);
    // grey (a's old colour) and blue (b's) are free again; d takes the first free one in Chrome's order.
    expect(next.d!.color).toBe('grey');
  });

  it('normalises stored styles, dropping invalid entries', () => {
    expect(normalizeGroupStyles({ a: { color: 'red', colorSource: 'owner', collapsed: true }, b: { color: 'magenta' }, c: null, d: { color: 'blue', colorSource: 'x', collapsed: 'yes' } })).toEqual({
      a: { color: 'red', colorSource: 'owner', collapsed: true },
      d: { color: 'blue', colorSource: 'auto', collapsed: false },
    });
    expect(normalizeGroupStyles('nope')).toEqual({});
  });
});

describe('reconcileProjectGroup (restart: ids changed)', () => {
  const group = (id: number, title: string, tabIds: number[]): LiveTabGroup => ({ id, title, tabIds });
  const base = { title: 'Project A', storedId: 5, storedAlive: false, mappedTabIds: [11, 12, 13], candidates: [] as LiveTabGroup[], claimed: new Set<number>() };

  it('keeps a stored group that still exists', () => {
    expect(reconcileProjectGroup({ ...base, storedAlive: true })).toEqual({ kind: 'keep', groupId: 5 });
  });
  it('adopts the restored group with the project title that holds its mapped tabs', () => {
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, 'Project A', [11, 12, 99])] })).toEqual({ kind: 'adopt', groupId: 77, mappedTabs: 2 });
    // Without a stored id too (the id was dropped when Chrome closed the group on shutdown).
    const { storedId: _s, ...noStored } = base;
    expect(reconcileProjectGroup({ ...noStored, candidates: [group(77, 'Project A', [13])] })).toMatchObject({ kind: 'adopt', groupId: 77 });
  });
  it('never adopts a group with unrelated tabs only, with another title, claimed by another project, or on a tie', () => {
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, 'Project A', [98, 99])] })).toEqual({ kind: 'drop' });
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, 'Project B', [11, 12])] })).toEqual({ kind: 'drop' });
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, 'Project A', [11])], claimed: new Set([77]) })).toEqual({ kind: 'drop' });
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, 'Project A', [11]), group(78, 'Project A', [12])] })).toEqual({ kind: 'drop' });
    const { storedId: _s, ...noStored } = base;
    expect(reconcileProjectGroup({ ...noStored, candidates: [] })).toEqual({ kind: 'none' });
  });
  it('adopts an untitled group that holds only the project’s mapped tabs (QA-BUG-196-A/B: id never stored, or title refused)', () => {
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, '', [11, 12])] })).toEqual({ kind: 'adopt', groupId: 77, mappedTabs: 2 });
    const { storedId: _s, ...noStored } = base;
    expect(reconcileProjectGroup({ ...noStored, candidates: [group(77, '', [13])] })).toMatchObject({ kind: 'adopt', groupId: 77 });
  });
  it('never adopts an untitled group that also holds a tab of the owner’s, is empty, is claimed, or holds none of the project’s tabs', () => {
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, '', [11, 98])] })).toEqual({ kind: 'drop' });
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, '', [])] })).toEqual({ kind: 'drop' });
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, '', [11])], claimed: new Set([77]) })).toEqual({ kind: 'drop' });
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, '', [98])] })).toEqual({ kind: 'drop' });
    // Another project's title is never adopted, untitled or not.
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, 'Owner reading list', [11, 12])] })).toEqual({ kind: 'drop' });
  });
  it('prefers the group holding more of the project’s tabs', () => {
    expect(reconcileProjectGroup({ ...base, candidates: [group(77, 'Project A', [11]), group(78, 'Project A', [12, 13])] })).toMatchObject({ kind: 'adopt', groupId: 78 });
  });
});

describe('planGroupClose', () => {
  const url = (n: number) => `https://www.perplexity.ai/search/synthetic-close-${n}`;
  const sessions = new Map([1, 2, 3, 4].map((n) => [`s${n}`, { url: url(n), label: `Perplexity ${n}` }]));
  const assoc = (n: number, tabId: number | undefined, owned: boolean, extra: Partial<SessionTabAssociation> = {}): SessionTabAssociation => ({
    projectId: 'pa',
    sessionId: `s${n}`,
    ref: conversationRef(url(n)),
    ...(tabId !== undefined && { tabId }),
    owned,
    state: 'open',
    updatedAt: 1,
    ...extra,
  });

  it('closes tabs BrowserAgent opened, ungroups the owner’s tabs, never lists unrelated tabs outside the group', () => {
    const tabs = [
      { id: 1, url: url(1), title: 'One' },
      { id: 2, url: url(2), title: 'Two' },
      { id: 3, url: 'https://www.perplexity.ai/search/synthetic-elsewhere', title: 'Moved on' },
      { id: 5, url: 'https://example.test/notes', title: 'Notes' },
      { id: 6, url: 'https://example.test/unrelated', title: 'Unrelated' },
      { id: 7, url: url(4), title: 'Old generation' },
    ];
    const plan = planGroupClose({
      projectId: 'pa',
      associations: [assoc(1, 1, true), assoc(2, 2, false), assoc(3, 3, true), assoc(4, undefined, false, { previous: [{ ref: conversationRef(url(4)), tabId: 7, owned: true }] }), { ...assoc(1, 6, true), projectId: 'pb' }],
      sessions,
      tabs,
      groupTabIds: [1, 2, 3, 5],
    });
    expect(plan.map((r) => [r.tabId, r.action, r.reason])).toEqual([
      [1, 'close', 'opened_by_extension'],
      [2, 'ungroup', 'owner_tab'],
      [3, 'ungroup', 'left_conversation'],
      [7, 'close', 'opened_by_extension'],
      [5, 'ungroup', 'unmapped_in_group'],
    ]);
    expect(plan.some((r) => r.tabId === 6)).toBe(false);
    expect(plan[0]).toMatchObject({ title: 'One', label: 'Perplexity 1' });
  });
  it('without a live group: only BrowserAgent’s own tabs, nothing is ungrouped', () => {
    const plan = planGroupClose({ projectId: 'pa', associations: [assoc(1, 1, true), assoc(2, 2, false)], sessions, tabs: [{ id: 1, url: url(1) }, { id: 2, url: url(2) }], groupTabIds: [] });
    expect(plan.map((r) => [r.tabId, r.action])).toEqual([[1, 'close']]);
  });
});

describe('staggered opening', () => {
  it('splits opens into batches of the given size; reuses ride along', () => {
    const acts = [...Array.from({ length: 5 }, (_, i) => ({ kind: 'open', i })), { kind: 'reuse', i: 99 }, ...Array.from({ length: 4 }, (_, i) => ({ kind: 'open', i: 10 + i }))];
    const b = staggerBatches(acts, 3);
    expect(b.map((x) => x.map((a) => a.i))).toEqual([[0, 1, 2], [3, 4, 99, 10], [11, 12, 13]]);
    expect(staggerBatches([], 9)).toEqual([]);
    expect(staggerBatches([{ kind: 'open' }, { kind: 'open' }], 0)).toHaveLength(2);
  });

  const sess = (projectId: string, sessionId: string, platform: ConfiguredSessionTab['platform'], url: string): ConfiguredSessionTab => ({ projectId, sessionId, platform, url, enabled: true });
  const project = (n: number): SessionTabProject => ({
    id: `p${n}`,
    name: `Project ${String.fromCharCode(65 + n)}`,
    enabled: true,
    sessions: [
      sess(`p${n}`, 'coordinator', 'chatgpt', `https://chatgpt.com/c/synthetic-${n}-coord`),
      ...[0, 1, 2, 3].map((i) => sess(`p${n}`, `pplx-${i}`, 'perplexity', `https://www.perplexity.ai/search/synthetic-${n}-p-${i}`)),
      ...[0, 1, 2, 3].map((i) => sess(`p${n}`, `gem-${i}`, 'gemini', `https://gemini.google.com/app/synthetic-${n}-g-${i}`)),
    ],
  });
  const plan = (n: number) => planOpenSessions({ projects: Array.from({ length: n }, (_, i) => project(i)), scope: { kind: 'all' }, existingTabs: [], preferences: DEFAULT_SESSION_TAB_PREFERENCES, trigger: 'user' });

  it('54 tabs (6 × 9) are planned with one confirmation, grouped per project; 99 tabs still plan; above the safety bound refused', () => {
    const p54 = plan(6);
    expect(p54).toMatchObject({ ok: true, newTabs: 54, requiresConfirmation: true });
    expect(Object.keys(p54.groups)).toHaveLength(6);
    expect(staggerBatches(p54.actions, 9)).toHaveLength(6);
    expect(plan(11)).toMatchObject({ ok: true, newTabs: 99 });
    expect(MAX_SESSION_TABS_PER_OPEN).toBe(120);
    const over = plan(14);
    expect(over).toMatchObject({ ok: false, newTabs: 126, actions: [] });
  });
  it('selected-projects scope', () => {
    expect(scopeHasProject({ kind: 'projects', projectIds: ['p1', 'p3'] }, 'p3')).toBe(true);
    expect(scopeHasProject({ kind: 'projects', projectIds: ['p1'] }, 'p2')).toBe(false);
    expect(scopeHasProject({ kind: 'all' }, 'p2')).toBe(true);
    const p = planOpenSessions({ projects: [project(0), project(1), project(2)], scope: { kind: 'projects', projectIds: ['p0', 'p2'] }, existingTabs: [], preferences: DEFAULT_SESSION_TAB_PREFERENCES, trigger: 'user' });
    expect(new Set(p.actions.map((a) => a.projectId))).toEqual(new Set(['p0', 'p2']));
  });
});

describe('preferences migration', () => {
  const legacy = { autoOpenOnSave: true, reuseExistingTabs: false, groupByProject: false, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: true };
  it('legacy (unversioned) stored preferences take the new groupByProject default and keep every other value', () => {
    expect(migrateSessionTabPreferences(legacy, undefined)).toEqual({ ...legacy, groupByProject: true });
    expect(migrateSessionTabPreferences(undefined, undefined)).toEqual(DEFAULT_SESSION_TAB_PREFERENCES);
  });
  it('versioned preferences are the owner’s choices as saved: false stays false', () => {
    expect(SESSION_TAB_PREFS_VERSION).toBe(2);
    expect(migrateSessionTabPreferences(legacy, 2)).toEqual(legacy);
  });
});
