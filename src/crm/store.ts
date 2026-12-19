/**
 * Local-only CRM state (#71–#76): chrome.storage.local, never sync, never
 * sent anywhere except the owner's own spreadsheet through an approved sync.
 * Holds the spreadsheet reference, mapping, taxonomy, retention, the review
 * queue, captures, formatting ownership and recent sync jobs.
 */
import type { KeyValueArea } from '../storage/settings/SettingsStore';
import { DEFAULT_RETENTION, type ContactCapture, type RetentionPolicy } from './capture';
import type { OwnedFormat } from './formatting';
import type { IcpSubject, IcpTaxonomy } from './icp';
import type { ReviewItem } from './reviewQueue';
import { DEFAULT_SCHEMA, type CrmSchema } from './schema';
import { CrmSyncEngine, type CrmJobRepo, type SyncJob } from './sync';
import type { CrmSheetRef } from './transport';
import type { WorksheetIntent } from './worksheet';

export interface CrmConfig {
  /** The owner's worksheet. Local only: never logged, exported or committed. */
  sheet?: CrmSheetRef & { spreadsheetTitle?: string };
  schema: CrmSchema;
  retention: RetentionPolicy;
  taxonomy: IcpTaxonomy;
  batchRows: number;
}

export interface CrmState {
  version: 1;
  config: CrmConfig;
  queue: ReviewItem[];
  captures: ContactCapture[];
  /** ICP inputs read from the CRM row at import (role, company, location, industry, size, focus). */
  inputs: Record<string, IcpSubject>;
  owned: OwnedFormat[];
  jobs: SyncJob[];
  /** New-worksheet requests (#76), kept until verified so an uncertain one is checked, never repeated. */
  sheetIntents: WorksheetIntent[];
}

export const DEFAULT_CRM_CONFIG: CrmConfig = { schema: DEFAULT_SCHEMA, retention: DEFAULT_RETENTION, taxonomy: { segments: [] }, batchRows: 25 };

export const emptyCrmState = (): CrmState => ({ version: 1, config: structuredClone(DEFAULT_CRM_CONFIG), queue: [], captures: [], inputs: {}, owned: [], jobs: [], sheetIntents: [] });

const KEY = 'crm';
const MAX_JOBS = 10;

export class CrmStore implements CrmJobRepo {
  private cache: CrmState | null = null;
  private recovered = false;

  constructor(private readonly area: KeyValueArea) {}

  async load(): Promise<CrmState> {
    if (this.cache) return this.cache;
    const raw = (await this.area.get(KEY))[KEY] as Partial<CrmState> | undefined;
    const base = emptyCrmState();
    const s: CrmState = raw && raw.version === 1 ? { ...base, ...raw, config: { ...base.config, ...raw.config } } : base;
    if (!this.recovered) {
      // A sync that was running when the worker stopped is never resumed on its own.
      s.jobs = s.jobs.map((j) => CrmSyncEngine.recover(j));
      this.recovered = true;
    }
    this.cache = s;
    return s;
  }

  async save(s: CrmState): Promise<void> {
    this.cache = s;
    await this.area.set({ [KEY]: s });
  }

  async update(fn: (s: CrmState) => void | CrmState): Promise<CrmState> {
    const s = await this.load();
    const next = fn(s) ?? s;
    await this.save(next);
    return next;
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
    await this.update((s) => {
      const rest = s.jobs.filter((j) => j.id !== job.id);
      s.jobs = [structuredClone(job), ...rest].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_JOBS);
    });
  }

  async getOwned(): Promise<OwnedFormat[]> {
    return structuredClone((await this.load()).owned);
  }

  async putOwned(list: OwnedFormat[]): Promise<void> {
    await this.update((s) => {
      s.owned = structuredClone(list);
    });
  }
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
