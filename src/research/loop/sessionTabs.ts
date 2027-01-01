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
  assignGroupStyles,
  normalizeGroupStyles,
  planGroupClose,
  reconcileProjectGroup,
  staggerBatches,
  type GroupCloseTab,
  type LiveTabGroup,
  type ProjectGroupStyle,
  type TabGroupColor,
} from './projectTabGroups';
import {
  DEFAULT_SESSION_TAB_LIMITS,
  DEFAULT_SESSION_TAB_PREFERENCES,
  MAX_PREVIOUS_TABS,
  SESSION_TAB_PREFS_VERSION,
  associationKey,
  migrateSessionTabPreferences,
  normalizeSessionTabPreferences,
  planOpenSessions,
  scopeHasProject,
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

/** What can be changed on a tab group (chrome.tabGroups.update). */
export interface TabGroupProps {
  title?: string;
  color?: TabGroupColor;
  collapsed?: boolean;
}

/**
 * Optional tab grouping (chrome.tabs.group); titles, colours, collapsing and
 * group look-ups use chrome.tabGroups ("tabGroups" permission) and are skipped
 * when that API is absent. Every member except `group` is optional so a
 * smaller port (tests, a browser without tabGroups) degrades to untitled,
 * uncoloured groups.
 */
export interface TabGroupsPort {
  group(tabIds: number[], groupId?: number): Promise<number>;
  title?(groupId: number, title: string): Promise<void>;
  /** Whether a tab group still exists (chrome.tabGroups.get). Without it, a group that keeps refusing tabs is treated as gone. */
  exists?(groupId: number): Promise<boolean>;
  /** A live group with its tabs (chrome.tabGroups.get + chrome.tabs.query({ groupId })); undefined when it is gone. */
  get?(groupId: number): Promise<LiveTabGroup | undefined>;
  /** Live groups with this exact title, each with its tabs (chrome.tabGroups.query). */
  query?(q: { title: string }): Promise<LiveTabGroup[]>;
  /** chrome.tabGroups.update: title, colour, collapsed. */
  update?(groupId: number, props: TabGroupProps): Promise<void>;
  /** chrome.tabs.ungroup: the tabs leave their group and stay open. */
  ungroup?(tabIds: number[]): Promise<void>;
  /** The group a tab is in (chrome.tabs.get(tabId).groupId), undefined when it is in none. */
  groupOf?(tabId: number): Promise<number | undefined>;
  /** chrome.tabGroups.onRemoved, subscribed once by SessionTabService.watchGroups(). */
  onRemoved?(listener: (groupId: number) => void): void;
  /** chrome.tabGroups.onUpdated (colour, collapsed or title changed), subscribed once by watchGroups(). */
  onUpdated?(listener: (groupId: number) => void): void;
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
  onAttention?(projectId: string, sessionId: string, attention: SessionTabAttention, observed?: { tabId: number; url: string }): void;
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
  /** {@link SESSION_TAB_PREFS_VERSION}; absent for preferences saved before the groupByProject default changed. */
  prefsVersion?: number;
  associations?: Record<string, SessionTabAssociation>;
  /** Project id → its Chrome tab-group id (changes after a browser restart; see reconcileGroups). */
  groups?: Record<string, number>;
  /** Project id → its group's colour and collapsed state (owner-editable, local only). */
  groupStyles?: Record<string, ProjectGroupStyle>;
  notices?: Record<string, SessionTabNotice>;
  /** Project id → its tabs Chrome refused to group (QA-BUG-196-D), retried by {@link SessionTabService.retryGrouping}. */
  ungrouped?: Record<string, number[]>;
}

type Loaded = Required<Omit<Stored, 'prefsVersion'>> & Pick<Stored, 'prefsVersion'>;

/** One project's tab group, for the dashboard (no URLs). */
export interface ProjectGroupView {
  projectId: string;
  projectName: string;
  /** The group title Chrome shows: the project's sanitized display name. */
  title: string;
  color: TabGroupColor;
  colorSource: ProjectGroupStyle['colorSource'];
  collapsed: boolean;
  /** The live group id, when the project has one. */
  groupId?: number;
  /** Tabs in the live group (0 when the port cannot list them or there is no group). */
  tabs: number;
  /** Tabs mapped to the project's sessions that are open. */
  mappedTabs: number;
}

/** What moving a project's mapped tabs into its group did. */
export interface GroupMoveResult {
  moved: number;
  /** Mapped tabs left where they are: already in the group, or in a group of the owner's own. */
  kept: number;
  groupId?: number;
}

/** What closing a project group did. */
export interface GroupCloseResult {
  closed: number;
  ungrouped: number;
  failed: number;
  tabs: GroupCloseTab[];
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

  private async load(): Promise<Loaded> {
    const raw = ((await this.d.store.get(STORE_KEY))[STORE_KEY] ?? {}) as Stored;
    return {
      prefs: raw.prefs ?? {},
      ...(raw.prefsVersion !== undefined && { prefsVersion: raw.prefsVersion }),
      associations: { ...raw.associations },
      groups: { ...raw.groups },
      groupStyles: normalizeGroupStyles(raw.groupStyles),
      notices: { ...raw.notices },
      ungrouped: { ...raw.ungrouped },
    };
  }

  private async write(s: Loaded): Promise<void> {
    await this.d.store.set({ [STORE_KEY]: s });
  }

  /** The effective preferences (legacy stored preferences migrate to the current groupByProject default). */
  private prefsOf(s: Loaded): SessionTabPreferences {
    return migrateSessionTabPreferences(s.prefs, s.prefsVersion);
  }

  /** Serialises every read-modify-write of the stored state. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async preferences(): Promise<SessionTabPreferences> {
    return this.prefsOf(await this.load());
  }

  setPreferences(patch: Partial<SessionTabPreferences>): Promise<SessionTabPreferences> {
    return this.serial(async () => {
      const s = await this.load();
      const next = normalizeSessionTabPreferences(patch, this.prefsOf(s));
      s.prefs = next;
      s.prefsVersion = SESSION_TAB_PREFS_VERSION;
      await this.write(s);
      return next;
    });
  }

  async status(projectId?: string): Promise<SessionTabStatus[]> {
    await this.reconcile();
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
      preferences: this.prefsOf(s),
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
    const inScope = (id: string) => scopeHasProject(scope, id);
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
    const titleOf = (projectId: string) => plan.groups[projectId] ?? sessionGroupTitle(projects.find((p) => p.id === projectId)?.name);
    const limits = { ...DEFAULT_SESSION_TAB_LIMITS, ...this.d.limits };
    const groupByProject = this.prefsOf(await this.load()).groupByProject;
    // Owner decision: a large confirmed open (several projects) is staggered in batches, never refused below the hard bound.
    const batches = staggerBatches(plan.actions, limits.batchSize);
    for (const [i, batch] of batches.entries()) {
      if (i > 0 && limits.batchDelayMs > 0) await this.sleeper()(limits.batchDelayMs);
      const s = await this.load();
      /** Project → [new tabs, existing mapped tabs] to put into its group after this batch. */
      const toGroup = new Map<string, { fresh: number[]; existing: number[] }>();
      const add = (projectId: string, tabId: number, fresh: boolean) => {
        const e = toGroup.get(projectId) ?? { fresh: [], existing: [] };
        (fresh ? e.fresh : e.existing).push(tabId);
        toGroup.set(projectId, e);
      };
      for (const action of batch) {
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
          // Item 12: an existing tab mapped to the project's session joins the project's group too (never an unmapped tab).
          if (groupByProject) add(action.projectId, tab.id, false);
          continue;
        }
        const assoc: SessionTabAssociation = { ...carried(prev, session), ...(await this.openOne(session, action.url, action.active, ref)) };
        s.associations[key] = assoc;
        if (assoc.state === 'needs_attention') result.needsAttention++;
        else if (assoc.tabId === undefined) result.failed++;
        else result.opened++;
        if (assoc.tabId !== undefined && action.group) add(action.group, assoc.tabId, true);
        // Persist after every tab, so a crash mid-batch keeps the tabs already opened.
        await this.write(s);
      }
      await this.write(s);
      if (this.d.groups) {
        for (const [projectId, ids] of toGroup) {
          try {
            await this.groupTabsLocked(projectId, ids.fresh, ids.existing, titleOf(projectId));
          } catch {
            // Grouping is cosmetic; the tabs are open either way.
          }
        }
      }
    }
    result.executed = true;
    const problems = result.needsAttention + result.failed;
    if (problems) result.warning = `${problems} session tab(s) need attention (sign-in, CAPTCHA, policy or an unexpected page). Nothing was sent.`;
    if (plan.notice) result.warning = [result.warning, plan.notice].filter(Boolean).join(' ');
    return result;
  }

  private sleeper(): (ms: number) => Promise<void> {
    return this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  /**
   * Puts tabs into a project's group: `fresh` tabs the extension just opened,
   * and `existing` tabs mapped to the project's sessions (reused or adopted).
   * An existing tab already in the project's group stays; one in a group of
   * the owner's own (not any project's) is left there. A restored group is
   * adopted first (reconcileGroupsLocked), so a restart never yields a second
   * group. Title and colour are (re)applied; the collapsed state only when the
   * group is new, so the owner's own collapsing in Chrome is not undone.
   */
  private async groupTabsLocked(projectId: string, fresh: readonly number[], existing: readonly number[], title: string): Promise<GroupMoveResult> {
    const g = this.d.groups!;
    await this.reconcileGroupsLocked([projectId]);
    const s = await this.load();
    const own = s.groups[projectId];
    const projectGroups = new Set(Object.values(s.groups));
    const move = [...fresh];
    let kept = 0;
    for (const id of existing) {
      if (move.includes(id)) continue;
      // Without a way to see a tab's group, an existing tab is left alone (it may sit in a group of the owner's own).
      if (!g.groupOf) {
        kept++;
        continue;
      }
      const cur = await g.groupOf(id).catch(() => null);
      if (cur === null || (cur !== undefined && (cur === own || !projectGroups.has(cur)))) {
        kept++;
        continue;
      }
      move.push(id);
    }
    if (!move.length) {
      if (own !== undefined) await this.applyStyle(projectId, own, title, false);
      return { moved: 0, kept, ...(own !== undefined && { groupId: own }) };
    }
    let joined: { groupId: number; created: boolean } | undefined;
    try {
      joined = await this.groupForProject(projectId, move);
    } finally {
      // Refused (or thrown): remembered for retryGrouping, across a worker restart. Grouped: no longer waiting.
      await this.noteUngrouped(projectId, move, !joined);
    }
    if (!joined) return { moved: 0, kept: kept + move.length };
    await this.applyStyle(projectId, joined.groupId, title, joined.created);
    return { moved: move.length, kept, groupId: joined.groupId };
  }

  /** Adds tabs to, or removes them from, the project's tabs waiting to be grouped. */
  private async noteUngrouped(projectId: string, tabIds: readonly number[], waiting: boolean): Promise<void> {
    const s = await this.load();
    const before = s.ungrouped[projectId] ?? [];
    const after = waiting ? [...new Set([...before, ...tabIds])] : before.filter((id) => !tabIds.includes(id));
    if (after.length === before.length) return;
    if (after.length) s.ungrouped[projectId] = after;
    else delete s.ungrouped[projectId];
    await this.write(s);
  }

  /**
   * Tries again to group the tabs Chrome refused to group (QA-BUG-196-D: it
   * refuses tab edits, e.g. during a drag, for longer than the attempts in
   * groupForProject). Called every minute; without waiting tabs it only reads
   * the stored state. Only tabs that were refused are retried, so a tab the
   * owner took out of the group is not pulled back, and one they put into a
   * group meanwhile stays there. Never opens, closes or activates a tab.
   */
  retryGrouping(): Promise<void> {
    return this.serial(async () => {
      if (!this.d.groups || !Object.keys((await this.load()).ungrouped).length) return;
      await this.reconcileLocked();
      const [s, projects] = await Promise.all([this.load(), this.d.listProjects()]);
      const enabled = this.prefsOf(s).groupByProject;
      for (const [projectId, waiting] of Object.entries(s.ungrouped)) {
        const p = projects.find((x) => x.id === projectId);
        const ready: number[] = [];
        const drop: number[] = [];
        for (const id of waiting) {
          const a = Object.values(s.associations).find((x) => x.projectId === projectId && x.tabId === id);
          const url = p?.sessions.find((x) => x.sessionId === a?.sessionId)?.url;
          const tab = await this.d.tabs.get(id).catch(() => undefined);
          // No longer this project's tab (closed, unmapped, project deleted), or grouping was turned off.
          if (!enabled || !url || !tab) drop.push(id);
          // Grouped meanwhile, by the owner or by a later open: nothing to do. Off its conversation (sign-in): wait.
          else if (this.d.groups?.groupOf && (await this.d.groups.groupOf(id).catch(() => undefined)) !== undefined) drop.push(id);
          else if (sameConversation(tab.url, url)) ready.push(id);
        }
        if (drop.length) await this.noteUngrouped(projectId, drop, false);
        // Known to be ungrouped refused tabs, so they are moved like freshly opened ones. Still refused: they keep waiting.
        if (ready.length) await this.groupTabsLocked(projectId, ready, [], sessionGroupTitle(p?.name)).catch(() => undefined);
      }
    });
  }

  /** Applies the project's title and colour (and, for a new or adopted group, its collapsed state). Assigns a colour on first use. */
  private async applyStyle(projectId: string, groupId: number, title: string, withCollapsed: boolean): Promise<void> {
    const g = this.d.groups;
    if (!g) return;
    const style = await this.styleOf(projectId);
    if (g.update) await g.update(groupId, { title: sessionGroupTitle(title), color: style.color, ...(withCollapsed && { collapsed: style.collapsed }) }).catch(() => undefined);
    else await g.title?.(groupId, sessionGroupTitle(title)).catch(() => undefined);
  }

  /** The project's stored style, assigned (and stored) on first use. */
  private async styleOf(projectId: string): Promise<ProjectGroupStyle> {
    const s = await this.load();
    const existing = s.groupStyles[projectId];
    if (existing) return existing;
    s.groupStyles = assignGroupStyles([projectId], s.groupStyles);
    await this.write(s);
    return s.groupStyles[projectId]!;
  }

  /**
   * Puts tabs into a project's one tab group (#196). Look-up and
   * creation run on a per-project chain, and the remembered group id is read
   * from storage inside it, so two opens for one project can never both find
   * no group and each create one. A remembered group that refuses the tabs is
   * retried (Chrome refuses tab edits for a moment, e.g. during a drag); a new
   * group is created only once the old one is known to be gone. Returns the
   * group id, or undefined when the tabs stay ungrouped (never a second group).
   */
  private groupForProject(projectId: string, tabIds: number[]): Promise<{ groupId: number; created: boolean } | undefined> {
    const g = this.d.groups!;
    const sleep = this.sleeper();
    const run = async (): Promise<{ groupId: number; created: boolean } | undefined> => {
      const existing = (await this.load()).groups[projectId];
      if (existing !== undefined) {
        for (let i = 0; i < GROUP_JOIN_ATTEMPTS; i++) {
          try {
            return { groupId: await g.group(tabIds, existing), created: false };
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
      return { groupId: created, created: true };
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
    let tabSnapshot: Promise<Map<number, string> | undefined> | undefined;
    const readTabs = () => tabSnapshot ??= this.d.tabs.list().then((tabs) => new Map(tabs.map((t) => [t.id, t.url])), () => undefined);
    const noticed: Parameters<NonNullable<SessionTabServiceDeps['onAttention']>>[] = [];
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
        const live = await readTabs();
        if (!live) continue;
        const url = live.get(a.tabId);
        if (url !== undefined && sameConversation(url, session.url)) continue;
        // A tab ID can survive a missed navigation event or be reused after
        // Chrome restarts. A different page cannot inherit that ownership.
        const blocker = url && blockerFromUrl(url);
        if (blocker && a.state === 'needs_attention' && a.attention === blocker) continue;
        const next: SessionTabAssociation = {
          ...a, owned: false, state: a.state === 'needs_attention' ? a.state : 'missing', updatedAt: this.now(),
        };
        delete next.tabId;
        if (a.state !== 'needs_attention') {
          const replacements = [...live].filter(([, candidate]) => sameConversation(candidate, session.url));
          const replacement = replacements.length === 1 ? replacements[0] : undefined;
          const claimed = replacement && Object.values(s.associations).some((other) => other !== a && other.tabId === replacement[0]);
          if (replacement && !claimed) {
            next.tabId = replacement[0];
            next.state = 'open';
          } else if (url !== undefined) {
            next.state = 'needs_attention';
            next.attention = blocker || 'unexpected_navigation';
            noticed.push([a.projectId, a.sessionId, next.attention]);
          }
        }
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
      const matches = [...(await readTabs() ?? [])].filter(([, url]) => sameConversation(url, session.url));
      const adopt = matches.length === 1 ? matches[0] : undefined;
      s.associations[key] = {
        projectId: a.projectId,
        sessionId: a.sessionId,
        ref,
        ...(adopt && { tabId: adopt[0] }),
        owned: false,
        state: adopt ? 'open' : 'missing',
        generation: session.generation,
        ...(previous.length && { previous: previous.slice(-MAX_PREVIOUS_TABS) }),
        updatedAt: this.now(),
      };
    }
    if (changed) await this.write(s);
    this.notifyAttention(noticed);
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
      const noticed: Parameters<NonNullable<SessionTabServiceDeps['onAttention']>>[] = [];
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
        if (became) noticed.push([a.projectId, a.sessionId, attention, configured && a.ref === conversationRef(configured) ? { tabId, url } : undefined]);
      }
      if (changed) await this.write(s);
      this.notifyAttention(noticed);
    });
  }

  private notifyAttention(noticed: Parameters<NonNullable<SessionTabServiceDeps['onAttention']>>[]): void {
    // Notify only after the new state is stored; send paths also inspect before typing.
    for (const notice of noticed) {
      try {
        this.d.onAttention?.(...notice);
      } catch {
        /* the loop re-checks the page before typing anyway */
      }
    }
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

  /**
   * After a restart: adopt tabs Chrome restored, then reopen missing ones if
   * the owner enabled it; then find each project's tab group again (Chrome
   * gives restored groups new ids).
   */
  async restore(): Promise<OpenSessionsResult> {
    const r = await this.open({ kind: 'all' }, { trigger: 'restore' });
    await this.reconcileGroups().catch(() => undefined);
    return r;
  }

  /* ----------------------------- project tab groups ----------------------------- */

  /**
   * Finds every project's tab group again (items 10, 11): after a browser
   * restart or a group moved to another window, the stored group ids no
   * longer exist. A group is adopted only when its title is the project's
   * group title and it holds at least one of the project's mapped tabs
   * (projectTabGroups.reconcileProjectGroup); otherwise the stale id is dropped
   * and the next open creates the group. Adopted groups get their stored
   * colour and collapsed state back. Never moves, opens or closes a tab.
   */
  reconcileGroups(): Promise<void> {
    return this.serial(async () => {
      await this.reconcileLocked();
      await this.rebindLocked();
      await this.reconcileGroupsLocked();
    });
  }

  private async groupAlive(groupId: number): Promise<boolean> {
    const g = this.d.groups!;
    if (g.exists) return g.exists(groupId).catch(() => true);
    if (g.get) return (await g.get(groupId).catch(() => undefined)) !== undefined;
    return true;
  }

  /** Live groups that might be a project's: the groups with its title, and the groups its mapped tabs are in. */
  private async candidateGroups(title: string, mapped: readonly number[]): Promise<LiveTabGroup[]> {
    const g = this.d.groups!;
    const byId = new Map<number, LiveTabGroup>();
    if (g.query) for (const x of await g.query({ title }).catch(() => [] as LiveTabGroup[])) byId.set(x.id, x);
    if (g.groupOf && g.get) {
      for (const t of mapped) {
        const gid = await g.groupOf(t).catch(() => undefined);
        if (gid === undefined || byId.has(gid)) continue;
        const x = await g.get(gid).catch(() => undefined);
        if (x) byId.set(gid, x);
      }
    }
    return [...byId.values()];
  }

  private async reconcileGroupsLocked(only?: readonly string[]): Promise<void> {
    const g = this.d.groups;
    // Without a way to tell whether a group is gone, stored ids are left alone.
    if (!g || (!g.exists && !g.get)) return;
    const [s, projects] = await Promise.all([this.load(), this.d.listProjects()]);
    const groupByProject = this.prefsOf(s).groupByProject;
    let changed = false;
    const adopted: { projectId: string; groupId: number; title: string }[] = [];
    for (const p of projects) {
      if (only && !only.includes(p.id)) continue;
      const storedId = s.groups[p.id];
      if (storedId !== undefined && (await this.groupAlive(storedId))) continue;
      const mapped = Object.values(s.associations)
        .filter((a) => a.projectId === p.id && a.tabId !== undefined)
        .map((a) => a.tabId!);
      // Nothing stored and grouping off: nothing to find.
      if (storedId === undefined && (!groupByProject || !mapped.length)) continue;
      const title = sessionGroupTitle(p.name);
      const candidates = mapped.length ? await this.candidateGroups(title, mapped) : [];
      const claimed = new Set(Object.entries(s.groups).flatMap(([id, gid]) => (id !== p.id ? [gid] : [])));
      const d = reconcileProjectGroup({ title, ...(storedId !== undefined && { storedId }), storedAlive: false, mappedTabIds: mapped, candidates, claimed });
      if (d.kind === 'adopt') {
        s.groups[p.id] = d.groupId;
        adopted.push({ projectId: p.id, groupId: d.groupId, title });
        changed = true;
      } else if (d.kind === 'drop') {
        delete s.groups[p.id];
        changed = true;
      }
    }
    if (!only) {
      // A deleted project's group id and style are forgotten (its tabs are not touched).
      for (const id of Object.keys(s.groups)) {
        if (projects.some((p) => p.id === id)) continue;
        delete s.groups[id];
        changed = true;
      }
      for (const id of Object.keys(s.groupStyles)) {
        if (projects.some((p) => p.id === id)) continue;
        delete s.groupStyles[id];
        changed = true;
      }
    }
    if (changed) await this.write(s);
    for (const a of adopted) await this.applyStyle(a.projectId, a.groupId, a.title, true);
  }

  /** Every project's tab group, its colour and collapsed state (list: reconciles group ids first). No URLs. */
  groupsView(): Promise<ProjectGroupView[]> {
    return this.serial(async () => {
      await this.reconcileLocked();
      await this.rebindLocked();
      await this.reconcileGroupsLocked();
      const [s, projects] = await Promise.all([this.load(), this.d.listProjects()]);
      // Colours follow the stable project order: oldest project first (the project list is newest first).
      const styles = assignGroupStyles([...projects].reverse().map((p) => p.id), s.groupStyles);
      if (Object.keys(styles).length !== Object.keys(s.groupStyles).length) {
        s.groupStyles = styles;
        await this.write(s);
      }
      const out: ProjectGroupView[] = [];
      for (const p of projects) {
        const style = styles[p.id]!;
        const gid = s.groups[p.id];
        const live = gid !== undefined && this.d.groups?.get ? await this.d.groups.get(gid).catch(() => undefined) : undefined;
        const mappedTabs = Object.values(s.associations).filter((a) => a.projectId === p.id && a.tabId !== undefined).length;
        out.push({
          projectId: p.id,
          projectName: p.name,
          title: sessionGroupTitle(p.name),
          color: style.color,
          colorSource: style.colorSource,
          collapsed: live?.collapsed ?? style.collapsed,
          ...(gid !== undefined && { groupId: gid }),
          tabs: live?.tabIds.length ?? 0,
          mappedTabs,
        });
      }
      return out;
    });
  }

  /**
   * The owner changes a project's group colour or collapses/expands it. The
   * choice is stored locally (an owner colour is never reassigned) and applied
   * to the live group, if there is one.
   */
  setGroupStyle(projectId: string, patch: { color?: TabGroupColor; collapsed?: boolean }): Promise<ProjectGroupStyle> {
    return this.serial(async () => {
      const projects = await this.d.listProjects();
      if (!projects.some((p) => p.id === projectId)) throw new AgentError('NOT_FOUND', 'Unknown research project.');
      const s = await this.load();
      const base = assignGroupStyles([projectId], s.groupStyles)[projectId]!;
      const next: ProjectGroupStyle = {
        ...base,
        ...(patch.color !== undefined && { color: patch.color, colorSource: 'owner' as const }),
        ...(patch.collapsed !== undefined && { collapsed: patch.collapsed }),
      };
      s.groupStyles = { ...s.groupStyles, [projectId]: next };
      await this.write(s);
      const gid = s.groups[projectId];
      const g = this.d.groups;
      if (gid !== undefined && g?.update) {
        await g.update(gid, { ...(patch.color !== undefined && { color: next.color }), ...(patch.collapsed !== undefined && { collapsed: next.collapsed }) }).catch(() => undefined);
      }
      return next;
    });
  }

  /**
   * Item 12: moves the open tabs mapped to the project's sessions (opened,
   * reused or adopted) into the project's group, creating it if needed. Tabs
   * not mapped to the project are never moved; a mapped tab in a group of the
   * owner's own is left there.
   */
  moveIntoGroup(projectId: string): Promise<GroupMoveResult> {
    return this.serial(async () => {
      if (!this.d.groups) throw new AgentError('INVALID_STATE', 'Tab groups are not available in this browser.');
      await this.reconcileLocked();
      await this.rebindLocked();
      const [s, projects] = await Promise.all([this.load(), this.d.listProjects()]);
      const p = projects.find((x) => x.id === projectId);
      if (!p) throw new AgentError('NOT_FOUND', 'Unknown research project.');
      const mapped: number[] = [];
      for (const a of Object.values(s.associations)) {
        if (a.projectId !== projectId || a.tabId === undefined) continue;
        const session = p.sessions.find((x) => x.sessionId === a.sessionId);
        const tab = await this.d.tabs.get(a.tabId).catch(() => undefined);
        if (session && tab && sameConversation(tab.url, session.url)) mapped.push(tab.id);
      }
      if (!mapped.length) return { moved: 0, kept: 0 };
      return this.groupTabsLocked(projectId, [], mapped, sessionGroupTitle(p.name));
    });
  }

  private async closePlanLocked(projectId: string): Promise<{ tabs: GroupCloseTab[]; groupId?: number }> {
    const [s, projects, tabs] = await Promise.all([this.load(), this.d.listProjects(), this.d.tabs.list()]);
    const p = projects.find((x) => x.id === projectId);
    if (!p) throw new AgentError('NOT_FOUND', 'Unknown research project.');
    const gid = s.groups[projectId];
    const g = this.d.groups;
    let groupTabIds: number[] = [];
    if (gid !== undefined && g) {
      const live = g.get ? await g.get(gid).catch(() => undefined) : undefined;
      if (live) groupTabIds = live.tabIds;
      else if (g.groupOf) {
        for (const a of Object.values(s.associations)) {
          if (a.projectId === projectId && a.tabId !== undefined && (await g.groupOf(a.tabId).catch(() => undefined)) === gid) groupTabIds.push(a.tabId);
        }
      }
    }
    const sessions = new Map(p.sessions.map((x) => [x.sessionId, { url: x.url, label: x.label ?? x.sessionId }]));
    const plan = planGroupClose({ projectId, associations: Object.values(s.associations).filter((a) => a.projectId === projectId), sessions, tabs, groupTabIds });
    return { tabs: plan, ...(gid !== undefined && { groupId: gid }) };
  }

  /** The tabs closing the project's group would close or ungroup, for the owner's confirmation. Changes nothing. */
  closeGroupPreview(projectId: string): Promise<GroupCloseTab[]> {
    return this.serial(async () => {
      await this.reconcileLocked();
      await this.rebindLocked();
      await this.reconcileGroupsLocked([projectId]);
      return (await this.closePlanLocked(projectId)).tabs;
    });
  }

  /**
   * Item 13: closes a project's group after the owner confirmed (the caller
   * pauses the project's research first). Tabs BrowserAgent opened for the
   * project and still showing their conversations are closed; every other tab
   * in the group is ungrouped and stays open; tabs outside the group are not
   * touched. The plan is computed again here, not taken from the preview.
   */
  closeGroup(projectId: string): Promise<GroupCloseResult> {
    return this.serial(async () => {
      await this.reconcileLocked();
      await this.rebindLocked();
      await this.reconcileGroupsLocked([projectId]);
      const { tabs: plan } = await this.closePlanLocked(projectId);
      const result: GroupCloseResult = { closed: 0, ungrouped: 0, failed: 0, tabs: plan };
      const closedIds = new Set<number>();
      // Ungroup first, so no tab of the owner's is ever left in a group that is being emptied.
      const ungroup = plan.filter((r) => r.action === 'ungroup').map((r) => r.tabId);
      if (ungroup.length) {
        if (this.d.groups?.ungroup) {
          await this.d.groups.ungroup(ungroup).then(
            () => (result.ungrouped += ungroup.length),
            () => (result.failed += ungroup.length),
          );
        } else result.failed += ungroup.length;
      }
      for (const r of plan) {
        if (r.action !== 'close') continue;
        await this.d.tabs.close(r.tabId).then(
          () => {
            result.closed++;
            closedIds.add(r.tabId);
          },
          () => result.failed++,
        );
      }
      const s = await this.load();
      for (const [key, a] of Object.entries(s.associations)) {
        if (a.projectId !== projectId) continue;
        let next: SessionTabAssociation = { ...a };
        if (a.previous?.some((x) => closedIds.has(x.tabId))) {
          const previous = a.previous.filter((x) => !closedIds.has(x.tabId));
          next = { ...next, ...(previous.length && { previous }) };
          if (!previous.length) delete next.previous;
        }
        if (a.tabId !== undefined && closedIds.has(a.tabId)) {
          next = { ...next, state: 'missing', owned: false, updatedAt: this.now() };
          delete next.tabId;
          delete next.attention;
        }
        s.associations[key] = next;
      }
      if (!result.failed) delete s.groups[projectId];
      // The owner closed the group: tabs still waiting to join it must not bring it back.
      delete s.ungrouped[projectId];
      await this.write(s);
      return result;
    });
  }

  /** Subscribes to group removal and updates once (the background adapter's chrome.tabGroups events). */
  private watching = false;
  watchGroups(): void {
    const g = this.d.groups;
    if (!g || this.watching) return;
    this.watching = true;
    g.onRemoved?.((id) => void this.onGroupRemoved(id).catch(() => undefined));
    g.onUpdated?.((id) => void this.onGroupUpdated(id).catch(() => undefined));
  }

  /** chrome.tabGroups.onRemoved: a stored group id that is gone is forgotten (the next open adopts or creates one). */
  onGroupRemoved(groupId: number): Promise<void> {
    return this.serial(async () => {
      const s = await this.load();
      let changed = false;
      for (const [id, gid] of Object.entries(s.groups)) {
        if (gid !== groupId) continue;
        delete s.groups[id];
        // Possibly the owner's own "Ungroup": a retry must not recreate it. The next open does.
        delete s.ungrouped[id];
        changed = true;
      }
      if (changed) await this.write(s);
    });
  }

  /**
   * chrome.tabGroups.onUpdated: when the owner recolours or collapses a
   * project's group in Chrome, the choice is stored as theirs. The live group
   * is read when the event is handled (after any change the extension itself
   * was making), never taken from the event.
   */
  onGroupUpdated(groupId: number): Promise<void> {
    return this.serial(async () => {
      const g = this.d.groups;
      if (!g?.get) return;
      const s = await this.load();
      const projectId = Object.entries(s.groups).find(([, gid]) => gid === groupId)?.[0];
      if (!projectId) return;
      const live = await g.get(groupId).catch(() => undefined);
      if (!live) return;
      const style = assignGroupStyles([projectId], s.groupStyles)[projectId]!;
      const next: ProjectGroupStyle = { ...style };
      if (live.color && live.color !== style.color) Object.assign(next, { color: live.color, colorSource: 'owner' });
      if (live.collapsed !== undefined && live.collapsed !== style.collapsed) next.collapsed = live.collapsed;
      if (s.groupStyles[projectId] && next.color === style.color && next.collapsed === style.collapsed) return;
      s.groupStyles = { ...s.groupStyles, [projectId]: next };
      await this.write(s);
    });
  }

  /** chrome.tabs.onAttached: a session tab moved to another window (its group may have a new id). */
  onTabAttached(tabId: number): Promise<void> {
    return this.serial(async () => {
      const s = await this.load();
      const projects = [...new Set(Object.values(s.associations).flatMap((a) => (a.tabId === tabId ? [a.projectId] : [])))];
      if (projects.length) await this.reconcileGroupsLocked(projects);
    });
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
