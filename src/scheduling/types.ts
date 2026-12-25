/**
 * Contract of the read scheduler (issue #347): many independent page reads,
 * bounded overall, per origin and per project. See docs/READ-SCHEDULING.md.
 */

/** What reads must have in common before they may share a result or a tab. */
export interface ReadScope {
  projectId: string;
  environmentId: string;
  /** The account the page is seen as; '' when nobody is signed in. */
  account: string;
  /** Set when tabs and results must stay inside one approved run. */
  run?: string;
}

export const scopeKey = (s: ReadScope): string => JSON.stringify([s.projectId, s.environmentId, s.account, s.run ?? null]);

export interface ReadLimits {
  /** Reads at once in this worker, and tabs the scheduler may have open. */
  global: number;
  perOrigin: number;
  perProject: number;
}

/**
 * Upper bounds. Settings and memory pressure can only lower them. `global` is
 * the default of `maxTabsPerTask`; `perOrigin` is the batch size of the
 * selected review.
 */
export const READ_LIMITS: Readonly<ReadLimits> = { global: 5, perOrigin: 3, perProject: 4 };

export interface AccessRequest {
  scope: ReadScope;
  /** Whose authorization is asked: the approved run of this one reader. */
  grant: string;
  url: string;
  /** `start`: right before a read. `deliver`: before its result, or its error, is handed over. `action`: before a sensitive action. */
  phase: 'start' | 'deliver' | 'action';
}

/** `revoked`: the whole authorization is gone, not only this address. */
export type AccessAnswer = { ok: true } | { ok: false; reason: string; revoked?: boolean };

export interface ReadContext {
  /** Aborted when nobody waits for the read any more, or when it took too long. */
  signal: AbortSignal;
  /** A tab the scheduler opened for this scope, held until the read ends. Asked again, the same tab. */
  tab(): Promise<number>;
}

export interface ReadRequest<T> {
  scope: ReadScope;
  grant: string;
  url: string;
  /** What is read and how. Reads of one address share a request only when this is equal. */
  what: string;
  /** Reads only: it can be started again and its result can go to other readers. */
  read(ctx: ReadContext): Promise<T>;
  /** Withdraws this reader. The read goes on while another reader waits for it. */
  signal?: AbortSignal;
}

export interface ActionRequest<T> {
  scope: ReadScope;
  grant: string;
  url: string;
  run(): Promise<T>;
  /** Takes the action out of the queue. An action that has started is never interrupted from here. */
  signal?: AbortSignal;
}

export type Pressure = 'normal' | 'high';

export interface SchedulerStats {
  /** Reads waiting for a slot, and actions waiting for their turn. */
  queued: number;
  running: number;
  actionsQueued: number;
  actionRunning: boolean;
  /** Reads allowed at once now, memory pressure included. */
  limit: number;
  pressure: Pressure;
  /** Most reads at once, and most tabs open at once, since the start. */
  peakRunning: number;
  peakTabs: number;
  /** Tabs the scheduler has open now. */
  tabs: number;
  /** Reads started. */
  started: number;
  /** Requests answered by a read another request had started. */
  joined: number;
  projects: Record<string, { queued: number; running: number; state: 'running' | 'paused' | 'stopped' }>;
  origins: Record<string, { queued: number; running: number; pausedUntil?: number }>;
}
