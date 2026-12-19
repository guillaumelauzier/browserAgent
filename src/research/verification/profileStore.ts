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
import { ProjectScopeError } from './projectScope';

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
