/**
 * Session tabs (#66): opens configured research conversations in browser tabs,
 * remembers which tab shows which session (locally), restores closed tabs and
 * notices sign-in pages, CAPTCHAs and unexpected navigation.
 *
 * Opening a tab is navigation only. Nothing here types into a page, sends a
 * prompt, records a chat turn, takes a dispatch slot or starts a loop: the only
 * page read is an optional inspection for a sign-in or CAPTCHA blocker.
 */
import type { TabsPort } from '../../browser/tabs/TabManager';
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import type { ChatInspection } from '../../shared/types/messages';
import { AgentError } from '../../shared/types/results';
import { providerOfUrl, sameConversation } from './identity';
import { buildTabInventory, conversationKey, parseConversationImport, planRebind, type ImportPlan, type TabInventory } from './tabInventory';
import { conversationRef } from './isolation';
import {
  DEFAULT_SESSION_TAB_LIMITS,
  DEFAULT_SESSION_TAB_PREFERENCES,
  MAX_PREVIOUS_TABS,
  associationKey,
  normalizeSessionTabPreferences,
  planOpenSessions,
  sessionGroupTitle,
  shouldOpenOnSave,
  type ConfiguredSessionTab,
  type OpenSessionsPlan,
  type PreviousSessionTab,
  type SessionTabAssociation,
  type SessionTabAttention,
  type SessionTabLimits,
  type SessionTabPreferences,
  type SessionTabProject,
  type SessionTabScope,
  type SessionTabTrigger,
} from './SessionTabPlan';
import { LOOP_AGENTS, SESSION_LABEL, SESSION_PLATFORM, type LoopPlatform, type LoopProject, type LoopSessionKey } from './types';

/** Optional tab grouping (chrome.tabs.group); the group title uses chrome.tabGroups ("tabGroups" permission) and is skipped when that API is absent. */
export interface TabGroupsPort {
  group(tabIds: number[], groupId?: number): Promise<number>;
  title?(groupId: number, title: string): Promise<void>;
  /** Whether a tab group still exists (chrome.tabGroups.get). Without it, a group that keeps refusing tabs is treated as gone. */
  exists?(groupId: number): Promise<boolean>;
}

/** Attempts to add tabs to a project's remembered group before deciding it is gone (#196: Chrome can refuse a tab edit for a moment). */
export const GROUP_JOIN_ATTEMPTS = 3;
const GROUP_RETRY_MS = 250;

export interface SessionTabServiceDeps {
  tabs: Pick<TabsPort, 'get' | 'list' | 'open' | 'close' | 'activate'>;
  /** Waits for a tab to finish loading and returns where it landed. */
  waitForLoad(tabId: number, timeoutMs: number): Promise<{ url: string }>;
  /** Domain policy check, again at execution time. */
  isAllowed(url: string): Promise<boolean>;
  /** Read-only page check for sign-in or CAPTCHA (never types or clicks). */
  inspect?(tabId: number, platform: LoopPlatform): Promise<Pick<ChatInspection, 'blocker'>>;
  groups?: TabGroupsPort;
  /** chrome.storage.local in the extension: preferences and tab associations never leave the device. */
  store: KeyValueArea;
  /** Every configured project, mapped to the generic session list. */
  listProjects(): Promise<SessionTabProject[]>;
  now?: () => number;
  loadTimeoutMs?: number;
  limits?: Partial<SessionTabLimits>;
  /** Pause between grouping retries (tests pass an immediate one). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Called when a session tab that was open on its conversation starts to need
   * attention (sign-in, CAPTCHA or another page), so a running loop can stop
   * typing into it (#66, see ResearchLoopEngine.sessionNeedsAttention). Never
   * called for tabs that were already in that state.
   */
  onAttention?(projectId: string, sessionId: string, attention: SessionTabAttention): void;
}

export interface SessionTabStatus {
  projectId: string;
  sessionId: string;
  ref: string;
  tabId?: number;
  owned: boolean;
  state: SessionTabAssociation['state'];
  attention?: SessionTabAttention;
  /** Registry-linked coordinator: the generation the tab is for. */
  generation?: number;
  /** Tabs still remembered for earlier coordinator generations (closed only by an explicit owner close). */
  previousTabs?: number;
  updatedAt: number;
}

export interface OpenSessionsOptions {
  trigger?: SessionTabTrigger;
  forceNewTab?: boolean;
  includeDisabled?: boolean;
  /** The owner confirmed the preview of a large batch. */
  confirmed?: boolean;
  /** Save trigger only: keep a warning for the dashboard (the save's own response does not show it). */
  recordNotice?: boolean;
}

export interface OpenSessionsResult {
  plan: OpenSessionsPlan;
  /** Nothing was opened: the plan was refused, or a large batch is waiting for confirmation. */
  executed: boolean;
  opened: number;
  reused: number;
  needsAttention: number;
  failed: number;
  /** For the owner; never contains a URL. */
  warning?: string;
}

/** A warning from an automatic open (restore, a pool save) that nobody saw in a response. Never a URL. */
export interface SessionTabNotice {
  text: string;
  trigger: Exclude<SessionTabTrigger, 'user'>;
  at: number;
}

interface Stored {
  prefs?: unknown;
  associations?: Record<string, SessionTabAssociation>;
  groups?: Record<string, number>;
  notices?: Record<string, SessionTabNotice>;
}

const STORE_KEY = 'loop.sessionTabs';
const ATTENTION_TEXT: Record<SessionTabAttention, string> = {
  login: 'sign-in required',
  captcha: 'CAPTCHA shown',
  unexpected_navigation: 'the page left the conversation',
  blocked_by_policy: 'blocked by the domain policy',
  load_failed: 'the page did not load',
};

export class SessionTabService {
  private chain: Promise<unknown> = Promise.resolve();
  /** Per-project grouping chains (#196): one project's group is looked up and created by one caller at a time. */
  private readonly groupChains = new Map<string, Promise<unknown>>();
  private readonly now: () => number;

  constructor(private readonly d: SessionTabServiceDeps) {
    this.now = d.now ?? Date.now;
  }

  /* ----------------------------- storage ----------------------------- */

  private async load(): Promise<Required<Stored>> {
    const raw = ((await this.d.store.get(STORE_KEY))[STORE_KEY] ?? {}) as Stored;
    return { prefs: raw.prefs ?? {}, associations: { ...raw.associations }, groups: { ...raw.groups }, notices: { ...raw.notices } };
  }

  private async write(s: Required<Stored>): Promise<void> {
    await this.d.store.set({ [STORE_KEY]: s });
  }

  /** Serialises every read-modify-write of the stored state. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async preferences(): Promise<SessionTabPreferences> {
    return normalizeSessionTabPreferences((await this.load()).prefs);
  }

  setPreferences(patch: Partial<SessionTabPreferences>): Promise<SessionTabPreferences> {
    return this.serial(async () => {
      const s = await this.load();
      const next = normalizeSessionTabPreferences(patch, normalizeSessionTabPreferences(s.prefs));
      s.prefs = next;
      await this.write(s);
      return next;
    });
  }

  async status(projectId?: string): Promise<SessionTabStatus[]> {
    const s = await this.load();
    return Object.values(s.associations)
      .filter((a) => !projectId || a.projectId === projectId)
      .map(({ projectId: p, sessionId, ref, tabId, owned, state, attention, generation, previous, updatedAt }) => ({
        projectId: p,
        sessionId,
        ref,
        ...(tabId !== undefined && { tabId }),
        owned,
        state,
        ...(attention && { attention }),
        ...(generation !== undefined && { generation }),
        ...(previous?.length && { previousTabs: previous.length }),
        updatedAt,
      }));
  }

  /** The last automatic-open warning for a project (a large restore or pool-save batch waiting for the owner), if any. */
  async notice(projectId: string): Promise<SessionTabNotice | undefined> {
    return (await this.load()).notices[projectId];
  }

  /** The configured projects as the planner sees them (registry pools included). No URLs leave the background. */
  projects(): Promise<SessionTabProject[]> {
    return this.d.listProjects();
  }

  /* ----------------------------- planning ----------------------------- */

  async preview(scope: SessionTabScope, opts: OpenSessionsOptions = {}): Promise<OpenSessionsPlan> {
    const [projects, s, tabs] = await Promise.all([this.d.listProjects(), this.load(), this.d.tabs.list()]);
    return planOpenSessions({
      projects,
      scope,
      existingTabs: tabs.map((t) => ({ id: t.id, url: t.url })),
      associations: Object.values(s.associations),
      preferences: normalizeSessionTabPreferences(s.prefs),
      trigger: opts.trigger ?? 'user',
      ...(opts.forceNewTab !== undefined && { forceNewTab: opts.forceNewTab }),
      ...(opts.includeDisabled !== undefined && { includeDisabled: opts.includeDisabled }),
      ...(this.d.limits && { limits: this.d.limits }),
    });
  }

  /* ----------------------------- execution ----------------------------- */

  /** Opens (or reuses) the sessions in scope. Large batches wait for `confirmed`; automatic triggers never confirm themselves. */
  open(scope: SessionTabScope, opts: OpenSessionsOptions = {}): Promise<OpenSessionsResult> {
    return this.serial(async () => {
      const result = await this.openLocked(scope, opts);
      if (opts.trigger === 'restore' || (opts.trigger === 'save' && opts.recordNotice)) await this.recordNotice(scope, opts.trigger, result);
      else if ((opts.trigger ?? 'user') === 'user' && result.executed && scope.kind !== 'session') await this.recordNotice(scope, 'save', undefined);
      return result;
    });
  }

  /**
   * Keeps the warning of an automatic open for the projects it held back, so
   * the dashboard can show it; clears it once a later open of those projects
   * went through. Nothing here opens a tab.
   */
  private async recordNotice(scope: SessionTabScope, trigger: SessionTabNotice['trigger'], result: OpenSessionsResult | undefined): Promise<void> {
    const s = await this.load();
    const inScope = (id: string) => scope.kind === 'all' || scope.projectId === id;
    const held = result && !result.executed && result.warning ? new Set(result.plan.preview.filter((r) => r.action === 'open' || r.action === 'reject').map((r) => r.projectId)) : new Set<string>();
    let changed = false;
    for (const id of Object.keys(s.notices)) {
      if (inScope(id) && !held.has(id)) {
        delete s.notices[id];
        changed = true;
      }
    }
    for (const id of held) {
      s.notices[id] = { text: result!.warning!, trigger, at: this.now() };
      changed = true;
    }
    if (changed) await this.write(s);
  }

  private async openLocked(scope: SessionTabScope, opts: OpenSessionsOptions): Promise<OpenSessionsResult> {
    const trigger = opts.trigger ?? 'user';
    await this.reconcileLocked();
    const plan = await this.preview(scope, opts);
    const result: OpenSessionsResult = { plan, executed: false, opened: 0, reused: 0, needsAttention: 0, failed: 0 };
    if (!plan.ok) return { ...result, warning: plan.reason ?? 'The sessions could not be opened.' };
    if (plan.requiresConfirmation && !(trigger === 'user' && opts.confirmed === true)) {
      return { ...result, warning: `${plan.newTabs} new tabs would be opened. Review the preview and confirm from the dashboard.` };
    }
    const projects = await this.d.listProjects();
    const sessionOf = (projectId: string, sessionId: string) => projects.find((p) => p.id === projectId)?.sessions.find((x) => x.sessionId === sessionId);
    const s = await this.load();
    const newByProject = new Map<string, number[]>();
    for (const action of plan.actions) {
      const session = sessionOf(action.projectId, action.sessionId);
      if (!session) continue;
      const key = associationKey(action.projectId, action.sessionId);
      const prev = s.associations[key];
      const ref = conversationRef(session.url);
      if (action.kind === 'reuse') {
        const tab = await this.d.tabs.get(action.tabId).catch(() => undefined);
        if (!tab || !sameConversation(tab.url, session.url)) {
          result.failed++;
          continue;
        }
        s.associations[key] = { ...carried(prev, session), projectId: action.projectId, sessionId: action.sessionId, ref, tabId: tab.id, owned: prev?.tabId === tab.id && prev.ref === ref ? prev.owned : false, state: 'open', updatedAt: this.now() };
        if (action.focus) await this.d.tabs.activate(tab.id).catch(() => undefined);
        result.reused++;
        continue;
      }
      const assoc: SessionTabAssociation = { ...carried(prev, session), ...(await this.openOne(session, action.url, action.active, ref)) };
      s.associations[key] = assoc;
      if (assoc.state === 'needs_attention') result.needsAttention++;
      else if (assoc.tabId === undefined) result.failed++;
      else result.opened++;
      if (assoc.tabId !== undefined && action.group) newByProject.set(action.group, [...(newByProject.get(action.group) ?? []), assoc.tabId]);
      // Persist after every tab, so a crash mid-batch keeps the tabs already opened.
      await this.write(s);
    }
    if (this.d.groups) {
      for (const [projectId, tabIds] of newByProject) {
        try {
          const gid = await this.groupForProject(projectId, tabIds);
          if (gid === undefined) continue;
          s.groups[projectId] = gid;
          await this.d.groups.title?.(gid, sessionGroupTitle(plan.groups[projectId])).catch(() => undefined);
        } catch {
          // Grouping is cosmetic; the tabs are open either way.
        }
      }
    }
    await this.write(s);
    result.executed = true;
    const problems = result.needsAttention + result.failed;
    if (problems) result.warning = `${problems} session tab(s) need attention (sign-in, CAPTCHA, policy or an unexpected page). Nothing was sent.`;
    if (plan.notice) result.warning = [result.warning, plan.notice].filter(Boolean).join(' ');
    return result;
  }

  /**
   * Puts a project's new tabs into its one tab group (#196). Look-up and
   * creation run on a per-project chain, and the remembered group id is read
   * from storage inside it, so two opens for one project can never both find
   * no group and each create one. A remembered group that refuses the tabs is
   * retried (Chrome refuses tab edits for a moment, e.g. during a drag); a new
   * group is created only once the old one is known to be gone. Returns the
   * group id, or undefined when the tabs stay ungrouped (never a second group).
   */
  private groupForProject(projectId: string, tabIds: number[]): Promise<number | undefined> {
    const g = this.d.groups!;
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const run = async (): Promise<number | undefined> => {
      const existing = (await this.load()).groups[projectId];
      if (existing !== undefined) {
        for (let i = 0; i < GROUP_JOIN_ATTEMPTS; i++) {
          try {
            return await g.group(tabIds, existing);
          } catch {
            const alive = g.exists ? await g.exists(existing).catch(() => true) : true;
            if (!alive) break;
            if (i < GROUP_JOIN_ATTEMPTS - 1) await sleep(GROUP_RETRY_MS * (i + 1));
            else if (g.exists) return undefined;
          }
        }
      }
      const created = await g.group(tabIds);
      // Recorded right away, inside the chain, so the next caller for this project joins it.
      const stored = await this.load();
      stored.groups[projectId] = created;
      await this.write(stored);
      return created;
    };
    const prev = this.groupChains.get(projectId) ?? Promise.resolve();
    const next = prev.then(run, run);
    this.groupChains.set(projectId, next.catch(() => undefined));
    return next;
  }

  private async openOne(session: ConfiguredSessionTab, url: string, active: boolean, ref: string): Promise<SessionTabAssociation> {
    const base = { projectId: session.projectId, sessionId: session.sessionId, ref, updatedAt: this.now() };
    if (!(await this.d.isAllowed(url).catch(() => false))) return { ...base, owned: false, state: 'needs_attention', attention: 'blocked_by_policy' };
    const tab = await this.d.tabs.open(url, active, { makeWorking: false }).catch(() => undefined);
    if (!tab) return { ...base, owned: false, state: 'needs_attention', attention: 'load_failed' };
    const owned = { ...base, tabId: tab.id, owned: true };
    const loaded = await this.d.waitForLoad(tab.id, this.d.loadTimeoutMs ?? 45_000).catch(() => undefined);
    if (!loaded) return { ...owned, state: 'needs_attention', attention: 'load_failed' };
    if (!sameConversation(loaded.url, url)) return { ...owned, state: 'needs_attention', attention: blockerFromUrl(loaded.url) ?? 'unexpected_navigation' };
    const blocker = this.d.inspect ? (await this.d.inspect(tab.id, session.platform).catch(() => undefined))?.blocker : undefined;
    if (blocker?.kind === 'login' || blocker?.kind === 'captcha') return { ...owned, state: 'needs_attention', attention: blocker.kind };
    return { ...owned, state: 'open' };
  }

  /**
   * Closes the tabs the extension opened for these sessions and still showing
   * them, including tabs it opened for an earlier coordinator generation that
   * still show that generation. Other tabs are never closed. This is the only
   * path that closes a tab, and only an explicit owner request reaches it.
   */
  close(projectId: string, sessionId?: string): Promise<{ closed: number; kept: number }> {
    return this.serial(async () => {
      const [s, projects] = await Promise.all([this.load(), this.d.listProjects()]);
      let closed = 0;
      let kept = 0;
      for (const [key, a] of Object.entries(s.associations)) {
        if (a.projectId !== projectId || (sessionId && a.sessionId !== sessionId)) continue;
        if (a.previous?.length) {
          for (const old of a.previous) {
            const tab = await this.d.tabs.get(old.tabId).catch(() => undefined);
            if (old.owned && tab && conversationRef(tab.url) === old.ref) {
              await this.d.tabs.close(tab.id).catch(() => undefined);
              closed++;
            } else if (tab) {
              kept++;
            }
          }
          s.associations[key] = { ...a };
          delete s.associations[key].previous;
        }
        if (a.tabId === undefined) continue;
        const url = projects.find((p) => p.id === a.projectId)?.sessions.find((x) => x.sessionId === a.sessionId)?.url;
        const tab = await this.d.tabs.get(a.tabId).catch(() => undefined);
        if (a.owned && tab && url && sameConversation(tab.url, url)) {
          await this.d.tabs.close(tab.id).catch(() => undefined);
          closed++;
        } else if (tab) {
          kept++;
        }
        s.associations[key] = { ...s.associations[key]!, state: 'missing', owned: false, updatedAt: this.now() };
        delete s.associations[key].tabId;
        delete s.associations[key].attention;
      }
      await this.write(s);
      return { closed, kept };
    });
  }

  /* ----------------------------- lifecycle ----------------------------- */

  /**
   * Drops associations of removed sessions and marks a session whose
   * conversation changed (an authorized coordinator rollover, an edited link)
   * as missing: the old tab is left open and no longer counted as the session's.
   */
  reconcile(): Promise<void> {
    return this.serial(() => this.reconcileLocked());
  }

  private async reconcileLocked(): Promise<void> {
    const [s, projects] = await Promise.all([this.load(), this.d.listProjects()]);
    let changed = false;
    let openTabs: { id: number; url: string }[] | undefined;
    // undefined when the tab list cannot be read: then no association is judged stale.
    let liveIds: Set<number> | undefined | null = null;
    for (const [key, a] of Object.entries(s.associations)) {
      const session = projects.find((p) => p.id === a.projectId)?.sessions.find((x) => x.sessionId === a.sessionId);
      if (!session) {
        delete s.associations[key];
        changed = true;
        continue;
      }
      const ref = conversationRef(session.url);
      if (ref === a.ref) {
        if (a.tabId === undefined) continue;
        // The remembered tab is gone without an onRemoved event (a browser restart, or the service
        // worker was asleep): the session is missing, so the dashboard and the start gate never count
        // a tab that does not exist. Restore (or an owner open) brings it back.
        if (liveIds === null) liveIds = await this.d.tabs.list().then((l) => new Set(l.map((t) => t.id)), () => undefined);
        if (!liveIds || liveIds.has(a.tabId)) continue;
        const next: SessionTabAssociation = { ...a, owned: false, state: a.state === 'needs_attention' ? a.state : 'missing', updatedAt: this.now() };
        delete next.tabId;
        s.associations[key] = next;
        changed = true;
        continue;
      }
      changed = true;
      if (session.generation === undefined) {
        // Unlinked projects: the association re-points and the old tab is simply forgotten.
        s.associations[key] = { projectId: a.projectId, sessionId: a.sessionId, ref, owned: false, state: 'missing', updatedAt: this.now() };
        continue;
      }
      // A registry coordinator rollover (#31) committed a new active generation: the association
      // moves to it. The archived generation's tab is remembered (never reopened or navigated) so an
      // explicit owner close can still close it if the extension opened it.
      const previous: PreviousSessionTab[] = [...(a.previous ?? [])];
      if (a.tabId !== undefined) previous.push({ ref: a.ref, tabId: a.tabId, owned: a.owned, ...(a.generation !== undefined && { generation: a.generation }) });
      // A tab already showing the new conversation (typically the one the owner created it in) is adopted, never owned.
      openTabs ??= (await this.d.tabs.list().catch(() => [])).map((t) => ({ id: t.id, url: t.url }));
      const matches = openTabs.filter((t) => sameConversation(t.url, session.url));
      const adopt = matches.length === 1 ? matches[0] : undefined;
      s.associations[key] = {
        projectId: a.projectId,
        sessionId: a.sessionId,
        ref,
        ...(adopt && { tabId: adopt.id }),
        owned: false,
        state: adopt ? 'open' : 'missing',
        generation: session.generation,
        ...(previous.length && { previous: previous.slice(-MAX_PREVIOUS_TABS) }),
        updatedAt: this.now(),
      };
    }
    if (changed) await this.write(s);
  }

  /** chrome.tabs.onRemoved: the session's tab is gone. */
  onTabRemoved(tabId: number): Promise<void> {
    return this.serial(async () => {
      const s = await this.load();
      let changed = false;
      for (const [key, a] of Object.entries(s.associations)) {
        if (a.previous?.some((x) => x.tabId === tabId)) {
          const previous = a.previous.filter((x) => x.tabId !== tabId);
          s.associations[key] = { ...a, ...(previous.length && { previous }) };
          if (!previous.length) delete s.associations[key].previous;
          changed = true;
        }
        if (a.tabId !== tabId) continue;
        const next: SessionTabAssociation = { ...s.associations[key]!, owned: false, state: 'missing', updatedAt: this.now() };
        delete next.tabId;
        delete next.attention;
        s.associations[key] = next;
        changed = true;
      }
      if (changed) await this.write(s);
    });
  }

  /** chrome.tabs.onUpdated with a URL: a session tab that left its conversation needs attention (the session is paused for opening). */
  onTabNavigated(tabId: number, url: string): Promise<void> {
    return this.serial(async () => {
      const s = await this.load();
      let changed = false;
      // An earlier generation's tab that leaves its conversation is no longer the extension's to close.
      for (const [key, a] of Object.entries(s.associations)) {
        if (!a.previous?.some((x) => x.tabId === tabId && x.ref !== conversationRef(url))) continue;
        const previous = a.previous.filter((x) => x.tabId !== tabId);
        s.associations[key] = { ...a, ...(previous.length && { previous }) };
        if (!previous.length) delete s.associations[key].previous;
        changed = true;
      }
      const hits = Object.entries(s.associations).filter(([, a]) => a.tabId === tabId);
      if (!hits.length) {
        if (changed) await this.write(s);
        return;
      }
      const projects = await this.d.listProjects();
      const noticed: [string, string, SessionTabAttention][] = [];
      for (const [key, a] of hits) {
        const configured = projects.find((p) => p.id === a.projectId)?.sessions.find((x) => x.sessionId === a.sessionId)?.url;
        if (configured && sameConversation(url, configured)) {
          if (a.state === 'needs_attention' && a.attention === 'unexpected_navigation') {
            const next: SessionTabAssociation = { ...a, state: 'open', updatedAt: this.now() };
            delete next.attention;
            s.associations[key] = next;
            changed = true;
          }
          continue;
        }
        const attention = blockerFromUrl(url) ?? 'unexpected_navigation';
        const became = a.state !== 'needs_attention' || a.attention !== attention;
        s.associations[key] = { ...a, state: 'needs_attention', attention, updatedAt: this.now() };
        changed = true;
        if (became) noticed.push([a.projectId, a.sessionId, attention]);
      }
      if (changed) await this.write(s);
      // After the state is stored: a running loop pauses before it types into this session (#66).
      for (const [projectId, sessionId, attention] of noticed) {
        try {
          this.d.onAttention?.(projectId, sessionId, attention);
        } catch {
          /* the loop re-checks the page before typing anyway */
        }
      }
    });
  }

  /* ----------------------------- tab control centre ----------------------------- */

  /**
   * Every open tab with the session it shows (./tabInventory.ts). Before it
   * is built, associations are reconciled and re-bound to the tabs Chrome
   * restored after a restart (tab ids change; conversations do not). Read and
   * bookkeeping only: no tab is opened, moved or closed.
   */
  inventory(): Promise<TabInventory> {
    return this.serial(async () => {
      await this.reconcileLocked();
      await this.rebindLocked();
      const [tabs, projects, s] = await Promise.all([this.d.tabs.list(), this.d.listProjects(), this.load()]);
      return buildTabInventory({ tabs, projects, associations: Object.values(s.associations) });
    });
  }

  /** Re-binds remembered sessions to the tabs that show their conversations (after a browser restart). Returns how many were re-bound. */
  rebind(): Promise<number> {
    return this.serial(async () => {
      await this.reconcileLocked();
      return this.rebindLocked();
    });
  }

  private async rebindLocked(): Promise<number> {
    const [s, tabs, projects] = await Promise.all([this.load(), this.d.tabs.list().catch(() => undefined), this.d.listProjects()]);
    if (!tabs) return 0;
    const actions = planRebind({ associations: Object.values(s.associations), tabs, projects });
    for (const a of actions) {
      const key = associationKey(a.projectId, a.sessionId);
      const prev = s.associations[key]!;
      // Adopted, never owned: a re-bound tab is not closed by the extension (its earlier tab id is gone).
      const next: SessionTabAssociation = { ...prev, tabId: a.tabId, owned: false, state: prev.state === 'needs_attention' && prev.attention !== 'unexpected_navigation' ? prev.state : 'open', updatedAt: this.now() };
      if (next.state === 'open') delete next.attention;
      s.associations[key] = next;
    }
    if (actions.length) await this.write(s);
    return actions.length;
  }

  /** Records that an existing tab shows a session (after the owner assigned it). Never navigates or owns it. */
  adopt(projectId: string, sessionId: string, tabId: number): Promise<boolean> {
    return this.serial(async () => {
      await this.reconcileLocked();
      const [s, projects, tab] = await Promise.all([this.load(), this.d.listProjects(), this.d.tabs.get(tabId).catch(() => undefined)]);
      const session = projects.find((p) => p.id === projectId)?.sessions.find((x) => x.sessionId === sessionId);
      if (!session || !tab || !sameConversation(tab.url, session.url)) return false;
      const key = associationKey(projectId, sessionId);
      s.associations[key] = { ...carried(s.associations[key], session), projectId, sessionId, ref: conversationRef(session.url), tabId, owned: false, state: 'open', updatedAt: this.now() };
      await this.write(s);
      return true;
    });
  }

  /**
   * Opens one supported provider page the owner typed or pasted (navigation
   * only). An existing conversation that a tab already shows is focused, never
   * opened twice. The domain policy is checked here, at execution time.
   */
  async openUrl(raw: string, opts: { active?: boolean } = {}): Promise<{ tabId: number; reused: boolean }> {
    const url = String(raw ?? '').trim();
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new AgentError('INVALID_ACTION', 'Paste a full link (https://…).');
    }
    if (!providerOfUrl(parsed.toString())) throw new AgentError('INVALID_ACTION', 'Only ChatGPT, Perplexity and Gemini pages can be opened from the tab control centre.');
    parsed.hash = '';
    const target = parsed.toString();
    if (conversationKey(target)) {
      const open = (await this.d.tabs.list()).filter((t) => sameConversation(t.url, target));
      if (open.length) {
        await this.d.tabs.activate(open[0]!.id);
        return { tabId: open[0]!.id, reused: true };
      }
    }
    if (!(await this.d.isAllowed(target).catch(() => false))) throw new AgentError('POLICY_BLOCKED', 'Blocked by your domain policy.');
    const tab = await this.d.tabs.open(target, opts.active !== false, { makeWorking: false });
    return { tabId: tab.id, reused: false };
  }

  /** The plan for a pasted list of conversation links (nothing is opened). */
  async previewImport(text: string): Promise<ImportPlan> {
    const [tabs, projects] = await Promise.all([this.d.tabs.list(), this.d.listProjects()]);
    return parseConversationImport(text, { tabs, projects });
  }

  /**
   * Opens the conversations of a pasted list in background tabs: one tab per
   * conversation, none for a conversation already open, and above the
   * confirmation threshold only after the owner confirmed the preview. Each
   * link is checked against the domain policy again before its tab opens.
   * Nothing is typed or sent.
   */
  importLinks(text: string, opts: { confirmed?: boolean } = {}): Promise<{ plan: ImportPlan; executed: boolean; opened: number; blocked: number; failed: number; warning?: string }> {
    return this.serial(async () => {
      const plan = await this.previewImport(text);
      const limits = { ...DEFAULT_SESSION_TAB_LIMITS, ...this.d.limits };
      const result = { plan, executed: false, opened: 0, blocked: 0, failed: 0 };
      if (plan.newTabs > limits.maxPerBatch) return { ...result, warning: `Opening ${plan.newTabs} tabs at once exceeds the limit of ${limits.maxPerBatch}.` };
      if (plan.newTabs > limits.confirmAbove && opts.confirmed !== true) return { ...result, warning: `${plan.newTabs} new tabs would be opened. Review the list and confirm.` };
      for (const row of plan.rows) {
        if (row.status !== 'open' || !row.url) continue;
        if (!(await this.d.isAllowed(row.url).catch(() => false))) {
          result.blocked++;
          continue;
        }
        const tab = await this.d.tabs.open(row.url, false, { makeWorking: false }).catch(() => undefined);
        if (tab) result.opened++;
        else result.failed++;
      }
      result.executed = true;
      const problems = [result.blocked && `${result.blocked} link(s) blocked by your domain policy`, result.failed && `${result.failed} tab(s) could not be opened`].filter(Boolean);
      return problems.length ? { ...result, warning: `${problems.join('; ')}. Nothing was sent.` } : result;
    });
  }

  /** Brings a tab to the front (owner click). */
  async focus(tabId: number): Promise<void> {
    await this.d.tabs.activate(tabId);
  }

  /**
   * Closes the selected tabs that repeat a conversation another open tab
   * already shows, after the owner confirmed. The tab kept for the
   * conversation, and every tab that is not such a duplicate, is never closed.
   */
  closeDuplicates(tabIds: readonly number[]): Promise<{ closed: number; kept: number }> {
    return this.serial(async () => {
      const [tabs, projects, s] = await Promise.all([this.d.tabs.list(), this.d.listProjects(), this.load()]);
      const inv = buildTabInventory({ tabs, projects, associations: Object.values(s.associations) });
      const wanted = new Set(tabIds);
      let closed = 0;
      let kept = 0;
      for (const t of inv.tabs) {
        if (!wanted.has(t.tabId)) continue;
        if (t.duplicateOf === undefined) {
          kept++;
          continue;
        }
        await this.d.tabs.close(t.tabId).then(
          () => closed++,
          () => kept++,
        );
      }
      return { closed, kept };
    });
  }

  /** After a restart: adopt tabs Chrome restored, then reopen missing ones if the owner enabled it. */
  async restore(): Promise<OpenSessionsResult> {
    return this.open({ kind: 'all' }, { trigger: 'restore' });
  }

  /** After a project's configuration was saved. Returns a warning for the owner, if any. */
  async afterSave(projectId: string, projectChoice: boolean | undefined, opts: { recordNotice?: boolean } = {}): Promise<string | undefined> {
    await this.reconcile();
    if (!shouldOpenOnSave(projectChoice, await this.preferences())) return undefined;
    return (await this.open({ kind: 'project', projectId }, { trigger: 'save', ...(opts.recordNotice && { recordNotice: true }) })).warning;
  }
}

/** Fields an association keeps across a reuse or a reopen: earlier-generation tabs and the generation. */
function carried(prev: SessionTabAssociation | undefined, session: ConfiguredSessionTab): Pick<SessionTabAssociation, 'previous' | 'generation'> {
  return { ...(prev?.previous?.length && { previous: prev.previous }), ...(session.generation !== undefined && { generation: session.generation }) };
}

/** A sign-in page is recognised by its address (accounts.google.com, /login, /auth). */
export function blockerFromUrl(url: string): SessionTabAttention | undefined {
  try {
    const u = new URL(url);
    if (u.hostname === 'accounts.google.com' || /\/(log-?in|sign-?in|auth)(\/|$)/i.test(u.pathname)) return 'login';
    if (/captcha|challenge/i.test(u.pathname)) return 'captcha';
  } catch {
    /* not a URL */
  }
  return undefined;
}

export const ATTENTION_LABEL = ATTENTION_TEXT;

/* ------------------------------------------------------------------ */
/* Research loop projects as generic session lists                     */
/* ------------------------------------------------------------------ */

const FINISHED: readonly LoopProject['status'][] = ['completed', 'stopped', 'failed'];

/**
 * The loop engine still drives a fixed roster (coordinator, Perplexity,
 * Gemini). Tab planning takes any number of sessions; this maps the loop's
 * roster into that list. Finished projects are archived for tab purposes.
 */
export function loopSessionTabProjects(projects: readonly LoopProject[]): SessionTabProject[] {
  return projects.map((p) => ({
    id: p.id,
    name: p.config.projectName,
    enabled: true,
    archived: FINISHED.includes(p.status),
    sessions: (['coordinator', ...LOOP_AGENTS] as LoopSessionKey[]).flatMap((key): ConfiguredSessionTab[] => {
      const url = key === 'coordinator' ? p.config.coordinatorUrl : p.config.agents[key].url;
      if (!url) return [];
      return [{ projectId: p.id, sessionId: key, platform: SESSION_PLATFORM[key], url, enabled: key === 'coordinator' || p.config.agents[key].enabled, role: key === 'coordinator' ? 'coordinator' : 'researcher', label: SESSION_LABEL[key] }];
    }),
  }));
}

/** One configured session with its tab state, for the dashboard (no URL). */
export interface SessionTabRow {
  /** For a researcher pool, the stable researcher ID. */
  sessionId: string;
  label: string;
  role: 'coordinator' | 'researcher';
  platform: LoopPlatform;
  enabled: boolean;
  /** Registry-linked coordinator: active generation. */
  generation?: number;
  /** Registry-linked researcher: the owner-written role. */
  roleText?: string;
  /** Opening is held (a coordinator rollover is in progress). */
  hold?: ConfiguredSessionTab['hold'];
  state: SessionTabAssociation['state'];
  attention?: SessionTabAttention;
}

export function sessionTabRows(project: SessionTabProject, tabs: readonly SessionTabStatus[]): SessionTabRow[] {
  return project.sessions.map((s) => {
    const t = tabs.find((x) => x.projectId === project.id && x.sessionId === s.sessionId && x.ref === conversationRef(s.url));
    return {
      sessionId: s.sessionId,
      label: s.label ?? s.sessionId,
      role: s.role ?? (s.sessionId === 'coordinator' ? 'coordinator' : 'researcher'),
      platform: s.platform,
      enabled: s.enabled,
      ...(s.generation !== undefined && { generation: s.generation }),
      ...(s.roleText && { roleText: s.roleText }),
      ...(s.hold && { hold: s.hold }),
      state: t?.state ?? 'missing',
      ...(t?.attention && { attention: t.attention }),
    };
  });
}

/* ------------------------------------------------------------------ */
/* startAuthorizedResearch: a gate, never a trigger                    */
/* ------------------------------------------------------------------ */

export interface AuthorizedStartGate {
  allowed: boolean;
  /** Why starting is not offered (owner-facing, no URLs). */
  reasons: string[];
}

/**
 * Whether the dashboard may offer "Start authorized research" for a project.
 * Every existing gate must pass: the owner's preference, a project the owner
 * initialised and whose coordinator-proposed configuration was accepted, a
 * loop that is draft, paused or ready and waiting for the owner, no pending
 * block, a bounded round budget, and every enabled session's tab open
 * on the right conversation (no sign-in, CAPTCHA or unexpected page). The
 * owner still clicks; the engine re-checks everything on start.
 */
export function authorizedStartGate(
  project: LoopProject,
  prefs: Readonly<SessionTabPreferences> = DEFAULT_SESSION_TAB_PREFERENCES,
  tabs: readonly SessionTabStatus[] = [],
  /** The project's sessions as planned (a linked researcher pool); defaults to the loop's own roster. */
  sessions?: SessionTabProject,
): AuthorizedStartGate {
  const reasons: string[] = [];
  if (!prefs.startAuthorizedResearch) reasons.push('Starting from the session tabs is turned off in the tab preferences.');
  if (!project.initializedAt) reasons.push('The project has not been initialised by the owner.');
  if (project.proposed) reasons.push('The coordinator-proposed configuration has not been accepted.');
  // Ready and waiting for the owner's Start (the session check passed, one wave at a time) counts like draft or paused.
  const ready = project.status === 'awaiting_user' && project.phase === 'ready';
  if (project.status !== 'draft' && project.status !== 'paused' && !ready) reasons.push(`The loop is ${project.status}.`);
  if (project.blockedReason) reasons.push('The loop is waiting for the owner.');
  if (project.autoContinue && project.autoContinueLimit === undefined) reasons.push('Set a round limit (continuous mode with a limit, or one wave) before starting.');
  const mapped = sessions ?? loopSessionTabProjects([project])[0];
  for (const s of mapped?.sessions ?? []) {
    if (!s.enabled) continue;
    if (s.hold) {
      reasons.push(`${s.label ?? s.sessionId}: a coordinator rollover is in progress.`);
      continue;
    }
    const t = tabs.find((x) => x.projectId === project.id && x.sessionId === s.sessionId);
    const label = s.label ?? s.sessionId;
    if (!t || t.ref !== conversationRef(s.url) || t.state === 'missing') reasons.push(`${label}: open the session tab first.`);
    else if (t.state === 'needs_attention') reasons.push(`${label}: ${ATTENTION_TEXT[t.attention ?? 'unexpected_navigation']}.`);
  }
  return { allowed: reasons.length === 0, reasons };
}
