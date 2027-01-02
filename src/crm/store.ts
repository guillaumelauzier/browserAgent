/**
 * Local-only CRM state (#71–#76): chrome.storage.local, never sync, never
 * sent anywhere except the owner's own spreadsheet through an approved sync.
 * Holds the spreadsheet reference, mapping, taxonomy, retention, the review
 * queue, captures, formatting ownership and recent sync jobs.
 */
import type { KeyValueArea } from '../storage/settings/SettingsStore';
import { DEFAULT_RETENTION, type ContactCapture, type RetentionPolicy } from './capture';
import { mapDistributionContacts, type DestinationSpec } from './distribution';
import type { OwnedFormat } from './formatting';
import type { IcpTaxonomy } from './icp';
import type { ContactInputs, ReviewedAssessment } from './projectIcp';
import type { ReviewItem } from './reviewQueue';
import { DEFAULT_SCHEMA, type CrmSchema } from './schema';
import { CrmSyncEngine, type CrmJobRepo, type SyncJob } from './sync';
import type { Suppression } from './connections/suppression';
import type { CrmSheetRef } from './transport';
import type { WorksheetIntent } from './worksheet';

export interface CrmConfig {
  /** The owner's worksheet. Local only: never logged, exported or committed. */
  sheet?: CrmSheetRef & { spreadsheetTitle?: string };
  schema: CrmSchema;
  retention: RetentionPolicy;
  taxonomy: IcpTaxonomy;
  batchRows: number;
  /** Project worksheets offered for a selected review (#360). Absent before then. */
  destinations?: DestinationSpec[];
  /**
   * The Google account this configuration belongs to (#5 item 9): the opaque
   * account ID (a hash), never the e-mail. Absent on configurations saved
   * before account binding existed; those are bound once the owner confirms.
   */
  accountId?: string;
}

export interface CrmState {
  version: 1;
  config: CrmConfig;
  queue: ReviewItem[];
  captures: ContactCapture[];
  /** ICP inputs read from the CRM row at import (the mapped professional columns). */
  inputs: Record<string, ContactInputs>;
  /** Fits the owner decided (#339): a status per contact and project, no text. Absent before then. */
  assessments: ReviewedAssessment[];
  owned: OwnedFormat[];
  jobs: SyncJob[];
  /** New-worksheet requests (#76), kept until verified so an uncertain one is checked, never repeated. */
  sheetIntents: WorksheetIntent[];
  /** Contacts the owner excluded or deleted (#358), as keyed hashes only. Absent until the first one. */
  suppressed?: Suppression;
}

export const DEFAULT_CRM_CONFIG: CrmConfig = { schema: DEFAULT_SCHEMA, retention: DEFAULT_RETENTION, taxonomy: { segments: [] }, batchRows: 25 };

export const emptyCrmState = (): CrmState => ({ version: 1, config: structuredClone(DEFAULT_CRM_CONFIG), queue: [], captures: [], inputs: {}, assessments: [], owned: [], jobs: [], sheetIntents: [] });

const KEY = 'crm';
const DAY_MS = 86_400_000;
const MAX_JOBS = 10;

export class CrmStore implements CrmJobRepo {
  private cache: CrmState | null = null;
  private reading: Promise<CrmState> | undefined;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly area: KeyValueArea) {}

  async load(): Promise<CrmState> {
    if (this.cache) return this.cache;
    return (this.reading ??= this.readState().finally(() => { this.reading = undefined; }));
  }

  private async readState(): Promise<CrmState> {
    const raw = (await this.area.get(KEY))[KEY] as Partial<CrmState> | undefined;
    const base = emptyCrmState();
    const s: CrmState = raw && raw.version === 1 ? { ...base, ...raw, config: { ...base.config, ...raw.config } } : base;
    // A sync that was running when the worker stopped is never resumed on its own.
    s.jobs = s.jobs.map((j) => CrmSyncEngine.recover(j));
    this.cache = s;
    return s;
  }

  private write<T>(mutate: () => Promise<T>): Promise<T> {
    const next = this.writes.then(mutate);
    this.writes = next.catch(() => undefined);
    return next;
  }

  private async persist(s: CrmState): Promise<void> {
    await this.area.set({ [KEY]: s });
    this.cache = s;
  }

  async save(s: CrmState): Promise<void> {
    return this.write(async () => {
      // Let an initial read finish first so it cannot replace the saved cache.
      await this.load();
      await this.persist(s);
    });
  }

  /** Return false to leave both storage and the in-memory snapshot unchanged. */
  async update(fn: (s: CrmState) => void | CrmState | false): Promise<CrmState> {
    return this.write(async () => {
      const current = await this.load();
      const draft = structuredClone(current);
      const changed = fn(draft);
      if (changed === false) return current;
      const next = changed ?? draft;
      await this.persist(next);
      return next;
    });
  }

  /** Deletes every CRM record kept locally (queue, captures, jobs, ownership, config). */
  async wipe(): Promise<void> {
    await this.save(emptyCrmState());
  }

  async getJob(id: string): Promise<SyncJob | undefined> {
    const j = (await this.load()).jobs.find((x) => x.id === id);
    return j ? structuredClone(j) : undefined;
  }

  async putJob(job: SyncJob): Promise<void> {
    await this.write(async () => {
      const current = await this.load();
      const rest = current.jobs.filter((j) => j.id !== job.id);
      const ordered = [structuredClone(job), ...rest].sort((a, b) => b.createdAt - a.createdAt);
      const keep = new Set(ordered.filter(hasOpenIntent).map((j) => j.id));
      for (const candidate of ordered) {
        if (keep.size >= MAX_JOBS) break;
        keep.add(candidate.id);
      }
      await this.persist({ ...current, jobs: ordered.filter((j) => keep.has(j.id)) });
    });
  }

  async getOwned(): Promise<OwnedFormat[]> {
    return structuredClone((await this.load()).owned);
  }

  async putOwned(list: OwnedFormat[]): Promise<void> {
    await this.write(async () => {
      const current = await this.load();
      await this.persist({ ...current, owned: structuredClone(list) });
    });
  }
}

/** Whether a write of this job may still be in flight (must be reconciled before its record goes away). */
export const hasOpenIntent = (job: SyncJob): boolean => job.distribution?.state === 'pending' || job.intents.some((i) => i.status === 'pending' || i.status === 'uncertain');

/** Drops the plans of `ids` before `cursor`, moving the cursor back by as many. */
function dropBefore<T extends { contactId: string }>(list: readonly T[], cursor: number, ids: ReadonlySet<string>): { list: T[]; cursor: number } {
  let removedBefore = 0;
  list.forEach((p, i) => {
    if (i < cursor && ids.has(p.contactId)) removedBefore++;
  });
  return { list: list.filter((p) => !ids.has(p.contactId)), cursor: cursor - removedBefore };
}

/**
 * Removes every trace of the given contacts from stored sync jobs (#76,
 * bug A): plans (cell values before and after), new-row plans, approvals,
 * results, issues and the rows of write intents (values and identity keys).
 * Cursors are adjusted so a paused job still resumes at the same contact.
 * The rest of each job (other contacts, row numbers, header) is kept.
 */
export function scrubJobs(jobs: readonly SyncJob[], ids: ReadonlySet<string>): SyncJob[] {
  if (!ids.size) return [...jobs];
  return jobs.map((job) => {
    const pending = job.intents.filter((intent) => intent.status === 'pending' || intent.status === 'uncertain');
    const removed = pending.some((intent) => intent.rows.some((row) => ids.has(row.contactId)) ||
      intent.formats?.some((format) => ids.has(format.contactId))) ||
      (job.distribution?.state === 'pending' && job.distribution.projects.some((project) => project.routes.some((route) => ids.has(route.contactId))));
    const plans = dropBefore(job.plans, job.cursor, ids);
    const next: SyncJob = {
      ...job,
      ...(removed && { missingVerificationEvidence: true }),
      plans: plans.list,
      cursor: plans.cursor,
      issues: job.issues.filter((i) => !ids.has(i.contactId)),
      approvals: job.approvals.filter((a) => !ids.has(a.contactId)),
      results: job.results.filter((r) => !ids.has(r.contactId)),
      intents: job.intents.map((i) => ({
        ...i,
        rows: i.rows.filter((r) => !ids.has(r.contactId)),
        ...(i.formats && { formats: i.formats.filter((f) => !ids.has(f.contactId)) }),
      })),
    };
    if (job.distribution) next.distribution = mapDistributionContacts(job.distribution, (id) => (ids.has(id) ? undefined : id));
    if (job.appends) {
      const appends = dropBefore(job.appends, job.appendCursor ?? 0, ids);
      next.appends = appends.list;
      if (job.appendCursor !== undefined) next.appendCursor = appends.cursor;
    }
    if (job.approvedAppends) next.approvedAppends = job.approvedAppends.filter((id) => !ids.has(id));
    return next;
  });
}

/**
 * Jobs kept after retention: a job last touched more than `days` ago is
 * dropped (its plans hold contact values), unless a write may still be in
 * flight (it must be reconciled first).
 */
export function expireJobs(jobs: readonly SyncJob[], now: number, days: number): SyncJob[] {
  return jobs.filter((j) => hasOpenIntent(j) || j.status === 'running' || j.updatedAt + days * DAY_MS > now);
}

/** In-memory KeyValueArea for tests. */
export function memoryArea(): KeyValueArea & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return {
    data,
    get: async (key) => (key in data ? { [key]: structuredClone(data[key]) } : {}),
    set: async (items) => {
      for (const [k, v] of Object.entries(items)) data[k] = structuredClone(v);
    },
  };
}
