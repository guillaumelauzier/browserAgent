/**
 * Research tab control centre (#66 follow-up): a pure view of every open
 * browser tab next to the configured research sessions.
 *
 * Everything here is pure: it classifies, matches, selects and plans. It never
 * opens, focuses, closes or navigates a tab, never persists anything, never
 * sends a prompt and never authorizes research. The service layer
 * (./sessionTabs.ts) and the routes act on these plans, under the existing
 * gates.
 *
 * Privacy: the inventory carries tab URLs because the owner asked to see them
 * in the extension's own pages. It is built in the background, sent only to
 * extension pages (the message listener refuses web pages) and never logged,
 * exported or put in diagnostics. Matching uses conversation identity
 * (./identity.ts) and non-reversible refs (./isolation.ts).
 *
 * Kept small and typed so the multi-project tab-groups follow-up can extend it
 * (group colours, collapse, whole-group open/close) without a parallel module.
 */
import { checkLoopConversationUrl, conversationIdentity, providerOfUrl } from './identity';
import { conversationRef } from './isolation';
import { associationKey, type SessionRole, type SessionTabAssociation, type SessionTabAttention, type SessionTabHold, type SessionTabProject } from './SessionTabPlan';
import type { RegistryProject } from '../orchestration/registry';
import { deriveResearchers, pendingApprovals, type OverviewContext, type ResearcherStatus } from './overview';
import type { ChatTurn, LoopPlatform, LoopProjectDetail } from './types';

export type TabProvider = LoopPlatform | 'other';

/** What the tab layer reports for an open tab (a subset of TabInfo). */
export interface BrowserTabLike {
  id: number;
  windowId?: number;
  url: string;
  title: string;
  active: boolean;
}

/** The configured session a tab shows. Never carries the configured URL. */
export interface TabMapping {
  projectId: string;
  projectName: string;
  sessionId: string;
  label: string;
  role: SessionRole;
  platform: LoopPlatform;
  enabled: boolean;
  generation?: number;
  /** association: the extension remembers this tab for the session; conversation: the tab shows the session's conversation. */
  via: 'association' | 'conversation';
}

export interface InventoryTab {
  tabId: number;
  windowId?: number;
  /** Tab title, control characters removed, at most {@link MAX_TAB_TITLE} characters. */
  title: string;
  /** The tab's address, shown to the owner in extension pages only. Never logged or exported. */
  url: string;
  /** Host name (or the scheme for browser pages such as chrome://). */
  domain: string;
  provider: TabProvider;
  /** The active tab of its window. */
  active: boolean;
  /** The page is an existing conversation on a supported provider (not a new chat or a settings page). */
  conversation: boolean;
  /** Non-reversible conversation reference (`platform#hash`), for conversation pages. */
  ref?: string;
  mapping?: TabMapping;
  /** Another open tab shows the same conversation and is the one kept for it. */
  duplicateOf?: number;
  /** The session's remembered tab needs the owner (sign-in, CAPTCHA, another page). */
  attention?: SessionTabAttention;
}

/** A configured, enabled session with no open tab on its conversation. */
export interface MissingSession {
  projectId: string;
  projectName: string;
  sessionId: string;
  label: string;
  role: SessionRole;
  platform: LoopPlatform;
  hold?: SessionTabHold;
}

export interface TabInventory {
  tabs: InventoryTab[];
  missing: MissingSession[];
  /** Number of tabs that repeat a conversation another tab already shows. */
  duplicates: number;
}

export const MAX_TAB_TITLE = 200;

/** Control and bidi characters removed, whitespace collapsed, cut to {@link MAX_TAB_TITLE}. */
export function cleanTabTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...text];
  return chars.length <= MAX_TAB_TITLE ? text : `${chars.slice(0, MAX_TAB_TITLE - 1).join('')}…`;
}

export function domainOf(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname || u.protocol.replace(/:$/, '');
  } catch {
    return '';
  }
}

/** `platform:key` of a conversation URL, or undefined. */
export function conversationKey(url: string | undefined): string | undefined {
  const id = conversationIdentity(url);
  return id ? `${id.platform}:${id.key}` : undefined;
}

const roleOf = (s: { role?: SessionRole; sessionId: string }): SessionRole => s.role ?? (s.sessionId === 'coordinator' ? 'coordinator' : 'researcher');

interface IndexedSession {
  project: SessionTabProject;
  session: SessionTabProject['sessions'][number];
}

/** Sessions of active (enabled, not archived) projects, by conversation key. */
function sessionIndex(projects: readonly SessionTabProject[]): Map<string, IndexedSession[]> {
  const index = new Map<string, IndexedSession[]>();
  for (const project of projects) {
    if (!project.enabled || project.archived) continue;
    for (const session of project.sessions) {
      if (session.archived) continue;
      const k = conversationKey(session.url);
      if (k) index.set(k, [...(index.get(k) ?? []), { project, session }]);
    }
  }
  return index;
}

function mappingOf({ project, session }: IndexedSession, via: TabMapping['via']): TabMapping {
  return {
    projectId: project.id,
    projectName: project.name,
    sessionId: session.sessionId,
    label: session.label ?? session.sessionId,
    role: roleOf(session),
    platform: session.platform,
    enabled: project.enabled && session.enabled,
    ...(session.generation !== undefined && { generation: session.generation }),
    via,
  };
}

export interface InventoryInput {
  tabs: readonly BrowserTabLike[];
  projects: readonly SessionTabProject[];
  associations?: readonly SessionTabAssociation[];
}

/**
 * Every open tab, classified: provider, conversation or not, the configured
 * session it shows (by the remembered association first, else by conversation
 * identity when exactly one session uses that conversation), and duplicates
 * (several tabs on one conversation: the remembered tab, else the active one,
 * else the lowest id is kept). Also lists enabled sessions with no tab.
 */
export function buildTabInventory(input: InventoryInput): TabInventory {
  const index = sessionIndex(input.projects);
  const assocByTab = new Map<number, SessionTabAssociation>();
  for (const a of input.associations ?? []) if (a.tabId !== undefined) assocByTab.set(a.tabId, a);

  const tabs: InventoryTab[] = input.tabs.map((t) => {
    const key = conversationKey(t.url);
    const provider = providerOfUrl(t.url) ?? 'other';
    const row: InventoryTab = {
      tabId: t.id,
      ...(t.windowId !== undefined && { windowId: t.windowId }),
      title: cleanTabTitle(t.title),
      url: t.url,
      domain: domainOf(t.url),
      provider,
      active: t.active === true,
      conversation: !!key,
    };
    if (!key) return row;
    row.ref = conversationRef(t.url);
    const candidates = index.get(key) ?? [];
    const a = assocByTab.get(t.id);
    const remembered = a ? candidates.find((c) => c.project.id === a.projectId && c.session.sessionId === a.sessionId && a.ref === row.ref) : undefined;
    if (remembered) {
      row.mapping = mappingOf(remembered, 'association');
      if (a?.state === 'needs_attention' && a.attention) row.attention = a.attention;
    } else if (candidates.length === 1) {
      row.mapping = mappingOf(candidates[0]!, 'conversation');
    }
    return row;
  });

  // Duplicates: one tab is kept per conversation.
  const byKey = new Map<string, InventoryTab[]>();
  for (const row of tabs) {
    const k = row.conversation ? conversationKey(row.url) : undefined;
    if (k) byKey.set(k, [...(byKey.get(k) ?? []), row]);
  }
  let duplicates = 0;
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    const keep = group.find((r) => r.mapping?.via === 'association') ?? group.find((r) => r.active) ?? [...group].sort((a, b) => a.tabId - b.tabId)[0]!;
    for (const r of group) {
      if (r === keep) continue;
      r.duplicateOf = keep.tabId;
      duplicates++;
    }
  }

  const shown = new Set(tabs.filter((t) => t.mapping && t.duplicateOf === undefined).map((t) => associationKey(t.mapping!.projectId, t.mapping!.sessionId)));
  const missing: MissingSession[] = [];
  for (const project of input.projects) {
    if (!project.enabled || project.archived) continue;
    for (const s of project.sessions) {
      if (!s.enabled || s.archived || shown.has(associationKey(project.id, s.sessionId))) continue;
      missing.push({ projectId: project.id, projectName: project.name, sessionId: s.sessionId, label: s.label ?? s.sessionId, role: roleOf(s), platform: s.platform, ...(s.hold && { hold: s.hold }) });
    }
  }
  return { tabs, missing, duplicates };
}

/* ------------------------------------------------------------------ */
/* Selection and grouping                                              */
/* ------------------------------------------------------------------ */

export type TabSelector =
  | { kind: 'all' }
  | { kind: 'project'; projectId: string }
  | { kind: 'provider'; provider: TabProvider }
  | { kind: 'role'; role: SessionRole }
  | { kind: 'unassigned' }
  | { kind: 'duplicates' };

/** The tab ids a selector picks, in inventory order. */
export function selectTabs(tabs: readonly InventoryTab[], sel: TabSelector): number[] {
  const pick = (t: InventoryTab): boolean => {
    switch (sel.kind) {
      case 'all':
        return true;
      case 'project':
        return t.mapping?.projectId === sel.projectId;
      case 'provider':
        return t.provider === sel.provider;
      case 'role':
        return t.mapping?.role === sel.role;
      case 'unassigned':
        return !t.mapping;
      case 'duplicates':
        return t.duplicateOf !== undefined;
    }
  };
  return tabs.filter(pick).map((t) => t.tabId);
}

export interface TabGroupView {
  /** null: tabs that show no configured session. */
  projectId: string | null;
  projectName: string;
  tabs: InventoryTab[];
  missing: MissingSession[];
}

/** Tabs grouped by project, in the configured project order, then the unassigned tabs. Projects with only missing sessions are listed too. */
export function groupTabsByProject(inv: TabInventory, projects: readonly Pick<SessionTabProject, 'id' | 'name'>[]): TabGroupView[] {
  const groups: TabGroupView[] = [];
  for (const p of projects) {
    const tabs = inv.tabs.filter((t) => t.mapping?.projectId === p.id);
    const missing = inv.missing.filter((m) => m.projectId === p.id);
    if (tabs.length || missing.length) groups.push({ projectId: p.id, projectName: p.name, tabs, missing });
  }
  const rest = inv.tabs.filter((t) => !t.mapping);
  if (rest.length) groups.push({ projectId: null, projectName: 'Other tabs', tabs: rest, missing: [] });
  return groups;
}

/* ------------------------------------------------------------------ */
/* Restart: re-binding remembered sessions to the tabs Chrome restored  */
/* ------------------------------------------------------------------ */

export interface RebindAction {
  projectId: string;
  sessionId: string;
  tabId: number;
}

/**
 * After a browser restart every tab id changes. An association whose tab is
 * gone (or shows something else) is bound again to the one open tab that shows
 * its configured conversation. Nothing is bound when several tabs show it
 * (ambiguous), when the tab already belongs to another session, or when the
 * session's conversation changed since (reconcile handles that). Pure.
 */
export function planRebind(input: { associations: readonly SessionTabAssociation[]; tabs: readonly BrowserTabLike[]; projects: readonly SessionTabProject[] }): RebindAction[] {
  const live = new Map(input.tabs.map((t) => [t.id, t]));
  const taken = new Set<number>();
  for (const a of input.associations) {
    if (a.tabId === undefined) continue;
    const t = live.get(a.tabId);
    if (t && conversationRef(t.url) === a.ref) taken.add(a.tabId);
  }
  const out: RebindAction[] = [];
  for (const a of input.associations) {
    const current = a.tabId !== undefined ? live.get(a.tabId) : undefined;
    if (current && conversationRef(current.url) === a.ref) continue;
    const session = input.projects.find((p) => p.id === a.projectId)?.sessions.find((s) => s.sessionId === a.sessionId);
    if (!session || conversationRef(session.url) !== a.ref) continue;
    const key = conversationKey(session.url);
    const matches = input.tabs.filter((t) => key !== undefined && conversationKey(t.url) === key);
    if (matches.length !== 1 || taken.has(matches[0]!.id)) continue;
    taken.add(matches[0]!.id);
    out.push({ projectId: a.projectId, sessionId: a.sessionId, tabId: matches[0]!.id });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Importing several conversation links                                */
/* ------------------------------------------------------------------ */

export type ImportStatus = 'open' | 'already_open' | 'duplicate_in_list' | 'not_conversation' | 'invalid';

export interface ImportRow {
  /** 1-based position in the pasted list. */
  line: number;
  status: ImportStatus;
  platform?: LoopPlatform;
  /** Normalised conversation URL (fragment removed). Background and the owner's own page only. */
  url?: string;
  ref?: string;
  /** already_open: the tab that shows it (focused, never duplicated). */
  tabId?: number;
  /** The configured session that uses this conversation, if any (display only). */
  session?: { projectId: string; projectName: string; sessionId: string; label: string };
}

export interface ImportPlan {
  rows: ImportRow[];
  /** Rows with status `open`: each would get one new background tab. */
  newTabs: number;
  /** More entries than {@link MAX_IMPORT_LINKS}: the rest were ignored. */
  truncated: boolean;
}

export const MAX_IMPORT_LINKS = 50;
const MAX_IMPORT_CHARS = 100_000;

/**
 * Parses a pasted list of conversation links (one per line, or separated by
 * spaces or commas): each is validated as an existing conversation on a
 * supported provider, normalised, de-duplicated within the list and against
 * open tabs. Nothing is opened here; the owner reviews the plan first.
 */
export function parseConversationImport(text: string, ctx: { tabs: readonly BrowserTabLike[]; projects: readonly SessionTabProject[] }): ImportPlan {
  const tokens = String(text ?? '')
    .slice(0, MAX_IMPORT_CHARS)
    .split(/[\s,]+/)
    .map((t) => t.trim().replace(/^<|>$/g, ''))
    .filter(Boolean);
  const truncated = tokens.length > MAX_IMPORT_LINKS;
  const index = sessionIndex(ctx.projects);
  const seen = new Set<string>();
  const rows: ImportRow[] = tokens.slice(0, MAX_IMPORT_LINKS).map((raw, i) => {
    const line = i + 1;
    const id = conversationIdentity(raw);
    if (!id) return { line, status: providerOfUrl(raw) ? 'not_conversation' : 'invalid' };
    const checked = checkLoopConversationUrl(id.platform, raw);
    if (!('url' in checked)) return { line, status: 'invalid' };
    const key = `${id.platform}:${id.key}`;
    const base: ImportRow = { line, status: 'open', platform: id.platform, url: checked.url, ref: conversationRef(checked.url) };
    const configured = index.get(key);
    if (configured?.length === 1) {
      const { project, session } = configured[0]!;
      base.session = { projectId: project.id, projectName: project.name, sessionId: session.sessionId, label: session.label ?? session.sessionId };
    }
    if (seen.has(key)) return { ...base, status: 'duplicate_in_list' };
    seen.add(key);
    const open = ctx.tabs.find((t) => conversationKey(t.url) === key);
    if (open) return { ...base, status: 'already_open', tabId: open.id };
    return base;
  });
  return { rows, newTabs: rows.filter((r) => r.status === 'open').length, truncated };
}

/* ------------------------------------------------------------------ */
/* Selected-tab execution targets                                       */
/* ------------------------------------------------------------------ */

export type TabRunRefusal = 'not_open' | 'unassigned' | 'disabled';

export interface TabRunTargets {
  /** Projects behind the selected tabs, with the sessions selected in each. */
  projects: { projectId: string; sessionIds: string[] }[];
  refused: { tabId: number; reason: TabRunRefusal }[];
}

/**
 * Which configured projects and sessions the selected tabs stand for. Only
 * tabs that show a configured, enabled session count; every other tab is
 * refused with a reason. Execution itself goes through the loop's own start
 * gate and commands, never through the tab.
 */
export function tabRunTargets(inv: TabInventory, tabIds: readonly number[]): TabRunTargets {
  const byId = new Map(inv.tabs.map((t) => [t.tabId, t]));
  const projects = new Map<string, Set<string>>();
  const refused: TabRunTargets['refused'] = [];
  for (const id of new Set(tabIds)) {
    const t = byId.get(id);
    if (!t) refused.push({ tabId: id, reason: 'not_open' });
    else if (!t.mapping) refused.push({ tabId: id, reason: 'unassigned' });
    else if (!t.mapping.enabled) refused.push({ tabId: id, reason: 'disabled' });
    else projects.set(t.mapping.projectId, (projects.get(t.mapping.projectId) ?? new Set()).add(t.mapping.sessionId));
  }
  return { projects: [...projects].map(([projectId, s]) => ({ projectId, sessionIds: [...s] })), refused };
}

/* ------------------------------------------------------------------ */
/* Research status per session (from the loop's durable records)        */
/* ------------------------------------------------------------------ */

export type TabResearchStatus = ResearcherStatus | 'needs_owner' | 'paused';

export interface SessionResearchView {
  sessionId: string;
  status: TabResearchStatus;
  /** Assignments sent or waiting to be sent to this session in the current round. */
  activeAssignments: number;
  /** Owner-facing, never a URL. */
  problem?: string;
}

export interface ProjectResearchView {
  projectId: string;
  loopStatus: LoopProjectDetail['project']['status'];
  sessions: SessionResearchView[];
  /** Things waiting for the owner's decision (owner-facing text, never a URL): the control centre's pending approvals. */
  pendingConfirmations: string[];
  /** Sessions the loop holds or the owner paused, and why. */
  blocked: { sessionId: string; reason: string }[];
  activeAssignments: number;
}

const ACTIVE_TURN: readonly ChatTurn['state'][] = ['pending', 'submitting', 'submitted'];

const sessionOfTurn = (t: ChatTurn) => t.researcherId ?? t.session;

/** The coordinator (and any session the overview does not list) from its latest turn. */
function turnStatus(last: ChatTurn | undefined): Pick<SessionResearchView, 'status' | 'problem'> {
  if (!last) return { status: 'idle' };
  switch (last.state) {
    case 'pending':
      return { status: 'assigned' };
    case 'submitting':
    case 'submitted':
      return { status: 'writing' };
    case 'replied':
      return { status: 'replied' };
    case 'blocked':
      return { status: 'blocked', problem: 'The conversation needs the owner (sign-in, CAPTCHA or another page).' };
    default:
      return { status: 'needs_owner', problem: last.state === 'uncertain' ? 'A message may already have been sent: confirm before it is sent again.' : `The last message ${last.state.replace(/_/g, ' ')}.` };
  }
}

/**
 * Per-session research status for the tab control centre, derived only from
 * the loop's stored records (the same after a restart). Researchers use the
 * control centre's own derivation (./overview.ts deriveResearchers) and
 * pending confirmations its pendingApprovals; this adds the owner's
 * per-session pause, the loop's attention holds and the coordinator.
 * `sessionIds` are the planner's session ids: `coordinator`, `perplexity`,
 * `gemini` for an unlinked loop, stable researcher ids for a pool.
 */
export function projectResearchView(d: LoopProjectDetail, sessionIds: readonly string[], opts: { now?: number; pool?: RegistryProject; ctx?: OverviewContext } = {}): ProjectResearchView {
  const p = d.project;
  const round = p.currentRoundId;
  const paused = new Set(Object.keys(p.sessionPauses ?? {}));
  const held = new Map<string, string>();
  for (const h of p.attentionHold?.sessions ?? []) held.set(h.researcherId ?? h.session, h.kind.replace(/_/g, ' '));
  const researchers = new Map(deriveResearchers(d, opts.now ?? 0, opts.pool, opts.ctx).map((r) => [r.id, r]));
  const sessions = sessionIds.map((sessionId): SessionResearchView => {
    const turns = d.turns.filter((t) => sessionOfTurn(t) === sessionId).sort((a, b) => a.updatedAt - b.updatedAt);
    const activeAssignments = turns.filter((t) => t.kind === 'research' && ACTIVE_TURN.includes(t.state) && (!round || t.roundId === round)).length;
    const view = { sessionId, activeAssignments };
    if (paused.has(sessionId)) return { ...view, status: 'paused', problem: 'Paused by the owner: nothing new is typed into it.' };
    if (held.has(sessionId)) return { ...view, status: 'blocked', problem: `Held by the loop: ${held.get(sessionId)}.` };
    const last = turns.at(-1);
    if (last?.state === 'uncertain') return { ...view, ...turnStatus(last) };
    const r = researchers.get(sessionId);
    if (r && r.status !== 'idle') return { ...view, status: r.status, ...(r.problem && { problem: r.problem }) };
    return { ...view, ...turnStatus(last) };
  });
  const pendingConfirmations = pendingApprovals(d).map((a) => a.label);
  const blocked = sessions.filter((s) => s.status === 'blocked' || s.status === 'paused').map((s) => ({ sessionId: s.sessionId, reason: s.problem ?? s.status }));
  return { projectId: p.id, loopStatus: p.status, sessions, pendingConfirmations, blocked, activeAssignments: sessions.reduce((n, s) => n + s.activeAssignments, 0) };
}

/* ------------------------------------------------------------------ */
/* Views sent to the tab control centre (extension pages only)          */
/* ------------------------------------------------------------------ */

/** A session a tab can be assigned to (no URL). `new` adds a researcher to a pool. */
export interface AssignTarget {
  sessionId: string;
  label: string;
  role: SessionRole;
  platform: LoopPlatform;
  enabled: boolean;
}

export interface TabCentreProject {
  id: string;
  name: string;
  loopStatus: LoopProjectDetail['project']['status'];
  /** Linked to a researcher pool (registry); assignments then go through the pool's compare-and-set save. */
  linked: boolean;
  /** Pool revision the owner saw (compare-and-set on assignment). */
  revision?: number;
  archived: boolean;
  sessions: AssignTarget[];
  research: ProjectResearchView;
  /** Whether "Start" may be offered (the existing authorized start gate). */
  gate: { allowed: boolean; reasons: string[] };
}

export interface TabCentreView {
  inventory: TabInventory;
  projects: TabCentreProject[];
  /** The bulk threshold above which the owner confirms (SESSION_TAB_CONFIRM_ABOVE). */
  confirmAbove: number;
}

/** What a selected-tab or per-project run did, per project. */
export interface TabRunResult {
  results: { projectId: string; ok: boolean; status?: LoopProjectDetail['project']['status']; sessions?: string[]; error?: string }[];
  refused: TabRunTargets['refused'];
  /** Above the threshold and not confirmed: nothing was done. */
  needsConfirmation?: boolean;
}

/** The import plan as the UI sees it: refs and statuses, no URLs echoed back. */
export type ImportPlanView = Omit<ImportPlan, 'rows'> & { rows: Omit<ImportRow, 'url'>[] };
export const importPlanView = (plan: ImportPlan): ImportPlanView => ({ ...plan, rows: plan.rows.map(({ url: _url, ...r }) => r) });
