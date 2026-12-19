/**
 * Local store of project verification profiles (Session 03, part of #5).
 *
 * One `chrome.storage.local` key, `verificationProfiles`, keyed by project ID.
 * Never `chrome.storage.sync`, never IndexedDB (no schema bump), never part of
 * diagnostics or exports: profiles hold private Drive folder, spreadsheet and
 * account IDs (#44). Writes are serialised and validated; an invalid profile
 * is never stored.
 */
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import { PROFILE_SCHEMA, normalizeProfile, validateProfile, type ProfileInput, type ProjectVerificationProfile } from './projectProfile';
import { ProjectScopeError, SCOPE_LIMITS, type FileIndexEntry, type FileIndexSink } from './projectScope';

export const PROFILE_STORE_KEY = 'verificationProfiles';
export const PROFILE_STORE_LIMITS = { maxProjects: 500 };

interface StoredProfiles {
  schema: typeof PROFILE_SCHEMA;
  profiles: Record<string, ProjectVerificationProfile>;
}

export class VerificationProfileStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly area: KeyValueArea,
    private readonly now: () => number = Date.now,
  ) {}

  private async read(): Promise<StoredProfiles> {
    const raw = (await this.area.get(PROFILE_STORE_KEY))[PROFILE_STORE_KEY] as Partial<StoredProfiles> | undefined;
    if (!raw || raw.schema !== PROFILE_SCHEMA || typeof raw.profiles !== 'object' || raw.profiles === null) return { schema: PROFILE_SCHEMA, profiles: {} };
    // Entries that no longer validate are dropped on read rather than trusted.
    const profiles: Record<string, ProjectVerificationProfile> = {};
    for (const [id, p] of Object.entries(raw.profiles)) if (p && p.projectId === id && !validateProfile(p).length) profiles[id] = p;
    return { schema: PROFILE_SCHEMA, profiles };
  }

  private write<T>(fn: (s: StoredProfiles) => T): Promise<T> {
    const run = this.chain.then(async () => {
      const s = await this.read();
      const out = fn(s);
      await this.area.set({ [PROFILE_STORE_KEY]: s });
      return out;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  async all(): Promise<ProjectVerificationProfile[]> {
    return Object.values((await this.read()).profiles);
  }

  async get(projectId: string): Promise<ProjectVerificationProfile | undefined> {
    return (await this.read()).profiles[projectId];
  }

  /** Validates and stores a profile (defaults fill what is not given). Throws `invalid_profile` without writing. */
  put(input: ProfileInput): Promise<ProjectVerificationProfile> {
    const profile = normalizeProfile({ ...input, updatedAt: this.now() }, this.now());
    const problems = validateProfile(profile);
    if (problems.length) return Promise.reject(new ProjectScopeError('invalid_profile', 'The verification profile is not valid.', problems));
    return this.write((s) => {
      if (!(profile.projectId in s.profiles) && Object.keys(s.profiles).length >= PROFILE_STORE_LIMITS.maxProjects) throw new ProjectScopeError('invalid_profile', 'Too many verification profiles are stored.');
      s.profiles[profile.projectId] = profile;
      return profile;
    });
  }

  remove(projectId: string): Promise<boolean> {
    return this.write((s) => {
      const had = projectId in s.profiles;
      delete s.profiles[projectId];
      return had;
    });
  }
}

export const FILE_INDEX_KEY = 'verificationFileIndex';

/**
 * Persistent per-project file ID → assignment index (a lookup hint for
 * Session 02; never evidence). One `chrome.storage.local` key, keyed by
 * project, bounded like the receipt ledger. The loop's assignment record in
 * IndexedDB stays the source of truth: on a miss or a stale entry, rescan.
 */
export class FileIndexStore implements FileIndexSink {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly area: KeyValueArea,
    private readonly maxPerProject = SCOPE_LIMITS.maxReceiptsPerProject,
  ) {}

  private async read(): Promise<Record<string, FileIndexEntry[]>> {
    const raw = (await this.area.get(FILE_INDEX_KEY))[FILE_INDEX_KEY];
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, FileIndexEntry[]> = {};
    for (const [id, list] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      out[id] = list.filter((e): e is FileIndexEntry => !!e && typeof e === 'object' && typeof (e as FileIndexEntry).fileId === 'string' && typeof (e as FileIndexEntry).assignmentId === 'string');
    }
    return out;
  }

  private write(fn: (s: Record<string, FileIndexEntry[]>) => void): Promise<void> {
    const run = this.chain.then(async () => {
      const s = await this.read();
      fn(s);
      await this.area.set({ [FILE_INDEX_KEY]: s });
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Replaces a project's index (newest entries kept). */
  save(projectId: string, entries: readonly FileIndexEntry[]): Promise<void> {
    return this.write((s) => {
      s[projectId] = entries.slice(-this.maxPerProject).map((e) => ({ fileId: e.fileId, assignmentId: e.assignmentId, waveId: e.waveId, revisionKey: e.revisionKey, verifiedAt: e.verifiedAt }));
    });
  }

  async load(projectId: string): Promise<FileIndexEntry[]> {
    return (await this.read())[projectId] ?? [];
  }

  /** A hint only; undefined means "rescan". */
  async lookup(projectId: string, fileId: string): Promise<FileIndexEntry | undefined> {
    return [...(await this.load(projectId))].reverse().find((e) => e.fileId === fileId);
  }

  remove(projectId: string): Promise<void> {
    return this.write((s) => {
      delete s[projectId];
    });
  }
}
