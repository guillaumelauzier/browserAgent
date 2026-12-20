/**
 * Owner alerts (item 72, owner decision 2026-12-19): desktop notifications
 * when a research loop needs the owner, an approval waits, a coordinator
 * rollover needs approval, research is complete, or an emergency stop is done.
 *
 * Alerts are generic: no URLs, no IDs, no prompt or page text. A project's
 * local name is added only when the owner opted in for that project
 * (`notifyWithName`, local, off by default). At most one alert per loop per
 * kind every five minutes. The toolbar badge is kept as it is.
 *
 * Alerts are edge-triggered: a kind is announced when a project enters that
 * state, not on every save while it stays there. `prime` records the states
 * present when the worker starts so a restart does not repeat old alerts.
 */
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import type { LoopProject } from './types';

export type AlertKind = 'needs_owner' | 'approval_waiting' | 'rollover_approval' | 'research_complete' | 'emergency_stop';

export const ALERT_TEXT: Record<AlertKind, { title: string; message: string }> = {
  needs_owner: { title: 'A research loop needs you', message: 'Open the Loop page in the side panel to see what it waits for.' },
  approval_waiting: { title: 'An approval is waiting', message: 'A research loop waits for your approval in the side panel.' },
  rollover_approval: { title: 'An approval is waiting', message: 'A coordinator conversation is full: a rollover waits for your approval.' },
  research_complete: { title: 'Research complete', message: 'A research loop finished. Review the deliverables in the side panel.' },
  emergency_stop: { title: 'Emergency stop done', message: 'Every research loop was stopped. Nothing more is sent.' },
};

export const ALERT_WINDOW_MS = 5 * 60_000;

/** The states of a project the owner is alerted about. Derived from the stored project only. */
export function alertKindsOf(p: LoopProject): AlertKind[] {
  const out: AlertKind[] = [];
  const rollover = !!(p.coordinatorProposal || p.orchestration?.rolloverProposal);
  if (p.status === 'completed') out.push('research_complete');
  if (p.proposed) out.push('approval_waiting');
  if (rollover) out.push('rollover_approval');
  if (!p.proposed && (p.status === 'awaiting_user' || p.status === 'failed' || (p.status === 'paused' && !!p.blockedReason) || !!p.attentionHold)) out.push('needs_owner');
  return out;
}

/** A local project name for an alert: no links, no ID-like words, control characters removed, at most 40 characters. */
export function alertName(name: string): string | undefined {
  const t = name
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !/[/:@]|\.[a-z]{2,}|[A-Za-z0-9_-]{20,}/i.test(w))
    .join(' ')
    .trim();
  if (!t) return undefined;
  return t.length > 40 ? `${t.slice(0, 39)}…` : t;
}

export function alertText(kind: AlertKind, projectName?: string): { title: string; message: string } {
  const base = ALERT_TEXT[kind];
  const name = projectName && alertName(projectName);
  return name ? { title: base.title, message: `Project "${name}". ${base.message}` } : { ...base };
}

export interface NotificationsPort {
  create(id: string, options: { title: string; message: string }): Promise<void>;
}

export interface OwnerAlertPrefs {
  /** Loop IDs whose local name may appear in alerts. Absent or empty: no names. */
  notifyWithName: string[];
}

const PREFS_KEY = 'bia.loop.ownerAlerts';

/** Local-only alert preferences (chrome.storage.local). */
export class OwnerAlertPrefsStore {
  constructor(private readonly area: KeyValueArea) {}

  async get(): Promise<OwnerAlertPrefs> {
    const raw = (await this.area.get(PREFS_KEY))[PREFS_KEY] as Partial<OwnerAlertPrefs> | undefined;
    const ids = Array.isArray(raw?.notifyWithName) ? raw.notifyWithName.filter((x): x is string => typeof x === 'string' && x.length <= 200).slice(0, 500) : [];
    return { notifyWithName: ids };
  }

  async setNotifyWithName(projectId: string, on: boolean): Promise<OwnerAlertPrefs> {
    if (typeof projectId !== 'string' || !/^[\w:.-]{1,200}$/.test(projectId)) throw new Error('Unknown project.');
    const cur = await this.get();
    const ids = cur.notifyWithName.filter((x) => x !== projectId);
    if (on) ids.push(projectId);
    const next = { notifyWithName: ids };
    await this.area.set({ [PREFS_KEY]: next });
    return next;
  }
}

export interface OwnerAlertsDeps {
  /** Absent (no permission, tests): alerts are only recorded, never shown. */
  notifications?: NotificationsPort;
  prefs: () => Promise<OwnerAlertPrefs>;
  now?: () => number;
  windowMs?: number;
}

export interface SentAlert {
  id: string;
  kind: AlertKind;
  title: string;
  message: string;
  at: number;
}

export class OwnerAlerts {
  private readonly seen = new Map<string, Set<AlertKind>>();
  private readonly lastSent = new Map<string, number>();
  private seq = 0;
  /** Alerts shown, newest last (bounded): for tests and diagnostics. Never holds names unless opted in. */
  readonly sent: SentAlert[] = [];

  constructor(private readonly d: OwnerAlertsDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** Records the current states without alerting (worker start). */
  prime(projects: readonly LoopProject[]): void {
    for (const p of projects) this.seen.set(p.id, new Set(alertKindsOf(p)));
  }

  /** Alerts for each state the project newly entered. Returns the kinds alerted. */
  async observe(p: LoopProject): Promise<AlertKind[]> {
    const now = new Set(alertKindsOf(p));
    const before = this.seen.get(p.id) ?? new Set<AlertKind>();
    this.seen.set(p.id, now);
    const fresh = [...now].filter((k) => !before.has(k));
    const out: AlertKind[] = [];
    for (const k of fresh) if (await this.send(p.id, k, p.config.projectName)) out.push(k);
    return out;
  }

  /** One alert after an emergency stop (not tied to a loop; rate-limited like the others). */
  async emergencyStop(result: { stopped: readonly string[] }): Promise<boolean> {
    if (!result.stopped.length) return false;
    return this.send('*', 'emergency_stop');
  }

  private async send(loopId: string, kind: AlertKind, projectName?: string): Promise<boolean> {
    const at = this.now();
    const key = `${loopId}|${kind}`;
    const last = this.lastSent.get(key);
    if (last !== undefined && at - last < (this.d.windowMs ?? ALERT_WINDOW_MS)) return false;
    this.lastSent.set(key, at);
    const named = projectName && loopId !== '*' && (await this.d.prefs().catch(() => ({ notifyWithName: [] as string[] }))).notifyWithName.includes(loopId);
    const text = alertText(kind, named ? projectName : undefined);
    const id = `bia-loop-alert-${++this.seq}`;
    this.sent.push({ id, kind, ...text, at });
    if (this.sent.length > 50) this.sent.shift();
    await this.d.notifications?.create(id, text).catch(() => undefined);
    return true;
  }
}

/** Notification IDs created here; a click on one opens the Loop page. */
export const isOwnerAlertId = (id: string) => id.startsWith('bia-loop-alert-');
