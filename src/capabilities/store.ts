/**
 * What a capability run needs besides its item records (#370): which feature,
 * which settings, which tab. Kept in the extension's local storage. The item
 * records and their results are in the item-run database (#345).
 */
import { newProjectKey } from '../qa/findings/contract';
import type { KeyValueArea } from '../storage/settings/SettingsStore';
import { isCapabilityId, type CapabilityId, type RecordSource, type SavedSetup } from './types';

export interface RunMeta {
  planId: string;
  digest: string;
  projectId: string;
  projectName: string;
  environmentId: string;
  environmentLabel: string;
  roleId?: string;
  capability: CapabilityId;
  /** As reviewed. The panel cannot change them at the start. */
  settings: unknown;
  startUrls: string[];
  /** Names the run in findings; says nothing about the project. */
  evidenceRunId: string;
  projectKey: string;
  createdAt: number;
  /** Set before the first item runs. A run that has it is never started again. */
  startedAt?: number;
  /** Absent when the run opens its own background tabs. */
  tabId?: number;
  background?: true;
  /** Work on records: what was reviewed. It has no tab. */
  source?: RecordSource;
  /** Browser session a run without the owner's tab was started in. */
  browserSession?: string;
  endedAt?: number;
  /** Why it was stopped, when the run itself does not say. */
  stopReason?: string;
  report?: { saved: true } | { saved: false; reason: string };
  activeMs: number;
  /** Working since. Still set when the worker was stopped in the middle. */
  activeSince?: number;
}

export interface CapabilityState {
  runs: RunMeta[];
  /** By project. */
  saved: Record<string, SavedSetup[]>;
  /** Random name of each project in findings. */
  keys: Record<string, string>;
}

const KEY = 'capabilityRuns';
/** Ended runs kept per project. */
export const KEEP_RUNS = 10;
/** A reviewed run that was not started is of no use after the approval would expire. */
const REVIEW_TTL_MS = 24 * 60 * 60_000;

const record = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export class CapabilityStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly area: KeyValueArea) {}

  async read(): Promise<CapabilityState> {
    const raw = record((await this.area.get(KEY))[KEY]);
    return {
      runs: (Array.isArray(raw['runs']) ? (raw['runs'] as RunMeta[]) : []).filter((r) => isCapabilityId(r?.capability)),
      saved: record(raw['saved']) as CapabilityState['saved'],
      keys: record(raw['keys']) as CapabilityState['keys'],
    };
  }

  /** One change at a time, on the state as it is stored now. */
  update<T>(change: (s: CapabilityState) => T): Promise<T> {
    const work = this.queue.then(async () => {
      const s = await this.read();
      const out = change(s);
      await this.area.set({ [KEY]: s });
      return out;
    });
    this.queue = work.catch(() => undefined);
    return work;
  }

  patch(planId: string, change: (m: RunMeta) => void): Promise<RunMeta | undefined> {
    return this.update((s) => {
      const m = s.runs.find((r) => r.planId === planId);
      if (m) change(m);
      return m && structuredClone(m);
    });
  }

  projectKey(projectId: string): Promise<string> {
    return this.update((s) => (s.keys[projectId] ??= newProjectKey()));
  }

  /** Drops old runs and everything of deleted projects. Returns the started runs that were dropped and the random names of the deleted projects. */
  prune(projectIds: ReadonlySet<string>, now: number): Promise<{ runs: string[]; projectKeys: string[] }> {
    return this.update((s) => {
      const seen = new Map<string, number>();
      const dropped: string[] = [];
      s.runs = [...s.runs]
        .sort((a, b) => b.createdAt - a.createdAt)
        .filter((r) => {
          let keep = projectIds.has(r.projectId);
          if (keep && r.startedAt === undefined) keep = now - r.createdAt < REVIEW_TTL_MS;
          else if (keep && r.endedAt !== undefined) {
            const n = (seen.get(r.projectId) ?? 0) + 1;
            seen.set(r.projectId, n);
            keep = n <= KEEP_RUNS;
          }
          if (!keep && r.startedAt !== undefined) dropped.push(r.planId);
          return keep;
        });
      const projectKeys = Object.keys(s.keys).filter((id) => !projectIds.has(id)).map((id) => s.keys[id]!);
      for (const map of [s.saved, s.keys]) for (const id of Object.keys(map)) if (!projectIds.has(id)) delete map[id];
      return { runs: dropped, projectKeys };
    });
  }
}
