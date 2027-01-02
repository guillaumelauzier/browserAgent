/** What the panel shows of a run (#370), always built from the stored records, so it is the same after a restart. */
import { buildSnapshot, type FindingData, type FindingSnapshot } from '../qa/findings/group';
import { restoreObservation, type RedactedObservation } from '../qa/findings/redact';
import type { CoverageItem } from '../qa/report/contract';
import { identityText } from '../qa/findings/fingerprint';
import type { ItemRecord, RunRecord } from '../recovery';
import { READ_LIMITS } from '../scheduling/types';
import type { RunMeta } from './store';
import { CAPABILITY_LABELS, type CapabilityRunView, type FindingView, type ItemView, type RecordCount, type RunChanges, type RunViewStatus } from './types';

/** Stored as the result of one item. */
export interface ItemResult {
  observations: RedactedObservation[];
  leftOut: number;
  coverage?: CoverageItem[];
  /** Work on records. */
  counts?: RecordCount[];
}
export interface StoredRun {
  run: RunRecord;
  items: ItemRecord[];
}

/** Refused by a rule or a missing permission, rather than broken. */
const BLOCKED = new Set(['POLICY_BLOCKED', 'PERMISSION_REQUIRED', 'CONSENT_REQUIRED', 'AUTH_REQUIRED', 'APPROVAL_REJECTED', 'RESTRICTED_PAGE', 'BUDGET_EXCEEDED']);

export function itemView(r: ItemRecord): ItemView {
  const state = r.state === 'confirmed' ? 'completed'
    : r.state === 'failed' ? (BLOCKED.has(r.error?.code ?? '') ? 'blocked' : 'failed')
    : r.attempts.at(-1)?.outcome === 'running' ? 'running'
    : r.notBefore !== undefined ? 'retrying' : 'waiting';
  return { id: r.itemId, url: r.destination, state, ...(r.error && state !== 'running' && { message: r.error.message }) };
}

/** Observations of the finished items. A stored one that no longer passes the redaction check is left out. */
export function observationsOf(items: readonly ItemRecord[]): { observations: RedactedObservation[]; leftOut: number } {
  const observations: RedactedObservation[] = [];
  let leftOut = 0;
  for (const i of items) {
    const result = i.state === 'confirmed' ? (i.result as ItemResult | undefined) : undefined;
    leftOut += result?.leftOut ?? 0;
    for (const o of result?.observations ?? []) {
      const r = restoreObservation(o);
      if (r.ok) observations.push(r.value);
      else leftOut++;
    }
  }
  return { observations, leftOut };
}

const findingView = (f: FindingData): FindingView => ({ fingerprint: f.fingerprint, title: f.title, state: f.state, priority: f.priority.level, expected: f.expected, actual: f.actual, routes: f.routes });

export function compareRuns(now: FindingSnapshot, before: FindingSnapshot, comparedWith: number): RunChanges {
  const found = new Set(now.defects.map((f) => f.fingerprint));
  const known = new Set(before.defects.map((f) => f.fingerprint));
  const titles = (list: readonly FindingData[]) => list.map((f) => f.title);
  const past = before.defects.filter((f) => !found.has(f.fingerprint));
  // Gone only when the same check ran now on each page where it failed then.
  const passed = (f: FindingData) => f.routes.every((route) => now.observations.some((o) => o.route === route && o.attempts > 0 && o.failures === 0 && identityText(o) === identityText(f)));
  return {
    comparedWith,
    added: titles(now.defects.filter((f) => !known.has(f.fingerprint))),
    remaining: titles(now.defects.filter((f) => known.has(f.fingerprint))),
    gone: titles(past.filter(passed)),
    notChecked: titles(past.filter((f) => !passed(f))),
  };
}

/** What a run on records prepared, next to the numbers of the run before. */
export function preparedView(source: string, items: readonly ItemRecord[], before: readonly ItemRecord[] = []): NonNullable<CapabilityRunView['prepared']> {
  const of = (list: readonly ItemRecord[]) => list.flatMap((i) => (i.state === 'confirmed' ? ((i.result as ItemResult | undefined)?.counts ?? []) : []));
  const old = new Map(of(before).map((c) => [c.label, c.count]));
  return { source, counts: of(items).map((c) => ({ ...c, ...(old.has(c.label) && { before: old.get(c.label)! }) })) };
}

function statusOf(meta: RunMeta, run: RunRecord | undefined, nextAttemptAt: number | undefined): RunViewStatus {
  if (run?.status === 'completed' && meta.stopReason === undefined) return 'finished';
  if (meta.endedAt !== undefined || run?.status === 'cancelled') return 'stopped';
  if (run?.status === 'paused') return run.pauseReason === 'person' || run.pauseReason === 'restart' ? 'paused' : 'needs_you';
  if (run?.status === 'handoff') return 'needs_you';
  return nextAttemptAt === undefined ? 'running' : 'waiting';
}

export async function runView(meta: RunMeta, stored: StoredRun | undefined, itemMs: number, now: number, previous?: { meta: RunMeta; items: readonly ItemRecord[] }): Promise<CapabilityRunView> {
  const items = stored?.items ?? [];
  const open = items.filter((i) => i.state === 'pending');
  const running = open.filter((i) => i.attempts.at(-1)?.outcome === 'running').length;
  const runningNow = running > 0;
  const starts = Math.max(stored?.run.notBefore ?? 0, Math.min(...open.map((i) => i.notBefore ?? 0)));
  const nextAttemptAt = open.length && !runningNow && stored?.run.status === 'running' && starts > now ? starts : undefined;
  const status = statusOf(meta, stored?.run, nextAttemptAt);
  const left = items.length ? open.length : meta.startUrls.length;

  const times = items.flatMap((i) => i.attempts.filter((a) => a.outcome === 'done').map((a) => a.endedAt! - a.startedAt));
  const each = times.length ? times.reduce((a, b) => a + b, 0) / times.length : itemMs;
  const ended = status === 'finished' || status === 'stopped';

  const { observations, leftOut } = observationsOf(items);
  const snapshot = await buildSnapshot(observations);
  const changes = previous && status === 'finished' ? compareRuns(snapshot, await buildSnapshot(observationsOf(previous.items).observations), previous.meta.startedAt!) : undefined;
  const message = meta.stopReason ?? stored?.run.handoff?.message ?? stored?.run.message;
  return {
    planId: meta.planId, capability: meta.capability, label: CAPABILITY_LABELS[meta.capability],
    projectId: meta.projectId, projectName: meta.projectName, environmentId: meta.environmentId, environmentLabel: meta.environmentLabel, ...(meta.roleId !== undefined && { roleId: meta.roleId }),
    status, ...(message && { message }),
    items: items.length ? items.map(itemView) : (meta.source ? meta.startUrls.slice(0, 1) : meta.startUrls).map((url, i) => ({ id: `page-${i + 1}`, url, state: 'waiting' })),
    // Just after the last page the time is not saved yet; it ended with that page.
    activeMs: meta.activeMs + (meta.activeSince !== undefined ? Math.max(0, (ended ? (stored?.run.updatedAt ?? now) : now) - meta.activeSince) : 0),
    ...(!ended && { remainingMs: Math.round((left / (meta.background ? Math.max(1, Math.min(left, READ_LIMITS.perOrigin)) : 1)) * each) }),
    ...(meta.background && !ended && { background: { running, waiting: left - running } }),
    ...(nextAttemptAt !== undefined && { nextAttemptAt }),
    defects: snapshot.defects.map(findingView), hypotheses: snapshot.hypotheses.map(findingView), untested: snapshot.untested.map(findingView),
    leftOut, ...(changes && { changes }), ...(meta.report && { report: meta.report }),
    startedAt: meta.startedAt!, ...(meta.endedAt !== undefined && { endedAt: meta.endedAt }),
  };
}
