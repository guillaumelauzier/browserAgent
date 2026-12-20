import { checkLoopConversationUrl, conversationIdentity, sameConversation, type ConversationIdentity } from './identity';
import { conversationRef } from './isolation';
import type { LoopPlatform } from './types';

/**
 * Session tabs (#66): which browser tab shows which configured research
 * conversation. Everything in this file is pure: it plans, it never navigates,
 * groups, persists, sends a prompt or authorizes research. Opening a tab is
 * navigation only and never acquires an execution slot or records a turn.
 */

export interface SessionTabPreferences {
  /** Open the project's sessions after its configuration is saved. */
  autoOpenOnSave: boolean;
  /** Use (and focus, for a single explicit open) a tab already showing the exact conversation instead of a new one. */
  reuseExistingTabs: boolean;
  /** One named, coloured tab group per project: the tabs the extension opens, and existing tabs mapped to the project's sessions. Unmapped tabs are never moved. */
  groupByProject: boolean;
  /** When the browser starts, reopen sessions that had a tab and lost it (bounded: a batch above the confirmation threshold waits for the owner). A closed tab is not reopened before then. */
  restoreMissingTabs: boolean;
  /** New tabs do not take focus. */
  openInBackground: boolean;
  /**
   * Offer "Start authorized research" once every existing gate passes. It
   * never starts anything by itself: the owner still clicks, and the engine's
   * own checks still apply.
   */
  startAuthorizedResearch: boolean;
}

/**
 * Defaults for a new installation. `reuseExistingTabs` and `openInBackground`
 * are on because they are the safer choice (no duplicate tabs on one
 * conversation, no focus stealing). `groupByProject` is on (owner decision
 * 2026-12-19: one named, coloured group per project); grouping never opens,
 * closes or sends anything. Everything else that acts on its own is off.
 * Owners set their own preferences locally.
 *
 * Migration: preferences stored before this default changed carry no record
 * of which keys the owner chose (every save wrote all six), so their stored
 * `groupByProject: false` (the old default) gives way to the new default once;
 * every other stored value is kept. Preferences saved since are versioned
 * ({@link SESSION_TAB_PREFS_VERSION}) and an owner's `false` stays `false`.
 */
export const DEFAULT_SESSION_TAB_PREFERENCES: Readonly<SessionTabPreferences> = Object.freeze({
  autoOpenOnSave: false,
  reuseExistingTabs: true,
  groupByProject: true,
  restoreMissingTabs: false,
  openInBackground: true,
  startAuthorizedResearch: false,
});

const PREF_KEYS = Object.keys(DEFAULT_SESSION_TAB_PREFERENCES) as (keyof SessionTabPreferences)[];

/** Stored or submitted preferences: only known boolean keys are kept, anything else falls back to the default. */
export function normalizeSessionTabPreferences(raw: unknown, base: Readonly<SessionTabPreferences> = DEFAULT_SESSION_TAB_PREFERENCES): SessionTabPreferences {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out = { ...base };
  for (const k of PREF_KEYS) if (typeof src[k] === 'boolean') out[k] = src[k];
  return out;
}

/** Version of the stored preferences; stored preferences without it predate the `groupByProject` default change. */
export const SESSION_TAB_PREFS_VERSION = 2;

/**
 * Stored preferences with their version: legacy (unversioned) preferences
 * take the current `groupByProject` default (see {@link DEFAULT_SESSION_TAB_PREFERENCES});
 * versioned ones are the owner's choices as saved.
 */
export function migrateSessionTabPreferences(raw: unknown, version: unknown): SessionTabPreferences {
  const prefs = normalizeSessionTabPreferences(raw);
  if (version === SESSION_TAB_PREFS_VERSION) return prefs;
  return { ...prefs, groupByProject: DEFAULT_SESSION_TAB_PREFERENCES.groupByProject };
}

/** Project-level choice wins; without one the local preference decides. */
export function shouldOpenOnSave(projectChoice: boolean | undefined, prefs: Readonly<SessionTabPreferences>): boolean {
  return projectChoice ?? prefs.autoOpenOnSave;
}

export type SessionRole = 'coordinator' | 'researcher';

export interface ConfiguredSessionTab {
  projectId: string;
  sessionId: string;
  platform: LoopPlatform;
  url: string;
  enabled: boolean;
  archived?: boolean;
  role?: SessionRole;
  /** Display name (e.g. "Perplexity 3"). Never a URL. */
  label?: string;
  /**
   * The account the conversation must belong to, where the provider encodes
   * it in the URL (Gemini `/u/1/` → `u1`). A session that names an account on
   * a provider whose URLs do not carry one cannot be verified and is refused.
   */
  account?: string;
  /** Registry-linked coordinator only: the active coordinator generation (#31). Display, and moves the tab on rollover. */
  generation?: number;
  /** Registry-linked researcher only: the owner-written role (display only, never a URL). */
  roleText?: string;
  /**
   * Opening is refused for now, whatever the trigger: a coordinator rollover
   * is capturing the new conversation and must not be raced (#31).
   */
  hold?: SessionTabHold;
}

export type SessionTabHold = 'rollover_in_progress';

export interface SessionTabProject {
  id: string;
  name: string;
  enabled: boolean;
  /** Finished or archived projects are never opened by default. */
  archived?: boolean;
  sessions: ConfiguredSessionTab[];
}

export interface ExistingSessionTab {
  id: number;
  url: string;
}

export type SessionTabState = 'open' | 'missing' | 'needs_attention';
export type SessionTabAttention = 'login' | 'captcha' | 'unexpected_navigation' | 'blocked_by_policy' | 'load_failed';

/** Local-only record of which tab shows a session. Carries a non-reversible conversation reference, never the URL. */
export interface SessionTabAssociation {
  projectId: string;
  sessionId: string;
  /** `platform#hash` of the conversation the tab was opened for (see isolation.ts). A rollover changes it. */
  ref: string;
  tabId?: number;
  /** The extension created this tab, so it may close it. Tabs the user opened are never closed. */
  owned: boolean;
  state: SessionTabState;
  attention?: SessionTabAttention;
  /** Registry-linked coordinator: the generation this association is for. */
  generation?: number;
  /**
   * Registry-linked coordinator: tabs that showed an earlier (now archived)
   * generation. They are never reopened or navigated, and are closed only by
   * an explicit owner close, and only if the extension opened them.
   */
  previous?: PreviousSessionTab[];
  updatedAt: number;
}

export interface PreviousSessionTab {
  ref: string;
  tabId: number;
  owned: boolean;
  generation?: number;
}

/** At most this many earlier-generation tabs are remembered per session. */
export const MAX_PREVIOUS_TABS = 5;

export const associationKey = (projectId: string, sessionId: string) => JSON.stringify([projectId, sessionId]);

export type SessionTabScope =
  | { kind: 'session'; projectId: string; sessionId: string }
  | { kind: 'project'; projectId: string }
  /** Several selected projects at once (restore or open selected project groups). */
  | { kind: 'projects'; projectIds: string[] }
  | { kind: 'all' };

/** Whether a project is in a scope. */
export function scopeHasProject(scope: SessionTabScope, projectId: string): boolean {
  if (scope.kind === 'all') return true;
  if (scope.kind === 'projects') return scope.projectIds.includes(projectId);
  return scope.projectId === projectId;
}

/** user: the owner clicked; save: after a configuration was saved; restore: after a restart or a closed tab. */
export type SessionTabTrigger = 'user' | 'save' | 'restore';

export interface SessionTabLimits {
  /** Hard cap on new tabs for a pasted import list, and for the legacy single-batch preflight (planSessionTabs). */
  maxPerBatch: number;
  /** Above this many new tabs, the owner must confirm the preview first (once, for every batch). */
  confirmAbove: number;
  /**
   * Safety upper bound on new tabs in one open request, however many
   * projects it covers ({@link MAX_SESSION_TABS_PER_OPEN}). Above it the open
   * is refused; below it a large open is staggered, not refused.
   */
  maxTotal: number;
  /** New tabs per staggered batch. */
  batchSize: number;
  /** Pause between staggered batches, in milliseconds. */
  batchDelayMs: number;
}

/**
 * Owner decision (2026-12-19): a standard 1 coordinator + 4 Perplexity + 4
 * Gemini project (9 tabs) opens without a confirmation; a batch above 12 new
 * tabs still waits for the owner. The one place this threshold is set.
 */
export const SESSION_TAB_CONFIRM_ABOVE = 12;

/**
 * Owner decision (2026-12-19): opening many projects at once (e.g. 6 projects
 * × 9 sessions = 54 tabs) is allowed with ONE confirmation and opens in
 * staggered batches. This hard upper bound stays as a safety net against a
 * runaway configuration: 120 tabs covers the 99-tab benchmark with room to
 * spare. The research limit of active projects (3) governs research, not
 * tab opening.
 */
export const MAX_SESSION_TABS_PER_OPEN = 120;
/** One standard project (1 coordinator + 4 Perplexity + 4 Gemini) per batch. */
export const SESSION_TAB_BATCH_SIZE = 9;
export const SESSION_TAB_BATCH_DELAY_MS = 1_000;

export const DEFAULT_SESSION_TAB_LIMITS: Readonly<SessionTabLimits> = Object.freeze({
  maxPerBatch: 30,
  confirmAbove: SESSION_TAB_CONFIRM_ABOVE,
  maxTotal: MAX_SESSION_TABS_PER_OPEN,
  batchSize: SESSION_TAB_BATCH_SIZE,
  batchDelayMs: SESSION_TAB_BATCH_DELAY_MS,
});

/** Longest tab-group title, in characters (the ellipsis included). */
export const MAX_GROUP_TITLE = 40;
/** Title used when a project name is empty or holds nothing safe to show. */
export const DEFAULT_GROUP_TITLE = 'Research';

/** Words that look like a URL, a host, an e-mail address or a long opaque ID (a Drive/Sheets ID, a token). */
const UNSAFE_WORD = /^(?:[a-z][a-z0-9+.-]*:\S+|www\.\S*|\S*\/\S*|\S+@\S+|\S+\.(?:com|net|org|io|ai|app|dev|google|test|example)\b\S*|(?=[A-Za-z0-9_-]*[0-9_-])[A-Za-z0-9_-]{20,})$/i;

/**
 * The tab-group title for a project (#66): its display name, never a URL or a
 * private ID. Control and bidi characters are removed, whitespace collapsed,
 * every word that looks like a URL, host, e-mail address or opaque ID dropped,
 * and the rest cut to {@link MAX_GROUP_TITLE} characters. Pure.
 */
export function sessionGroupTitle(name: unknown): string {
  if (typeof name !== 'string') return DEFAULT_GROUP_TITLE;
  const words = name
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !UNSAFE_WORD.test(w));
  const text = words.join(' ').trim();
  if (!text) return DEFAULT_GROUP_TITLE;
  const chars = [...text];
  return chars.length <= MAX_GROUP_TITLE ? text : `${chars.slice(0, MAX_GROUP_TITLE - 1).join('').trimEnd()}…`;
}

export type SessionTabAction =
  | { kind: 'reuse'; projectId: string; sessionId: string; tabId: number; focus?: boolean }
  | { kind: 'open'; projectId: string; sessionId: string; url: string; active: boolean; group?: string };

export type SessionTabRejection = 'invalid_url' | 'wrong_account' | 'duplicate_session' | 'duplicate_conversation' | 'ambiguous_tabs' | 'missing_identity';
export type SessionTabSkip = 'disabled' | 'archived' | 'needs_attention' | 'not_associated' | 'restore_off' | 'rollover_in_progress';

export interface SessionTabPreviewRow {
  projectId: string;
  projectName: string;
  sessionId: string;
  label: string;
  role: SessionRole;
  platform: LoopPlatform;
  /** Non-reversible conversation reference, safe to display and log. */
  ref: string;
  /** Coordinator generation, for registry-linked projects. */
  generation?: number;
  action: 'open' | 'reuse' | 'skip' | 'reject';
  reason?: SessionTabRejection | SessionTabSkip;
  tabId?: number;
}

export interface OpenSessionsPlan {
  ok: boolean;
  /** Present when ok is false. */
  reason?: string;
  actions: SessionTabAction[];
  preview: SessionTabPreviewRow[];
  newTabs: number;
  /** The owner must confirm the preview before anything is opened. */
  requiresConfirmation: boolean;
  /** Project id → tab-group title ({@link sessionGroupTitle}), for the projects whose new tabs are grouped. */
  groups: Record<string, string>;
  /** For the owner, when the plan is ok but some session was held back (a coordinator rollover). Never a URL. */
  notice?: string;
}

export interface OpenSessionsInput {
  projects: readonly SessionTabProject[];
  scope: SessionTabScope;
  existingTabs: readonly ExistingSessionTab[];
  associations?: readonly SessionTabAssociation[];
  preferences: Readonly<SessionTabPreferences>;
  trigger: SessionTabTrigger;
  /** Explicit owner request only: open a new tab even if one already shows the conversation. */
  forceNewTab?: boolean;
  /** Explicit owner request for a single session only: open it even if disabled or archived. */
  includeDisabled?: boolean;
  limits?: Partial<SessionTabLimits>;
}

/** Account a conversation belongs to, when the provider encodes it in the URL. */
export function accountOf(id: ConversationIdentity): string | undefined {
  if (id.platform !== 'gemini') return undefined;
  return /^(u\d{1,2}):/.exec(id.key)?.[1];
}

const REASON_TEXT: Record<SessionTabRejection, string> = {
  invalid_url: 'A configured conversation link is not an HTTPS conversation on its provider.',
  wrong_account: 'A conversation does not belong to the expected account.',
  duplicate_session: 'A session is configured twice.',
  duplicate_conversation: 'A conversation is assigned to more than one session.',
  ambiguous_tabs: 'Several tabs show the same conversation; close the extra tabs first.',
  missing_identity: 'A session has no project or session identity.',
};

export const ROLLOVER_HOLD_TEXT = 'A coordinator rollover is in progress: the coordinator tab is not opened until the new coordinator is activated or the rollover is rolled back.';

const roleOf = (s: ConfiguredSessionTab): SessionRole => s.role ?? (s.sessionId === 'coordinator' ? 'coordinator' : 'researcher');

function inScope(scope: SessionTabScope, projectId: string, sessionId: string): boolean {
  if (scope.kind === 'session') return scope.projectId === projectId && scope.sessionId === sessionId;
  return scopeHasProject(scope, projectId);
}

/**
 * Plans opening configured sessions. Rejects the whole batch when any session
 * in scope is invalid, on the wrong account, duplicated or ambiguous, so a
 * misconfiguration never opens half a project. Conversations are checked
 * against every active project, not only the ones in scope.
 */
export function planOpenSessions(input: OpenSessionsInput): OpenSessionsPlan {
  const limits = { ...DEFAULT_SESSION_TAB_LIMITS, ...input.limits };
  const prefs = input.preferences;
  const explicit = input.trigger === 'user';
  const single = input.scope.kind === 'session';
  const force = explicit && input.forceNewTab === true;
  const assoc = new Map((input.associations ?? []).map((a) => [associationKey(a.projectId, a.sessionId), a]));
  const empty: OpenSessionsPlan = { ok: true, actions: [], preview: [], newTabs: 0, requiresConfirmation: false, groups: {} };

  if ([limits.maxPerBatch, limits.confirmAbove, limits.maxTotal, limits.batchDelayMs].some((n) => !Number.isSafeInteger(n) || n < 0) || !Number.isSafeInteger(limits.batchSize) || limits.batchSize < 1) {
    return { ...empty, ok: false, reason: 'Invalid tab limits.' };
  }

  // Conversation ownership across every active project: a conversation belongs to one session.
  const owners = new Map<string, string[]>();
  const seenSessions = new Map<string, number>();
  for (const p of input.projects) {
    for (const s of p.sessions) {
      const k = associationKey(p.id, s.sessionId);
      seenSessions.set(k, (seenSessions.get(k) ?? 0) + 1);
      if (!p.enabled || p.archived || !s.enabled || s.archived) continue;
      const id = conversationIdentity(s.url);
      if (!id) continue;
      const ck = `${id.platform}:${id.key}`;
      owners.set(ck, [...(owners.get(ck) ?? []), k]);
    }
  }

  const preview: SessionTabPreviewRow[] = [];
  const actions: SessionTabAction[] = [];
  const groups: Record<string, string> = {};
  let firstRejection: SessionTabRejection | undefined;
  let newTabs = 0;
  let focused = false;
  let held = false;

  for (const p of input.projects) {
    for (const s of p.sessions) {
      if (s.projectId !== p.id || !inScope(input.scope, p.id, s.sessionId)) continue;
      const row: SessionTabPreviewRow = {
        projectId: p.id,
        projectName: p.name,
        sessionId: s.sessionId,
        label: s.label ?? s.sessionId,
        role: roleOf(s),
        platform: s.platform,
        ref: conversationRef(s.url),
        ...(s.generation !== undefined && { generation: s.generation }),
        action: 'skip',
      };
      preview.push(row);
      const reject = (reason: SessionTabRejection) => {
        row.action = 'reject';
        row.reason = reason;
        firstRejection ??= reason;
      };
      const skip = (reason: SessionTabSkip) => {
        row.reason = reason;
      };

      if (s.hold) {
        // Even an explicit request waits: the rollover owns the coordinator until it finishes.
        skip(s.hold);
        held = true;
        continue;
      }
      const override = explicit && single && input.includeDisabled === true;
      if (!override && (!p.enabled || !s.enabled)) {
        skip('disabled');
        continue;
      }
      if (!override && (p.archived || s.archived)) {
        skip('archived');
        continue;
      }
      if (!p.id.trim() || !s.sessionId.trim()) {
        reject('missing_identity');
        continue;
      }
      if ((seenSessions.get(associationKey(p.id, s.sessionId)) ?? 0) > 1) {
        reject('duplicate_session');
        continue;
      }
      const checked = checkLoopConversationUrl(s.platform, s.url);
      const id = 'url' in checked ? conversationIdentity(checked.url) : undefined;
      if (!('url' in checked) || !id) {
        reject('invalid_url');
        continue;
      }
      if (s.account !== undefined && accountOf(id) !== s.account) {
        reject('wrong_account');
        continue;
      }
      if ((owners.get(`${id.platform}:${id.key}`)?.length ?? 0) > 1) {
        reject('duplicate_conversation');
        continue;
      }

      const a = assoc.get(associationKey(p.id, s.sessionId));
      const current = a && a.ref === row.ref ? a : undefined;
      if (current?.state === 'needs_attention' && !explicit) {
        skip('needs_attention');
        continue;
      }
      const matches = input.existingTabs.filter((t) => sameConversation(t.url, checked.url));
      const known = current?.tabId !== undefined ? matches.find((t) => t.id === current.tabId) : undefined;

      if (input.trigger === 'restore' && !current) {
        // Restore only brings back sessions that had a tab.
        skip('not_associated');
        continue;
      }

      const wantFocus = explicit && single && !prefs.openInBackground && !focused;
      if (!force) {
        // Automatic opening never adds a second tab on a conversation; the preference governs explicit opens.
        const reuseAllowed = prefs.reuseExistingTabs || !explicit;
        const reuse = known ?? (reuseAllowed && matches.length === 1 ? matches[0] : undefined);
        if (!known && matches.length > 1 && reuseAllowed) {
          reject('ambiguous_tabs');
          continue;
        }
        if (reuse) {
          row.action = 'reuse';
          row.tabId = reuse.id;
          actions.push({ kind: 'reuse', projectId: p.id, sessionId: s.sessionId, tabId: reuse.id, ...(wantFocus && { focus: true }) });
          if (wantFocus) focused = true;
          continue;
        }
      }
      if (input.trigger === 'restore' && !prefs.restoreMissingTabs) {
        skip('restore_off');
        continue;
      }
      row.action = 'open';
      newTabs++;
      const group = prefs.groupByProject ? p.id : undefined;
      if (group) groups[p.id] = sessionGroupTitle(p.name);
      actions.push({ kind: 'open', projectId: p.id, sessionId: s.sessionId, url: checked.url, active: wantFocus, ...(group && { group }) });
      if (wantFocus) focused = true;
    }
  }

  if (held && single && actions.length === 0 && !firstRejection) return { ok: false, reason: ROLLOVER_HOLD_TEXT, actions: [], preview, newTabs: 0, requiresConfirmation: false, groups: {} };
  if (firstRejection) return { ok: false, reason: REASON_TEXT[firstRejection], actions: [], preview, newTabs: 0, requiresConfirmation: false, groups: {} };
  if (newTabs > limits.maxTotal) {
    return { ok: false, reason: `Opening ${newTabs} tabs at once exceeds the safety limit of ${limits.maxTotal}. Open fewer projects at a time.`, actions: [], preview, newTabs, requiresConfirmation: false, groups: {} };
  }
  return { ok: true, actions, preview, newTabs, requiresConfirmation: newTabs > limits.confirmAbove, groups, ...(held && { notice: ROLLOVER_HOLD_TEXT }) };
}

export type SessionTabPlan = { ok: true; actions: SessionTabAction[] } | { ok: false; reason: string };

/**
 * Single-batch preflight (first version, PR #67): a flat session list with a
 * strict new-tab budget. Kept for callers that already hold the roster; new
 * code should use planOpenSessions.
 */
export function planSessionTabs(
  sessions: readonly ConfiguredSessionTab[],
  existing: readonly ExistingSessionTab[],
  preferences: Readonly<SessionTabPreferences>,
  maxNewTabs: number,
): SessionTabPlan {
  if (!Number.isSafeInteger(maxNewTabs) || maxNewTabs < 0) return { ok: false, reason: 'Invalid tab budget.' };
  const byProject = new Map<string, ConfiguredSessionTab[]>();
  for (const s of sessions) byProject.set(s.projectId, [...(byProject.get(s.projectId) ?? []), s]);
  const projects: SessionTabProject[] = [...byProject].map(([id, list]) => ({ id, name: id, enabled: true, sessions: list }));
  const plan = planOpenSessions({ projects, scope: { kind: 'all' }, existingTabs: existing, preferences: { ...preferences, groupByProject: false }, trigger: 'save', limits: { maxTotal: maxNewTabs, confirmAbove: Number.MAX_SAFE_INTEGER } });
  if (!plan.ok) return { ok: false, reason: plan.reason ?? 'Session tab preflight failed.' };
  // Save-time opening never focuses; keep the caller's background preference visible on each action.
  return { ok: true, actions: plan.actions.map((a) => (a.kind === 'open' ? { ...a, active: !preferences.openInBackground } : a)) };
}
