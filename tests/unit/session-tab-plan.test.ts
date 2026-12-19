import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SESSION_TAB_LIMITS,
  DEFAULT_SESSION_TAB_PREFERENCES as prefs,
  MAX_GROUP_TITLE,
  SESSION_TAB_CONFIRM_ABOVE,
  sessionGroupTitle,
  normalizeSessionTabPreferences,
  planOpenSessions,
  planSessionTabs,
  shouldOpenOnSave,
  type ConfiguredSessionTab,
  type OpenSessionsInput,
  type SessionTabProject,
} from '../../src/research/loop/SessionTabPlan';
import { conversationRef } from '../../src/research/loop/isolation';

// Synthetic conversation ids only.
const coord = (projectId: string, id = projectId): ConfiguredSessionTab => ({ projectId, sessionId: 'coordinator', role: 'coordinator', platform: 'chatgpt', url: `https://chatgpt.com/c/fixture-${id}-coord`, enabled: true });
const pplx = (projectId: string, i: number, id = projectId): ConfiguredSessionTab => ({ projectId, sessionId: `perplexity-${i}`, role: 'researcher', label: `Perplexity ${i}`, platform: 'perplexity', url: `https://www.perplexity.ai/search/fixture-${id}-p-${i}`, enabled: true });
const gem = (projectId: string, i: number, id = projectId): ConfiguredSessionTab => ({ projectId, sessionId: `gemini-${i}`, role: 'researcher', label: `Gemini ${i}`, platform: 'gemini', url: `https://gemini.google.com/app/fixture-${id}-g-${i}`, enabled: true });

const roster = (count = 4): ConfiguredSessionTab[] => [
  coord('fixture-project'),
  ...Array.from({ length: count }, (_, i) => pplx('fixture-project', i)),
  ...Array.from({ length: count }, (_, i) => gem('fixture-project', i)),
];

const project = (id: string, per = 4, over: Partial<SessionTabProject> = {}): SessionTabProject => ({
  id,
  name: `Synthetic ${id}`,
  enabled: true,
  sessions: [coord(id), ...Array.from({ length: per }, (_, i) => pplx(id, i)), ...Array.from({ length: per }, (_, i) => gem(id, i))],
  ...over,
});

const plan = (over: Partial<OpenSessionsInput> & Pick<OpenSessionsInput, 'projects'>) =>
  planOpenSessions({ scope: { kind: 'all' }, existingTabs: [], preferences: prefs, trigger: 'user', limits: { maxPerBatch: 30, confirmAbove: 100 }, ...over });

describe('session tab preflight (PR #67 contract)', () => {
  it('plans nine background tabs without authorizing research', () => {
    const result = planSessionTabs(roster(), [], prefs, 9);
    expect(result.ok && result.actions.length).toBe(9);
    expect(result.ok && result.actions.every((a) => a.kind === 'open' && !a.active)).toBe(true);
    expect(prefs.startAuthorizedResearch).toBe(false);
  });
  it('supports expanded pools', () => {
    const result = planSessionTabs(roster(10), [], prefs, 21);
    expect(result.ok && result.actions.length).toBe(21);
  });
  it('reuses exact existing conversations', () => {
    const sessions = roster();
    const result = planSessionTabs(sessions, [{ id: 7, url: sessions[0]!.url }], prefs, 8);
    expect(result.ok && result.actions[0]).toEqual({ kind: 'reuse', projectId: 'fixture-project', sessionId: 'coordinator', tabId: 7 });
  });
  it('rejects duplicate conversations across projects', () => {
    const sessions = roster();
    expect(planSessionTabs([...sessions, { ...sessions[0]!, projectId: 'other' }], [], prefs, 20).ok).toBe(false);
  });
  it('rejects invalid destinations and budgets', () => {
    expect(planSessionTabs([{ ...roster()[0]!, url: 'https://example.invalid/c/fixture' }], [], prefs, 9).ok).toBe(false);
    expect(planSessionTabs(roster(), [], prefs, 8).ok).toBe(false);
  });
  it('skips disabled and archived sessions', () => {
    const sessions = roster();
    sessions[1]!.enabled = false;
    sessions[2]!.archived = true;
    const result = planSessionTabs(sessions, [], prefs, 7);
    expect(result.ok && result.actions.length).toBe(7);
  });
  it('refuses ambiguous existing tabs', () => {
    const sessions = roster();
    expect(planSessionTabs(sessions, [{ id: 1, url: sessions[0]!.url }, { id: 2, url: sessions[0]!.url }], prefs, 9).ok).toBe(false);
  });
});

describe('preferences', () => {
  it('defaults: nothing acts on its own; tabs are grouped by project (owner decision 2026-12-19)', () => {
    expect(prefs).toEqual({ autoOpenOnSave: false, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: false, openInBackground: true, startAuthorizedResearch: false });
    expect(Object.isFrozen(prefs)).toBe(true);
  });
  it('keeps only known boolean keys', () => {
    const owner = { autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: true };
    expect(normalizeSessionTabPreferences(owner)).toEqual(owner);
    expect(normalizeSessionTabPreferences({ autoOpenOnSave: 'yes', extra: true, groupByProject: false })).toEqual({ ...prefs, groupByProject: false });
    expect(normalizeSessionTabPreferences(null)).toEqual(prefs);
  });
  it('a project choice overrides the local auto-open preference', () => {
    expect(shouldOpenOnSave(undefined, prefs)).toBe(false);
    expect(shouldOpenOnSave(undefined, { ...prefs, autoOpenOnSave: true })).toBe(true);
    expect(shouldOpenOnSave(false, { ...prefs, autoOpenOnSave: true })).toBe(false);
    expect(shouldOpenOnSave(true, prefs)).toBe(true);
  });
});

describe('planOpenSessions', () => {
  it('1 coordinator + 4 Perplexity + 4 Gemini: nine background tabs with roles and no URLs in the preview', () => {
    const r = plan({ projects: [project('alpha')] });
    expect(r.ok).toBe(true);
    expect(r.newTabs).toBe(9);
    expect(r.actions.every((a) => a.kind === 'open' && !a.active)).toBe(true);
    expect(r.preview.filter((x) => x.role === 'coordinator')).toHaveLength(1);
    expect(r.preview.filter((x) => x.role === 'researcher' && x.platform === 'perplexity')).toHaveLength(4);
    expect(r.preview.filter((x) => x.role === 'researcher' && x.platform === 'gemini')).toHaveLength(4);
    expect(JSON.stringify(r.preview)).not.toMatch(/https?:/);
  });

  it('expands beyond four researchers per provider', () => {
    const r = plan({ projects: [project('alpha', 7)] });
    expect(r.ok && r.newTabs).toBe(15);
  });

  it('opens one session, one project or every project', () => {
    const projects = [project('alpha'), project('beta')];
    expect(plan({ projects, scope: { kind: 'session', projectId: 'beta', sessionId: 'gemini-2' } }).actions).toHaveLength(1);
    const one = plan({ projects, scope: { kind: 'project', projectId: 'beta' } });
    expect(one.actions).toHaveLength(9);
    expect(one.actions.every((a) => a.projectId === 'beta')).toBe(true);
    expect(plan({ projects }).actions).toHaveLength(18);
  });

  it('groups new tabs by project only when the preference is on', () => {
    const projects = [project('alpha', 1), project('beta', 1)];
    expect(plan({ projects, preferences: { ...prefs, groupByProject: false } }).groups).toEqual({});
    const g = plan({ projects, preferences: { ...prefs, groupByProject: true } });
    expect(g.groups).toEqual({ alpha: 'Synthetic alpha', beta: 'Synthetic beta' });
    expect(g.actions.every((a) => a.kind === 'open' && a.group === a.projectId)).toBe(true);
  });

  it('requires confirmation above the threshold and refuses only above the hard safety bound', () => {
    const projects = [project('alpha'), project('beta')];
    const big = plan({ projects, limits: { confirmAbove: 6 } });
    expect(big.ok && big.requiresConfirmation).toBe(true);
    expect(plan({ projects, scope: { kind: 'session', projectId: 'alpha', sessionId: 'coordinator' }, limits: { confirmAbove: 6 } }).requiresConfirmation).toBe(false);
    // maxPerBatch no longer refuses an open (it bounds pasted imports): a large open is staggered instead.
    expect(plan({ projects, limits: { confirmAbove: 6, maxPerBatch: 10 } }).ok).toBe(true);
    const over = plan({ projects, limits: { confirmAbove: 6, maxTotal: 10 } });
    expect(over.ok).toBe(false);
    expect(over.reason).toMatch(/safety limit of 10/);
    expect(over.actions).toEqual([]);
  });

  it('owner threshold (2026-12-19): a 1 + 4 + 4 project opens without confirmation; more than 12 new tabs wait', () => {
    expect(SESSION_TAB_CONFIRM_ABOVE).toBe(12);
    expect(DEFAULT_SESSION_TAB_LIMITS).toEqual({ maxPerBatch: 30, confirmAbove: 12, maxTotal: 120, batchSize: 9, batchDelayMs: 1_000 });
    const auto = (projects: SessionTabProject[]) => planOpenSessions({ projects, scope: { kind: 'all' }, existingTabs: [], preferences: prefs, trigger: 'save' });
    const standard = auto([project('alpha')]);
    expect(standard.ok && standard.newTabs).toBe(9);
    expect(standard.requiresConfirmation).toBe(false);
    // Exactly at the threshold still opens: 1 + 6 + 5 = 12.
    const twelve = auto([{ ...project('alpha', 6), sessions: project('alpha', 6).sessions.slice(0, 12) }]);
    expect(twelve.ok && twelve.newTabs).toBe(12);
    expect(twelve.requiresConfirmation).toBe(false);
    // 13 waits for the owner: 1 + 6 + 6, and two standard projects together (18).
    const thirteen = auto([project('alpha', 6)]);
    expect(thirteen.ok && thirteen.newTabs).toBe(13);
    expect(thirteen.requiresConfirmation).toBe(true);
    expect(auto([project('alpha'), project('beta')]).requiresConfirmation).toBe(true);
  });

  it('titles a project group with its sanitized display name, never a URL or private ID', () => {
    const titled = (name: string) => plan({ projects: [project('alpha', 1, { name })], preferences: { ...prefs, groupByProject: true } }).groups.alpha;
    expect(titled('Synthetic Market Study')).toBe('Synthetic Market Study');
    expect(titled('  Synthetic\n\tStudy\u202e\u0007  ')).toBe('Synthetic Study');
    expect(titled('Study https://chatgpt.com/c/fixture-alpha-coord notes')).toBe('Study notes');
    expect(titled('Drive 1FixtureFolderId_abcdefghijklmnop')).toBe('Drive');
    expect(titled('Mail owner@example.test, see docs.example.test/x')).toBe('Mail see');
    expect(titled('https://chatgpt.com/c/fixture-alpha-coord')).toBe('Research');
    expect(titled('')).toBe('Research');
    const long = titled('Synthetic research project with a very long descriptive display name');
    expect([...long!].length).toBeLessThanOrEqual(MAX_GROUP_TITLE);
    expect(sessionGroupTitle('x'.repeat(80))).toHaveLength(MAX_GROUP_TITLE);
    expect(long!.endsWith('…')).toBe(true);
    expect(long!.startsWith('Synthetic research project with a very')).toBe(true);
    // Ordinary words with a colon, digits or hyphens stay.
    expect(sessionGroupTitle('Q3: well-being survey 2026')).toBe('Q3: well-being survey 2026');
    expect(sessionGroupTitle(undefined)).toBe('Research');
    expect(sessionGroupTitle(42)).toBe('Research');
    // Whatever the name, a title never carries a scheme or a slash.
    for (const name of ['a https://x.example/y', 'chrome-extension://abc/def', 'javascript:alert(1)', 'file:///etc/passwd', 'x/y/z', 'www.example.com']) {
      expect(sessionGroupTitle(name)).not.toMatch(/:\/\/|\/|^javascript:|www\./i);
    }
  });

  it('reuses (and for a single explicit open, focuses) an existing tab on the exact conversation', () => {
    const p = project('alpha', 1);
    const existing = [{ id: 41, url: p.sessions[0]!.url }, { id: 42, url: 'https://example.com/unrelated' }];
    const bulk = plan({ projects: [p], existingTabs: existing });
    expect(bulk.actions[0]).toEqual({ kind: 'reuse', projectId: 'alpha', sessionId: 'coordinator', tabId: 41 });
    expect(bulk.newTabs).toBe(2);
    const single = plan({ projects: [p], existingTabs: existing, scope: { kind: 'session', projectId: 'alpha', sessionId: 'coordinator' }, preferences: { ...prefs, openInBackground: false } });
    expect(single.actions).toEqual([{ kind: 'reuse', projectId: 'alpha', sessionId: 'coordinator', tabId: 41, focus: true }]);
  });

  it('force-new-tab is honoured only for an explicit owner request', () => {
    const p = project('alpha', 1);
    const existing = [{ id: 41, url: p.sessions[0]!.url }];
    const scope = { kind: 'session' as const, projectId: 'alpha', sessionId: 'coordinator' };
    expect(plan({ projects: [p], existingTabs: existing, scope, forceNewTab: true }).actions[0]?.kind).toBe('open');
    expect(plan({ projects: [p], existingTabs: existing, scope, forceNewTab: true, trigger: 'save' }).actions[0]?.kind).toBe('reuse');
  });

  it('automatic opening never adds a second tab on a conversation even with reuse off', () => {
    const p = project('alpha', 1);
    const existing = [{ id: 41, url: p.sessions[0]!.url }];
    const off = { ...prefs, reuseExistingTabs: false };
    expect(plan({ projects: [p], existingTabs: existing, preferences: off, trigger: 'save' }).actions[0]?.kind).toBe('reuse');
    expect(plan({ projects: [p], existingTabs: existing, preferences: off, trigger: 'user' }).actions[0]?.kind).toBe('open');
  });

  it('is idempotent: a second plan after the tabs exist opens nothing', () => {
    const p = project('alpha');
    const first = plan({ projects: [p] });
    const tabs = first.actions.map((a, i) => ({ id: 100 + i, url: a.kind === 'open' ? a.url : '' }));
    const second = plan({ projects: [p], existingTabs: tabs, trigger: 'save' });
    expect(second.newTabs).toBe(0);
    expect(second.actions.every((a) => a.kind === 'reuse')).toBe(true);
  });

  it('rejects duplicate URLs, invalid, non-HTTPS and unknown-host destinations as a whole batch', () => {
    const dup = project('alpha', 2);
    dup.sessions[2] = { ...dup.sessions[2]!, url: dup.sessions[1]!.url };
    const r = plan({ projects: [dup] });
    expect(r.ok).toBe(false);
    expect(r.actions).toEqual([]);
    expect(r.preview.filter((x) => x.reason === 'duplicate_conversation')).toHaveLength(2);
    for (const url of ['http://chatgpt.com/c/fixture-insecure', 'https://chatgpt.example.com/c/fixture-unknown', 'https://chatgpt.com/', 'not a url', 'javascript:alert(1)']) {
      const p = project('alpha', 1);
      p.sessions[0] = { ...p.sessions[0]!, url };
      const bad = plan({ projects: [p] });
      expect(bad.ok, url).toBe(false);
      expect(bad.preview[0]?.reason).toBe('invalid_url');
    }
    // A Perplexity link configured for a Gemini session is the wrong provider.
    const swapped = project('alpha', 1);
    swapped.sessions[2] = { ...swapped.sessions[2]!, url: 'https://www.perplexity.ai/search/fixture-swapped' };
    expect(plan({ projects: [swapped] }).ok).toBe(false);
  });

  it('rejects a duplicate session identity', () => {
    const p = project('alpha', 1);
    p.sessions.push({ ...p.sessions[1]!, url: 'https://www.perplexity.ai/search/fixture-other' });
    expect(plan({ projects: [p] }).reason).toMatch(/configured twice/);
  });

  it('checks the account where the provider URL carries one', () => {
    const p = project('alpha', 0);
    p.sessions.push({ ...gem('alpha', 0), url: 'https://gemini.google.com/u/1/app/fixture-acct', account: 'u1' });
    expect(plan({ projects: [p] }).ok).toBe(true);
    p.sessions[1] = { ...p.sessions[1]!, account: 'u2' };
    const wrong = plan({ projects: [p] });
    expect(wrong.ok).toBe(false);
    expect(wrong.preview.find((x) => x.sessionId === 'gemini-0')?.reason).toBe('wrong_account');
    // A tab on the same conversation id but another account is not the session's tab.
    const q = project('alpha', 0);
    q.sessions.push({ ...gem('alpha', 0), url: 'https://gemini.google.com/u/1/app/fixture-acct' });
    const r = plan({ projects: [q], existingTabs: [{ id: 5, url: 'https://gemini.google.com/u/0/app/fixture-acct' }] });
    expect(r.actions.find((a) => a.sessionId === 'gemini-0')?.kind).toBe('open');
    // Providers whose URLs carry no account cannot be verified, so an expected account is refused.
    const c = project('alpha', 0);
    c.sessions[0] = { ...c.sessions[0]!, account: 'u0' };
    expect(plan({ projects: [c] }).preview[0]?.reason).toBe('wrong_account');
  });

  it('skips disabled sessions, disabled projects and archived projects by default', () => {
    const p = project('alpha', 2);
    p.sessions[1]!.enabled = false;
    const archived = project('beta', 1, { archived: true });
    const off = project('gamma', 1, { enabled: false });
    const r = plan({ projects: [p, archived, off] });
    expect(r.ok && r.newTabs).toBe(4);
    expect(r.preview.filter((x) => x.reason === 'disabled')).toHaveLength(4);
    expect(r.preview.filter((x) => x.reason === 'archived')).toHaveLength(3);
    // An explicit single-session request may include a disabled session.
    expect(plan({ projects: [p], scope: { kind: 'session', projectId: 'alpha', sessionId: 'perplexity-0' }, includeDisabled: true }).newTabs).toBe(1);
    expect(plan({ projects: [p], scope: { kind: 'project', projectId: 'alpha' }, includeDisabled: true }).newTabs).toBe(4);
  });

  it('an archived project does not block another project reusing its old conversation', () => {
    const old = project('alpha', 1, { archived: true });
    const next = project('beta', 1);
    next.sessions[0] = { ...next.sessions[0]!, url: old.sessions[0]!.url };
    expect(plan({ projects: [old, next] }).ok).toBe(true);
  });

  it('concurrent projects with a shared conversation are refused even when only one is in scope', () => {
    const a = project('alpha', 1);
    const b = project('beta', 1);
    b.sessions[1] = { ...b.sessions[1]!, url: a.sessions[1]!.url };
    expect(plan({ projects: [a, b], scope: { kind: 'project', projectId: 'alpha' } }).ok).toBe(false);
  });

  it('restore: reopens only sessions that had a tab, only when enabled, and adopts tabs Chrome restored', () => {
    const p = project('alpha', 1);
    const ref = (i: number) => conversationRef(p.sessions[i]!.url);
    const associations = [
      { projectId: 'alpha', sessionId: 'coordinator', ref: ref(0), tabId: 1, owned: true, state: 'open' as const, updatedAt: 1 },
      { projectId: 'alpha', sessionId: 'perplexity-0', ref: ref(1), owned: false, state: 'missing' as const, updatedAt: 1 },
    ];
    // After a browser restart tab ids change; the coordinator came back as tab 77.
    const existing = [{ id: 77, url: p.sessions[0]!.url }];
    const off = plan({ projects: [p], existingTabs: existing, associations, trigger: 'restore' });
    expect(off.actions).toEqual([{ kind: 'reuse', projectId: 'alpha', sessionId: 'coordinator', tabId: 77 }]);
    expect(off.preview.find((x) => x.sessionId === 'perplexity-0')?.reason).toBe('restore_off');
    expect(off.preview.find((x) => x.sessionId === 'gemini-0')?.reason).toBe('not_associated');
    const on = plan({ projects: [p], existingTabs: existing, associations, trigger: 'restore', preferences: { ...prefs, restoreMissingTabs: true } });
    expect(on.actions.map((a) => `${a.kind}:${a.sessionId}`)).toEqual(['reuse:coordinator', 'open:perplexity-0']);
  });

  it('sessions needing attention are not reopened automatically, but the owner can open them', () => {
    const p = project('alpha', 0);
    const associations = [{ projectId: 'alpha', sessionId: 'coordinator', ref: conversationRef(p.sessions[0]!.url), owned: false, state: 'needs_attention' as const, attention: 'login' as const, updatedAt: 1 }];
    expect(plan({ projects: [p], associations, trigger: 'restore', preferences: { ...prefs, restoreMissingTabs: true } }).actions).toEqual([]);
    expect(plan({ projects: [p], associations, trigger: 'save' }).actions).toEqual([]);
    expect(plan({ projects: [p], associations, trigger: 'user' }).actions).toHaveLength(1);
  });
});
