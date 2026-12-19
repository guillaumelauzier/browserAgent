/**
 * Research tab control centre: pure inventory, selection, grouping, restart
 * re-binding, import parsing, selected-tab targets and research status.
 * Synthetic URLs and project names only.
 */
import { describe, expect, it } from 'vitest';
import { conversationRef } from '../../src/research/loop/isolation';
import type { SessionTabAssociation, SessionTabProject } from '../../src/research/loop/SessionTabPlan';
import {
  buildTabInventory,
  cleanTabTitle,
  groupTabsByProject,
  importPlanView,
  MAX_IMPORT_LINKS,
  parseConversationImport,
  planRebind,
  projectResearchView,
  selectTabs,
  tabRunTargets,
  type BrowserTabLike,
} from '../../src/research/loop/tabInventory';
import { providerOfUrl } from '../../src/research/loop/identity';
import type { ChatTurn, LoopProjectDetail } from '../../src/research/loop/types';

const C = (id: string) => `https://chatgpt.com/c/synthetic-${id}`;
const P = (id: string) => `https://www.perplexity.ai/search/synthetic-${id}`;
const G = (id: string) => `https://gemini.google.com/app/synthetic-${id}`;

function project(id: string, name: string, extra: Partial<SessionTabProject> = {}): SessionTabProject {
  return {
    id,
    name,
    enabled: true,
    sessions: [
      { projectId: id, sessionId: 'coordinator', platform: 'chatgpt', url: C(`${id}-coord`), enabled: true, role: 'coordinator', label: 'Coordinator' },
      ...[1, 2, 3, 4].map((i) => ({ projectId: id, sessionId: `pplx-${i}`, platform: 'perplexity' as const, url: P(`${id}-p${i}`), enabled: true, role: 'researcher' as const, label: `Perplexity ${i}` })),
      ...[1, 2, 3, 4].map((i) => ({ projectId: id, sessionId: `gem-${i}`, platform: 'gemini' as const, url: G(`${id}-g${i}`), enabled: true, role: 'researcher' as const, label: `Gemini ${i}` })),
    ],
    ...extra,
  };
}

let nextId = 1;
const tab = (url: string, over: Partial<BrowserTabLike> = {}): BrowserTabLike => ({ id: nextId++, windowId: 1, url, title: 'Synthetic tab', active: false, ...over });

describe('tab inventory', () => {
  it('lists every tab with title, domain, URL, provider and the active tab, and maps it to its configured session', () => {
    const a = project('pa', 'Project A');
    const tabs = [tab(C('pa-coord'), { active: true, title: 'Coordinator\u0000 chat' }), tab(P('pa-p1')), tab('https://example.test/page'), tab('chrome://settings')];
    const inv = buildTabInventory({ tabs, projects: [a] });
    expect(inv.tabs.map((t) => [t.provider, t.domain, t.conversation])).toEqual([
      ['chatgpt', 'chatgpt.com', true],
      ['perplexity', 'www.perplexity.ai', true],
      ['other', 'example.test', false],
      ['other', 'settings', false],
    ]);
    expect(inv.tabs[0]).toMatchObject({ active: true, title: 'Coordinator chat', url: C('pa-coord'), ref: conversationRef(C('pa-coord')) });
    expect(inv.tabs[0]!.mapping).toMatchObject({ projectId: 'pa', sessionId: 'coordinator', role: 'coordinator', via: 'conversation' });
    expect(inv.tabs[1]!.mapping).toMatchObject({ sessionId: 'pplx-1', role: 'researcher' });
    expect(inv.tabs[2]!.mapping).toBeUndefined();
    // 9 configured, 2 shown: 7 missing.
    expect(inv.missing).toHaveLength(7);
  });

  it('prefers the remembered tab and marks the other tabs on the same conversation as duplicates', () => {
    const a = project('pa', 'Project A');
    const t1 = tab(P('pa-p1'));
    const t2 = tab(`${P('pa-p1')}#section`, { active: true });
    const t3 = tab(P('pa-p1'));
    const assoc: SessionTabAssociation = { projectId: 'pa', sessionId: 'pplx-1', ref: conversationRef(P('pa-p1')), tabId: t3.id, owned: true, state: 'open', updatedAt: 1 };
    const inv = buildTabInventory({ tabs: [t1, t2, t3], projects: [a], associations: [assoc] });
    expect(inv.duplicates).toBe(2);
    expect(inv.tabs.find((t) => t.tabId === t3.id)!.duplicateOf).toBeUndefined();
    expect(inv.tabs.find((t) => t.tabId === t3.id)!.mapping!.via).toBe('association');
    expect(inv.tabs.filter((t) => t.duplicateOf === t3.id)).toHaveLength(2);
    // Without an association, the active tab is kept.
    const inv2 = buildTabInventory({ tabs: [t1, t2], projects: [a] });
    expect(inv2.tabs.find((t) => t.tabId === t1.id)!.duplicateOf).toBe(t2.id);
    // A duplicate does not count as the session's tab: still one shown, not missing.
    expect(inv2.missing.some((m) => m.sessionId === 'pplx-1')).toBe(false);
  });

  it('does not map a conversation that two projects claim (ambiguous) and ignores archived projects', () => {
    const a = project('pa', 'Project A');
    const b = project('pb', 'Project B');
    b.sessions[1]!.url = P('pa-p1');
    const archived = project('pc', 'Project C', { archived: true });
    const inv = buildTabInventory({ tabs: [tab(P('pa-p1')), tab(C('pc-coord'))], projects: [a, b, archived] });
    expect(inv.tabs[0]!.mapping).toBeUndefined();
    expect(inv.tabs[1]!.mapping).toBeUndefined();
    expect(inv.missing.some((m) => m.projectId === 'pc')).toBe(false);
  });

  it('selects by project, provider, role, unassigned and duplicates, and groups by project', () => {
    const a = project('pa', 'Project A');
    const b = project('pb', 'Project B');
    const tabs = [tab(C('pa-coord')), tab(P('pa-p1')), tab(G('pb-g1')), tab(C('pb-coord')), tab('https://example.test/'), tab(G('pb-g1'))];
    const inv = buildTabInventory({ tabs, projects: [a, b] });
    const ids = inv.tabs.map((t) => t.tabId);
    expect(selectTabs(inv.tabs, { kind: 'all' })).toEqual(ids);
    expect(selectTabs(inv.tabs, { kind: 'project', projectId: 'pa' })).toEqual(ids.slice(0, 2));
    expect(selectTabs(inv.tabs, { kind: 'provider', provider: 'gemini' })).toEqual([ids[2], ids[5]]);
    expect(selectTabs(inv.tabs, { kind: 'provider', provider: 'other' })).toEqual([ids[4]]);
    expect(selectTabs(inv.tabs, { kind: 'role', role: 'coordinator' })).toEqual([ids[0], ids[3]]);
    expect(selectTabs(inv.tabs, { kind: 'unassigned' })).toEqual([ids[4]]);
    expect(selectTabs(inv.tabs, { kind: 'duplicates' })).toEqual([ids[5]]);
    const groups = groupTabsByProject(inv, [a, b]);
    expect(groups.map((g) => [g.projectId, g.tabs.length])).toEqual([
      ['pa', 2],
      ['pb', 3],
      [null, 1],
    ]);
    expect(groups[0]!.missing).toHaveLength(7);
  });

  it('three projects with 27 tabs: all mapped, nothing missing, nothing duplicated', () => {
    const projects = ['pa', 'pb', 'pc'].map((id, i) => project(id, `Project ${'ABC'[i]}`));
    const tabs = projects.flatMap((p) => p.sessions.map((s) => tab(s.url)));
    const inv = buildTabInventory({ tabs, projects });
    expect(inv.tabs).toHaveLength(27);
    expect(inv.tabs.every((t) => t.mapping)).toBe(true);
    expect(inv.missing).toHaveLength(0);
    expect(inv.duplicates).toBe(0);
    expect(selectTabs(inv.tabs, { kind: 'role', role: 'researcher' })).toHaveLength(24);
  });

  it('cleans titles and recognises providers by host only', () => {
    expect(cleanTabTitle(`a\u202e b ${'x'.repeat(300)}`)).toHaveLength(200);
    expect(cleanTabTitle(undefined)).toBe('');
    expect(providerOfUrl('https://gemini.google.com/app')).toBe('gemini');
    expect(providerOfUrl('http://chatgpt.com/c/synthetic-aaaaaa')).toBeUndefined();
    expect(providerOfUrl('https://chatgpt.com.example.test/c/synthetic-aaaaaa')).toBeUndefined();
  });
});

describe('restart re-binding', () => {
  it('re-binds remembered sessions to the tabs Chrome restored with new ids, once each, never ambiguously', () => {
    const a = project('pa', 'Project A');
    const assoc = (sessionId: string, url: string, tabId?: number): SessionTabAssociation => ({ projectId: 'pa', sessionId, ref: conversationRef(url), ...(tabId !== undefined && { tabId }), owned: true, state: tabId !== undefined ? 'open' : 'missing', updatedAt: 1 });
    const associations = [assoc('coordinator', C('pa-coord'), 1), assoc('pplx-1', P('pa-p1'), 2), assoc('pplx-2', P('pa-p2')), assoc('gem-1', G('pa-g1'), 4)];
    // After the restart: new ids; pplx-2 has two tabs (ambiguous); gem-1 was not restored.
    const tabs: BrowserTabLike[] = [
      { id: 101, url: C('pa-coord'), title: '', active: false },
      { id: 102, url: P('pa-p1'), title: '', active: false },
      { id: 103, url: P('pa-p2'), title: '', active: false },
      { id: 104, url: P('pa-p2'), title: '', active: false },
    ];
    expect(planRebind({ associations, tabs, projects: [a] })).toEqual([
      { projectId: 'pa', sessionId: 'coordinator', tabId: 101 },
      { projectId: 'pa', sessionId: 'pplx-1', tabId: 102 },
    ]);
    // A changed conversation (an edited link) is not re-bound to the old conversation's tab.
    const edited = { ...a, sessions: a.sessions.map((s) => (s.sessionId === 'coordinator' ? { ...s, url: C('pa-coord-new') } : s)) };
    expect(planRebind({ associations, tabs, projects: [edited] }).map((r) => r.sessionId)).toEqual(['pplx-1']);
    // An association whose tab still shows its conversation is left alone.
    expect(planRebind({ associations: [assoc('pplx-1', P('pa-p1'), 102)], tabs, projects: [a] })).toEqual([]);
  });
});

describe('importing conversation links', () => {
  it('validates, normalises, de-duplicates and checks open tabs; nothing is opened', () => {
    const a = project('pa', 'Project A');
    const text = [P('new-1'), `${P('new-1')}#x`, G('new-2'), 'https://chatgpt.com/', 'https://example.test/c/synthetic-x', 'not a link', C('pa-coord'), `<${G('new-3')}>`].join('\n');
    const plan = parseConversationImport(text, { tabs: [{ id: 7, url: C('pa-coord'), title: '', active: false }], projects: [a] });
    expect(plan.rows.map((r) => r.status)).toEqual(['open', 'duplicate_in_list', 'open', 'not_conversation', 'invalid', 'invalid', 'invalid', 'invalid', 'already_open', 'open']);
    expect(plan.newTabs).toBe(3);
    expect(plan.rows[8]).toMatchObject({ tabId: 7, session: { projectId: 'pa', sessionId: 'coordinator' } });
    // The view sent back to the page carries no URL.
    expect(JSON.stringify(importPlanView(plan))).not.toContain('synthetic-new');
  });

  it('reads at most the bounded number of links', () => {
    const text = Array.from({ length: MAX_IMPORT_LINKS + 5 }, (_, i) => P(`bulk-${String(i).padStart(3, '0')}`)).join(' ');
    const plan = parseConversationImport(text, { tabs: [], projects: [] });
    expect(plan.truncated).toBe(true);
    expect(plan.rows).toHaveLength(MAX_IMPORT_LINKS);
  });
});

describe('selected-tab execution targets', () => {
  it('derives the projects and sessions behind the selected tabs and refuses the rest with a reason', () => {
    const a = project('pa', 'Project A');
    const b = project('pb', 'Project B');
    b.sessions[2]!.enabled = false;
    const tabs = [tab(C('pa-coord')), tab(P('pa-p1')), tab(P('pb-p2')), tab('https://example.test/'), tab(G('pb-g1'))];
    const inv = buildTabInventory({ tabs, projects: [a, b] });
    const r = tabRunTargets(inv, [...inv.tabs.map((t) => t.tabId), 9_999]);
    expect(r.projects).toEqual([
      { projectId: 'pa', sessionIds: ['coordinator', 'pplx-1'] },
      { projectId: 'pb', sessionIds: ['gem-1'] },
    ]);
    expect(r.refused.map((x) => x.reason)).toEqual(['disabled', 'unassigned', 'not_open']);
  });
});

describe('research status per session', () => {
  const turn = (over: Partial<ChatTurn>): ChatTurn => ({ id: `t${nextId++}`, projectId: 'pa', session: 'perplexity', kind: 'research', text: 'synthetic', url: P('pa-p1'), state: 'pending', attempts: 0, createdAt: 1, updatedAt: nextId, ...over }) as ChatTurn;
  it('reports idle, assigned, writing, replied, needs owner, blocked and owner-paused sessions, pending confirmations and active assignments', () => {
    const detail = {
      project: { id: 'pa', status: 'awaiting_user', orchestration: { registryProjectId: 'prj-synthetic', linkedAt: 1 }, proposed: { at: 1 }, currentRoundId: 'r1', sessionPauses: { 'gem-2': { at: 1 } }, attentionHold: { at: 1, reason: 'synthetic', sessions: [{ session: 'gemini', researcherId: 'gem-3', kind: 'captcha' }] } },
      rounds: [],
      assignments: [],
      events: [],
      turns: [
        turn({ researcherId: 'pplx-1', state: 'pending', roundId: 'r1' }),
        turn({ researcherId: 'pplx-2', state: 'submitted', roundId: 'r1' }),
        turn({ researcherId: 'pplx-3', state: 'replied', roundId: 'r1' }),
        turn({ researcherId: 'pplx-4', state: 'uncertain', roundId: 'r1' }),
        turn({ researcherId: 'gem-1', state: 'blocked', roundId: 'r1' }),
      ],
    } as unknown as LoopProjectDetail;
    const v = projectResearchView(detail, ['coordinator', 'pplx-1', 'pplx-2', 'pplx-3', 'pplx-4', 'gem-1', 'gem-2', 'gem-3']);
    expect(v.sessions.map((s) => s.status)).toEqual(['idle', 'assigned', 'writing', 'replied', 'needs_owner', 'blocked', 'paused', 'blocked']);
    expect(v.activeAssignments).toBe(2);
    // The control centre's pending approvals: waiting, attention, uncertain message, proposed configuration.
    expect(v.pendingConfirmations).toHaveLength(4);
    expect(v.blocked.map((b) => b.sessionId)).toEqual(['gem-1', 'gem-2', 'gem-3']);
    expect(JSON.stringify(v)).not.toContain('https://');
  });
});
