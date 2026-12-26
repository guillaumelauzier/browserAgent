/**
 * Research pool scheduler (issue #36).
 *
 * Decides which queued assignments start next across every project sharing the
 * researcher pool. Deterministic and pure: `planDispatch` reads a state and
 * returns a plan; `commitDispatch` / `markFinished` / `applyCooldown` return
 * new states. The persisted state (./SchedulerStateStore below) holds the
 * queue, running work, cooldowns and budget windows so a restart resumes where
 * it stopped.
 *
 * Rules:
 *  - Fairness: projects are served round-robin, least recently served first
 *    (ties by project ID); one start per project per round, so a project with a
 *    long queue cannot starve the others.
 *  - Per-provider budgets: at most `maxConcurrent` running and `maxPerWindow`
 *    starts in any sliding `windowMs`, counted across every project; and,
 *    when set, at most `maxConcurrentPerAccount` running on one signed-in
 *    account (`accountKeyOf`: a Gemini `/u/N` index, else the provider).
 *  - Cooldowns are pool-wide: a conversation, account or provider cooldown
 *    holds that conversation/account/provider for every project sharing the
 *    scheduler state, whichever project's researcher hit the limit.
 *  - Per-project parallelism: at most `maxParallelPerProject` running.
 *  - Researcher affinity: an item is bound to its researcher's own
 *    conversation (from the wave's roster snapshot) and is never reassigned.
 *  - A conversation runs one item at a time and is never picked while leased
 *    (./leases.ts), cooling down (quota), or while its researcher is blocked.
 *  - Blocked agents, blocked projects and cooling providers only hold back
 *    their own items: other items, projects and providers keep going.
 *  - Waves: only assignments for researchers in the wave's frozen roster are
 *    accepted; researchers added later are eligible from the next wave.
 */
import { STORES, requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import { isMisclassifiedDraftQuota } from './adapters/notices';
import type { WaveEnvelope } from './assignmentProtocol';
import type { ConversationLease, LeaseStore } from './leases';
import { RESEARCHER_PROVIDERS, type ResearcherProvider, type RosterSnapshot } from './registry';

export const SCHEDULER_SCHEMA_VERSION = 1 as const;

export const SCHEDULER_LIMITS = {
  maxQueue: 5_000,
  maxEnqueuedWaves: 2_000,
  maxCooldownMs: 7 * 24 * 60 * 60 * 1_000,
};

export interface WorkItem {
  /** `projectId/waveId/assignmentId`. */
  id: string;
  projectId: string;
  waveId: string;
  assignmentId: string;
  agentId: string;
  provider: ResearcherProvider;
  conversationKey: string;
  /** From the roster snapshot (0–100); higher first within a project. */
  priority: number;
  enqueuedAt: number;
}

export interface RunningItem {
  item: WorkItem;
  startedAt: number;
}

export interface ProviderBudget {
  maxConcurrent: number;
  maxPerWindow: number;
  windowMs: number;
  /** Optional: at most this many running at once on one account of this provider (all projects). */
  maxConcurrentPerAccount?: number;
}

export interface SchedulerConfig {
  budgets: Record<ResearcherProvider, ProviderBudget>;
  maxParallelPerProject: number;
  /** Upper bound on starts per plan (all projects). */
  maxStartsPerTick: number;
  /**
   * Owner decision 2026-12-19: research loops that may be active at once
   * (default 3). Applied by the engine's project admission
   * (src/research/loop/projectAdmission.ts); planDispatch ignores it.
   */
  maxActiveProjects?: number;
  /**
   * Page actions that type or click Send in research conversations at once,
   * across every project (default 4). Applied by the research loop's chat
   * driver limiter (src/research/loop/chatActionLimiter.ts); planDispatch ignores it.
   */
  maxConcurrentBrowserActions?: number;
  /** Read-only page inspections of research conversations at once (default 8). Same limiter. */
  maxConcurrentInspections?: number;
  /**
   * Local model calls made by research-layer code at once (default 1). The
   * research loop makes none for dispatch or monitoring; the limiter
   * (src/research/loop/localInferenceLimit.ts) is for research-layer callers only.
   */
  maxLocalInference?: number;
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  budgets: {
    // Owner decision 2026-12-19: a shared cap across every project, 8 Perplexity + 8 Gemini at once (editable 1–16); extra work queues.
    perplexity: { maxConcurrent: 8, maxPerWindow: 20, windowMs: 60 * 60 * 1_000 },
    gemini: { maxConcurrent: 8, maxPerWindow: 20, windowMs: 60 * 60 * 1_000 },
  },
  // Owner decision 2026-12-19: a full 4+4 wave runs at once. Provider-wide limits still apply.
  maxParallelPerProject: 8,
  maxStartsPerTick: 8,
  maxActiveProjects: 3,
  maxConcurrentBrowserActions: 4,
  maxConcurrentInspections: 8,
  maxLocalInference: 1,
};

export type CooldownScope = 'provider' | 'account' | 'conversation';

/**
 * The signed-in account a conversation runs on: `gemini:u<N>` for Gemini (the
 * `/u/N` index in its address, u0 when absent), else the provider itself (one
 * signed-in account per provider in this browser profile). Used to share a
 * usage limit or a concurrency cap between conversations, and projects, on
 * the same account. Never used to switch accounts.
 */
export function accountKeyOf(conversationKey: string): string {
  const i = conversationKey.indexOf(':');
  const platform = i < 0 ? conversationKey : conversationKey.slice(0, i);
  if (platform !== 'gemini') return platform;
  return `gemini:${conversationKey.slice(i + 1).match(/^(u\d{1,2}):/)?.[1] ?? 'u0'}`;
}

export interface Cooldown {
  scope: CooldownScope;
  /** Provider name, account key (`accountKeyOf`) or conversation key. */
  key: string;
  until: number;
  reason: string;
}

/** Ignore only direct Perplexity conversation holds whose persisted evidence
 * positively identifies the old draft-length misclassification. Account and
 * provider holds (including inferred/shared holds) are preserved.
 */
function isInvalidDraftCooldown(c: Cooldown): boolean {
  return c.scope === 'conversation' && c.key.startsWith('perplexity:') && isMisclassifiedDraftQuota(c.reason);
}

function liveCooldown(c: Cooldown, now: number): boolean {
  return c.until > now && !isInvalidDraftCooldown(c);
}

export interface BlockedAgent {
  projectId: string;
  agentId: string;
  reason: string;
}

export interface SchedulerState {
  schemaVersion: typeof SCHEDULER_SCHEMA_VERSION;
  /** Compare-and-set counter for the store. */
  revision: number;
  queue: WorkItem[];
  running: RunningItem[];
  cooldowns: Cooldown[];
  /** Recent starts, for the per-provider sliding windows. */
  starts: { provider: ResearcherProvider; at: number }[];
  /** Serve sequence number of each project's latest start (fairness). */
  lastServed: Record<string, number>;
  serveSeq: number;
  blockedAgents: BlockedAgent[];
  blockedProjects: string[];
  /** `projectId/waveId` of waves already enqueued (duplicate guard). */
  enqueuedWaves: string[];
}

export class SchedulerError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid' | 'roster' | 'duplicate' | 'cross_project' | 'conflict' | 'full',
  ) {
    super(message);
    this.name = 'SchedulerError';
  }
}

export function emptySchedulerState(): SchedulerState {
  return { schemaVersion: SCHEDULER_SCHEMA_VERSION, revision: 0, queue: [], running: [], cooldowns: [], starts: [], lastServed: {}, serveSeq: 0, blockedAgents: [], blockedProjects: [], enqueuedWaves: [] };
}

export const workItemId = (projectId: string, waveId: string, assignmentId: string) => `${projectId}/${waveId}/${assignmentId}`;

const clone = (s: SchedulerState): SchedulerState => structuredClone(s);

export function validateConfig(c: SchedulerConfig): string[] {
  const out: string[] = [];
  const nat = (v: number) => Number.isInteger(v) && v >= 0;
  for (const p of RESEARCHER_PROVIDERS) {
    const b = c.budgets[p];
    if (!b) out.push(`No budget for ${p}.`);
    else if (!nat(b.maxConcurrent) || !nat(b.maxPerWindow) || !Number.isInteger(b.windowMs) || b.windowMs < 1 || (b.maxConcurrentPerAccount !== undefined && !nat(b.maxConcurrentPerAccount))) out.push(`The ${p} budget is not valid.`);
  }
  if (!Number.isInteger(c.maxParallelPerProject) || c.maxParallelPerProject < 1) out.push('Per-project parallelism must be at least 1.');
  if (!Number.isInteger(c.maxStartsPerTick) || c.maxStartsPerTick < 1) out.push('Starts per tick must be at least 1.');
  if (c.maxActiveProjects !== undefined && (!Number.isInteger(c.maxActiveProjects) || c.maxActiveProjects < 1)) out.push('Active projects must be at least 1.');
  for (const [k, label] of [['maxConcurrentBrowserActions', 'Browser actions'], ['maxConcurrentInspections', 'Page inspections'], ['maxLocalInference', 'Local model calls']] as const) {
    const v = c[k];
    if (v !== undefined && (!Number.isInteger(v) || v < 1)) out.push(`${label} at once must be at least 1.`);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Waves                                                               */
/* ------------------------------------------------------------------ */

/**
 * Queues a validated wave against its frozen roster snapshot. Every assignment
 * must name a researcher in the snapshot with the same provider; the item is
 * bound to that researcher's conversation. Refuses a wave already enqueued and
 * a conversation queued or running for another project.
 */
export function enqueueWave(state: SchedulerState, envelope: WaveEnvelope, roster: RosterSnapshot, now: number): SchedulerState {
  if (envelope.projectId !== roster.projectId) throw new SchedulerError('The wave belongs to a different project than its roster.', 'roster');
  if (envelope.waveId !== roster.waveId) throw new SchedulerError('The wave does not match its roster snapshot.', 'roster');
  const waveKey = `${envelope.projectId}/${envelope.waveId}`;
  if (state.enqueuedWaves.includes(waveKey)) throw new SchedulerError(`Wave "${envelope.waveId}" was already queued.`, 'duplicate');
  if (state.queue.length + envelope.assignments.length > SCHEDULER_LIMITS.maxQueue) throw new SchedulerError('The research queue is full.', 'full');

  const byAgent = new Map(roster.agents.map((a) => [a.agentId, a]));
  const otherProjects = new Map<string, string>();
  for (const it of [...state.queue, ...state.running.map((r) => r.item)]) if (it.projectId !== envelope.projectId) otherProjects.set(it.conversationKey, it.projectId);
  const existing = new Set([...state.queue, ...state.running.map((r) => r.item)].map((i) => i.id));

  const items: WorkItem[] = [];
  for (const a of envelope.assignments) {
    const entry = byAgent.get(a.agentId);
    if (!entry) throw new SchedulerError(`Researcher "${a.agentId}" is not in the roster of wave "${envelope.waveId}".`, 'roster');
    if (entry.provider !== a.provider) throw new SchedulerError(`Researcher "${a.agentId}" is not a ${a.provider} researcher.`, 'roster');
    if (otherProjects.has(entry.conversationKey)) throw new SchedulerError(`The conversation of "${a.agentId}" is in use by another project.`, 'cross_project');
    const id = workItemId(envelope.projectId, envelope.waveId, a.assignmentId);
    if (existing.has(id)) throw new SchedulerError(`Assignment "${a.assignmentId}" is already queued.`, 'duplicate');
    existing.add(id);
    items.push({ id, projectId: envelope.projectId, waveId: envelope.waveId, assignmentId: a.assignmentId, agentId: a.agentId, provider: entry.provider, conversationKey: entry.conversationKey, priority: entry.priority, enqueuedAt: now });
  }
  const next = clone(state);
  next.queue.push(...items);
  next.enqueuedWaves.push(waveKey);
  if (next.enqueuedWaves.length > SCHEDULER_LIMITS.maxEnqueuedWaves) next.enqueuedWaves.splice(0, next.enqueuedWaves.length - SCHEDULER_LIMITS.maxEnqueuedWaves);
  return next;
}

/* ------------------------------------------------------------------ */
/* Planning                                                            */
/* ------------------------------------------------------------------ */

export type DeferReason =
  | 'project_blocked'
  | 'agent_blocked'
  | 'conversation_cooldown'
  | 'account_cooldown'
  | 'provider_cooldown'
  | 'conversation_busy'
  | 'provider_concurrency'
  | 'account_concurrency'
  | 'provider_window'
  | 'project_parallelism'
  | 'tick_limit';

export interface DispatchPlan {
  /** Items to start now, in order. */
  start: WorkItem[];
  /** Why each other queued item waits (first reason found). */
  deferred: { itemId: string; reason: DeferReason }[];
}

const byProjectOrder = (a: WorkItem, b: WorkItem) => b.priority - a.priority || a.enqueuedAt - b.enqueuedAt || (a.assignmentId < b.assignmentId ? -1 : a.assignmentId > b.assignmentId ? 1 : 0);

/**
 * The next items to start. `leases` are the live conversation leases (any
 * holder): a leased conversation is busy even if this scheduler did not start
 * it. Pure: does not change `state`.
 */
export function planDispatch(state: SchedulerState, config: SchedulerConfig, now: number, leases: readonly Pick<ConversationLease, 'conversationKey' | 'expiresAt'>[] = []): DispatchPlan {
  const problems = validateConfig(config);
  if (problems.length) throw new SchedulerError(problems[0]!, 'invalid');

  const blockedProjects = new Set(state.blockedProjects);
  const blockedAgents = new Set(state.blockedAgents.map((b) => `${b.projectId}/${b.agentId}`));
  const cooling = new Set(state.cooldowns.filter((c) => liveCooldown(c, now)).map((c) => `${c.scope}:${c.key}`));
  const busy = new Set([...state.running.map((r) => r.item.conversationKey), ...leases.filter((l) => l.expiresAt > now).map((l) => l.conversationKey)]);

  const runningByProvider = new Map<ResearcherProvider, number>();
  const runningByProject = new Map<string, number>();
  const runningByAccount = new Map<string, number>();
  for (const { item } of state.running) {
    runningByProvider.set(item.provider, (runningByProvider.get(item.provider) ?? 0) + 1);
    runningByAccount.set(accountKeyOf(item.conversationKey), (runningByAccount.get(accountKeyOf(item.conversationKey)) ?? 0) + 1);
    runningByProject.set(item.projectId, (runningByProject.get(item.projectId) ?? 0) + 1);
  }
  const windowStarts = new Map<ResearcherProvider, number>();
  for (const s of state.starts) {
    const b = config.budgets[s.provider];
    if (b && s.at > now - b.windowMs) windowStarts.set(s.provider, (windowStarts.get(s.provider) ?? 0) + 1);
  }

  const deferred = new Map<string, DeferReason>();
  const eligible = new Map<string, WorkItem[]>();
  for (const it of state.queue) {
    const reason: DeferReason | undefined = blockedProjects.has(it.projectId)
      ? 'project_blocked'
      : blockedAgents.has(`${it.projectId}/${it.agentId}`)
        ? 'agent_blocked'
        : cooling.has(`conversation:${it.conversationKey}`)
          ? 'conversation_cooldown'
          : cooling.has(`account:${accountKeyOf(it.conversationKey)}`)
            ? 'account_cooldown'
            : cooling.has(`provider:${it.provider}`)
            ? 'provider_cooldown'
            : busy.has(it.conversationKey)
              ? 'conversation_busy'
              : undefined;
    if (reason) deferred.set(it.id, reason);
    else {
      const list = eligible.get(it.projectId) ?? [];
      list.push(it);
      eligible.set(it.projectId, list);
    }
  }
  for (const list of eligible.values()) list.sort(byProjectOrder);

  // Least recently served project first; never-served before served; ties by ID.
  const projects = [...eligible.keys()].sort((a, b) => (state.lastServed[a] ?? -1) - (state.lastServed[b] ?? -1) || (a < b ? -1 : a > b ? 1 : 0));
  const start: WorkItem[] = [];
  const taken = new Set<string>();

  const fits = (it: WorkItem): DeferReason | undefined => {
    if (taken.has(it.conversationKey)) return 'conversation_busy';
    if ((runningByProject.get(it.projectId) ?? 0) >= config.maxParallelPerProject) return 'project_parallelism';
    const b = config.budgets[it.provider];
    if ((runningByProvider.get(it.provider) ?? 0) >= b.maxConcurrent) return 'provider_concurrency';
    if (b.maxConcurrentPerAccount !== undefined && (runningByAccount.get(accountKeyOf(it.conversationKey)) ?? 0) >= b.maxConcurrentPerAccount) return 'account_concurrency';
    if ((windowStarts.get(it.provider) ?? 0) >= b.maxPerWindow) return 'provider_window';
    return undefined;
  };

  let progress = true;
  while (progress && start.length < config.maxStartsPerTick) {
    progress = false;
    for (const pid of projects) {
      if (start.length >= config.maxStartsPerTick) break;
      const list = eligible.get(pid)!;
      const idx = list.findIndex((it) => !fits(it));
      if (idx < 0) continue;
      const it = list.splice(idx, 1)[0]!;
      start.push(it);
      taken.add(it.conversationKey);
      runningByProject.set(pid, (runningByProject.get(pid) ?? 0) + 1);
      runningByProvider.set(it.provider, (runningByProvider.get(it.provider) ?? 0) + 1);
      runningByAccount.set(accountKeyOf(it.conversationKey), (runningByAccount.get(accountKeyOf(it.conversationKey)) ?? 0) + 1);
      windowStarts.set(it.provider, (windowStarts.get(it.provider) ?? 0) + 1);
      progress = true;
    }
  }
  for (const list of eligible.values()) for (const it of list) deferred.set(it.id, fits(it) ?? 'tick_limit');

  return { start, deferred: state.queue.filter((it) => deferred.has(it.id)).map((it) => ({ itemId: it.id, reason: deferred.get(it.id)! })) };
}

/**
 * The state to plan from when some projects cannot start work now (paused,
 * held for the owner, stopped, or waiting for a project slot): one of them
 * never stands in line before a project that can. `canStart` says which
 * projects are being stepped.
 *
 *  - Their queued items are left out: they stay queued, in the same place, and
 *    count again as soon as the project continues.
 *  - Their running items keep their slot while the conversation's lease is
 *    live (that research may still be running at the provider), and stop
 *    counting once it has expired.
 *
 * For planning only: never store the result.
 */
export function planningView(state: SchedulerState, canStart: (projectId: string) => boolean, live: readonly Pick<ConversationLease, 'conversationKey' | 'projectId' | 'expiresAt'>[], now: number): SchedulerState {
  const held = new Set(live.filter((l) => l.expiresAt > now).map((l) => `${l.projectId}|${l.conversationKey}`));
  return {
    ...state,
    queue: state.queue.filter((it) => canStart(it.projectId)),
    running: state.running.filter(({ item }) => canStart(item.projectId) || held.has(`${item.projectId}|${item.conversationKey}`)),
  };
}

export type HeldAgent = Pick<BlockedAgent, 'projectId' | 'agentId'>;

/**
 * The state to plan from while some researchers wait for the owner (#157): their
 * queued items keep their place but are never planned, so they take no slot
 * from others. For planning only: never store the result.
 */
export function withHeldAgents(state: SchedulerState, held: readonly HeldAgent[]): SchedulerState {
  return held.length ? { ...state, blockedAgents: [...state.blockedAgents, ...held.map((h) => ({ ...h, reason: 'Waits for a human-verification check.' }))] } : state;
}

/** Moves started items from the queue to running and records the starts. Prunes expired cooldowns and old window entries. */
export function commitDispatch(state: SchedulerState, started: readonly WorkItem[], now: number, config: SchedulerConfig = DEFAULT_SCHEDULER_CONFIG): SchedulerState {
  const next = clone(state);
  const ids = new Set(started.map((i) => i.id));
  const queued = new Set(next.queue.map((i) => i.id));
  for (const id of ids) if (!queued.has(id)) throw new SchedulerError(`Item "${id}" is not queued.`, 'conflict');
  next.queue = next.queue.filter((i) => !ids.has(i.id));
  for (const it of started) {
    next.running.push({ item: structuredClone(it), startedAt: now });
    next.starts.push({ provider: it.provider, at: now });
    next.lastServed[it.projectId] = ++next.serveSeq;
  }
  return prune(next, now, config);
}

/** Removes a running item (done, failed or handed back). `requeue` puts it back at the front of its project. */
export function markFinished(state: SchedulerState, itemId: string, opts: { requeue?: boolean } = {}): SchedulerState {
  const next = clone(state);
  const idx = next.running.findIndex((r) => r.item.id === itemId);
  if (idx < 0) return next;
  const [r] = next.running.splice(idx, 1);
  if (opts.requeue && r) next.queue.unshift(r.item);
  return next;
}

/** Records a quota (or other) cooldown for a provider or one conversation. Keeps the later deadline. */
export function applyCooldown(state: SchedulerState, c: Cooldown, now: number): SchedulerState {
  if (!c.key || !Number.isFinite(c.until) || c.until - now > SCHEDULER_LIMITS.maxCooldownMs) throw new SchedulerError('The cooldown is not valid.', 'invalid');
  const next = clone(state);
  next.cooldowns = next.cooldowns.filter((x) => !isInvalidDraftCooldown(x));
  const cur = next.cooldowns.find((x) => x.scope === c.scope && x.key === c.key);
  if (cur) {
    if (c.until > cur.until) Object.assign(cur, { until: c.until, reason: c.reason });
  } else next.cooldowns.push({ ...c });
  return next;
}

/**
 * Records a usage-limit notice seen on one conversation (#120). The first
 * notice cools that conversation only. When another conversation on the same
 * account is already cooling down, in this project or any other sharing the
 * scheduler, the limit is the account's: an account cooldown holds every
 * conversation on it, for every project, and `siblings` (conversation keys
 * the caller knows) are cooled individually too so they show the reason. A
 * conversation already cooling keeps its first deadline. Pure.
 */
export function recordQuotaCooldown(
  state: SchedulerState,
  c: { conversationKey: string; until: number; reason: string; accountReason?: string },
  now: number,
  siblings: readonly string[] = [],
): { state: SchedulerState; scope?: 'conversation' | 'account' } {
  const live = state.cooldowns.filter((x) => liveCooldown(x, now));
  if (live.some((x) => x.scope === 'conversation' && x.key === c.conversationKey)) return { state };
  let next = applyCooldown(state, { scope: 'conversation', key: c.conversationKey, until: c.until, reason: c.reason }, now);
  const account = accountKeyOf(c.conversationKey);
  const shared = live.some((x) => (x.scope === 'account' && x.key === account) || (x.scope === 'conversation' && x.key !== c.conversationKey && accountKeyOf(x.key) === account));
  if (!shared) return { state: next, scope: 'conversation' };
  const reason = c.accountReason ?? c.reason;
  next = applyCooldown(next, { scope: 'account', key: account, until: c.until, reason }, now);
  for (const k of siblings) if (k !== c.conversationKey && accountKeyOf(k) === account) next = applyCooldown(next, { scope: 'conversation', key: k, until: c.until, reason }, now);
  return { state: next, scope: 'account' };
}

/** The live cooldown that holds a conversation (its own, its account's or its provider's), or undefined. */
export function activeCooldown(state: Pick<SchedulerState, 'cooldowns'>, conversationKey: string, provider: string, now: number): Cooldown | undefined {
  const account = accountKeyOf(conversationKey);
  return state.cooldowns.find((x) => liveCooldown(x, now) && ((x.scope === 'conversation' && x.key === conversationKey) || (x.scope === 'account' && x.key === account) || (x.scope === 'provider' && x.key === provider)));
}

/**
 * Crash recovery for running items: an item whose conversation has no live
 * lease (its worker stopped renewing and the lease expired, or it was
 * released) is put back at the front of its project's queue, keeping its
 * researcher affinity. The stale worker's fencing token is already below the
 * next grant's, so it cannot submit (./leases.ts). Pure; returns the items
 * reclaimed.
 */
export function reclaimStale(state: SchedulerState, live: readonly Pick<ConversationLease, 'conversationKey' | 'projectId' | 'expiresAt'>[], now: number): { state: SchedulerState; reclaimed: WorkItem[] } {
  const held = new Set(live.filter((l) => l.expiresAt > now).map((l) => `${l.projectId}|${l.conversationKey}`));
  const stale = state.running.filter((r) => !held.has(`${r.item.projectId}|${r.item.conversationKey}`)).map((r) => r.item);
  let next = state;
  for (const it of stale) next = markFinished(next, it.id, { requeue: true });
  return { state: stale.length ? next : clone(state), reclaimed: stale.map((i) => structuredClone(i)) };
}

export function blockAgent(state: SchedulerState, b: BlockedAgent): SchedulerState {
  const next = clone(state);
  if (!next.blockedAgents.some((x) => x.projectId === b.projectId && x.agentId === b.agentId)) next.blockedAgents.push({ ...b });
  return next;
}

export function unblockAgent(state: SchedulerState, projectId: string, agentId: string): SchedulerState {
  const next = clone(state);
  next.blockedAgents = next.blockedAgents.filter((x) => !(x.projectId === projectId && x.agentId === agentId));
  return next;
}

export function setProjectBlocked(state: SchedulerState, projectId: string, blocked: boolean): SchedulerState {
  const next = clone(state);
  next.blockedProjects = next.blockedProjects.filter((p) => p !== projectId);
  if (blocked) next.blockedProjects.push(projectId);
  return next;
}

function prune(s: SchedulerState, now: number, config: SchedulerConfig): SchedulerState {
  const maxWindow = Math.max(...RESEARCHER_PROVIDERS.map((p) => config.budgets[p]?.windowMs ?? 0));
  s.cooldowns = s.cooldowns.filter((c) => liveCooldown(c, now));
  s.starts = s.starts.filter((x) => x.at > now - maxWindow);
  return s;
}

/**
 * Acquires the conversation lease of each planned item. Items whose lease is
 * held elsewhere (another worker raced us) are returned in `lost` and stay
 * queued. Commit only `started`.
 */
export async function acquireForPlan(plan: DispatchPlan, leases: Pick<LeaseStore, 'acquire'>, holder: string, now: number, ttlMs: number): Promise<{ started: { item: WorkItem; lease: ConversationLease }[]; lost: WorkItem[] }> {
  const started: { item: WorkItem; lease: ConversationLease }[] = [];
  const lost: WorkItem[] = [];
  for (const item of plan.start) {
    const r = await leases.acquire({ conversationKey: item.conversationKey, projectId: item.projectId, agentId: item.agentId, holder, now, ttlMs });
    if (r.ok) started.push({ item, lease: r.lease });
    else lost.push(item);
  }
  return { started, lost };
}

/* ------------------------------------------------------------------ */
/* Persistence                                                         */
/* ------------------------------------------------------------------ */

export function validateSchedulerState(s: unknown): s is SchedulerState {
  if (!s || typeof s !== 'object') return false;
  const o = s as Partial<SchedulerState>;
  return (
    o.schemaVersion === SCHEDULER_SCHEMA_VERSION &&
    Number.isInteger(o.revision) &&
    Number.isInteger(o.serveSeq) &&
    Array.isArray(o.queue) &&
    Array.isArray(o.running) &&
    Array.isArray(o.cooldowns) &&
    Array.isArray(o.starts) &&
    Array.isArray(o.blockedAgents) &&
    Array.isArray(o.blockedProjects) &&
    Array.isArray(o.enqueuedWaves) &&
    !!o.lastServed &&
    typeof o.lastServed === 'object' &&
    o.queue.every((i) => i && typeof i.id === 'string' && typeof i.conversationKey === 'string' && (RESEARCHER_PROVIDERS as readonly string[]).includes(i.provider))
  );
}

/** Durable scheduler state with compare-and-set on `revision` (local only, #44). */
export interface SchedulerStateStore {
  load(poolId?: string): Promise<SchedulerState | undefined>;
  /** Saves when the stored revision equals `state.revision` (or nothing is stored and it is 0). Returns the stored state (revision + 1). */
  save(state: SchedulerState, poolId?: string): Promise<SchedulerState>;
}

export const schedulerRecordId = (poolId = 'default') => `scheduler:${poolId}`;

interface SchedulerRecord {
  id: string;
  kind: 'scheduler';
  state: SchedulerState;
}

function prepareSave(cur: SchedulerState | undefined, state: SchedulerState): SchedulerState {
  if (!validateSchedulerState(state)) throw new SchedulerError('The scheduler state is not valid.', 'invalid');
  const expected = cur?.revision ?? 0;
  if (state.revision !== expected) throw new SchedulerError(`The scheduler state was changed elsewhere (revision ${expected}, expected ${state.revision}).`, 'conflict');
  return { ...structuredClone(state), revision: expected + 1 };
}

export class MemorySchedulerStateStore implements SchedulerStateStore {
  readonly states = new Map<string, SchedulerState>();
  async load(poolId?: string) {
    const s = this.states.get(schedulerRecordId(poolId));
    return s ? structuredClone(s) : undefined;
  }
  async save(state: SchedulerState, poolId?: string) {
    const id = schedulerRecordId(poolId);
    const stored = prepareSave(this.states.get(id), state);
    this.states.set(id, structuredClone(stored));
    return structuredClone(stored);
  }
}

export class IndexedDbSchedulerStateStore implements SchedulerStateStore {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}

  async load(poolId?: string) {
    const db = await this.getDb();
    const rec = (await requestToPromise(db.transaction(STORES.orchestrationState, 'readonly').objectStore(STORES.orchestrationState).get(schedulerRecordId(poolId)))) as SchedulerRecord | undefined;
    if (!rec) return undefined;
    if (!validateSchedulerState(rec.state)) throw new SchedulerError('The stored scheduler state is damaged.', 'invalid');
    return rec.state;
  }
  async save(state: SchedulerState, poolId?: string) {
    const db = await this.getDb();
    const tx = db.transaction(STORES.orchestrationState, 'readwrite');
    const store = tx.objectStore(STORES.orchestrationState);
    const id = schedulerRecordId(poolId);
    const rec = (await requestToPromise(store.get(id))) as SchedulerRecord | undefined;
    let stored: SchedulerState;
    try {
      stored = prepareSave(rec?.state, state);
    } catch (e) {
      tx.abort();
      await transactionDone(tx).catch(() => undefined);
      throw e;
    }
    store.put({ id, kind: 'scheduler', state: stored } satisfies SchedulerRecord);
    await transactionDone(tx);
    return stored;
  }
}
