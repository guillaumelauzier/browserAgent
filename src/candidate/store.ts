import { requestToPromise, transactionDone } from '../storage/indexeddb/db';
import { notFound, type CandidateAttachment, type CandidateDraft, type CandidateFact, type CandidateProfile, type CandidateSnapshot } from './types';

/**
 * Candidate data lives in its own IndexedDB database (#342): tasks, CRM, logs
 * and diagnostics never open it, and it is versioned and deleted on its own.
 */
export const CANDIDATE_DB_NAME = 'browser-intelligence-agent-candidate';
export const CANDIDATE_DB_VERSION = 1;
const PROFILES = 'profiles';
const CHILDREN = ['facts', 'attachments', 'drafts'] as const;
const ALL = [PROFILES, ...CHILDREN];

export function openCandidateDatabase(name: string = CANDIDATE_DB_NAME, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, CANDIDATE_DB_VERSION);
    req.onupgradeneeded = (e) => {
      if (e.oldVersion < 1) {
        req.result.createObjectStore(PROFILES, { keyPath: 'id' });
        // Profile and id form the key together, so no lookup can cross a profile.
        for (const s of CHILDREN) req.result.createObjectStore(s, { keyPath: ['profileId', 'id'] });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open candidate database'));
    req.onblocked = () => reject(new Error('Candidate database open blocked by another connection'));
  });
}

interface Children {
  facts: CandidateFact;
  attachments: CandidateAttachment;
  drafts: CandidateDraft;
}

export interface CandidateWriter {
  put<K extends keyof Children>(store: K, value: Children[K]): void;
  delete(store: keyof Children, id: string): void;
}

/** Every key of one profile: arrays sort after strings, so `[id, []]` closes the range. */
const ofProfile = (profileId: string) => IDBKeyRange.bound([profileId], [profileId, []]);

async function read(tx: IDBTransaction, profileId: string): Promise<CandidateSnapshot> {
  const [profile, facts, attachments, drafts] = await Promise.all([
    requestToPromise(tx.objectStore(PROFILES).get(profileId) as IDBRequest<CandidateProfile | undefined>),
    ...CHILDREN.map((s) => requestToPromise(tx.objectStore(s).getAll(ofProfile(profileId)))),
  ]);
  if (!profile) throw notFound('Candidate profile');
  return { profile, facts: facts as CandidateFact[], attachments: attachments as CandidateAttachment[], drafts: drafts as CandidateDraft[] };
}

export class CandidateStore {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}

  async listProfiles(): Promise<CandidateProfile[]> {
    const db = await this.getDb();
    const all = (await requestToPromise(db.transaction(PROFILES, 'readonly').objectStore(PROFILES).getAll())) as CandidateProfile[];
    return all.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async createProfile(profile: CandidateProfile): Promise<void> {
    const tx = (await this.getDb()).transaction(PROFILES, 'readwrite');
    tx.objectStore(PROFILES).add(profile);
    await transactionDone(tx);
  }

  async load(profileId: string): Promise<CandidateSnapshot> {
    return read((await this.getDb()).transaction(ALL, 'readonly'), profileId);
  }

  /**
   * Reads one profile and applies `change` in the same transaction, so a
   * decision and its write see the same data. `change` is synchronous; if it
   * throws, nothing is written.
   */
  async update<T>(profileId: string, change: (s: CandidateSnapshot, w: CandidateWriter) => T): Promise<T> {
    const tx = (await this.getDb()).transaction(ALL, 'readwrite');
    const done = transactionDone(tx);
    try {
      const snapshot = await read(tx, profileId);
      const own = <V extends { profileId: string }>(v: V) => {
        if (v.profileId !== profileId) throw new Error('record of another profile');
        return v;
      };
      const result = change(snapshot, { put: (s, v) => void tx.objectStore(s).put(own(v)), delete: (s, id) => void tx.objectStore(s).delete([profileId, id]) });
      await done;
      return result;
    } catch (e) {
      done.catch(() => undefined);
      try {
        tx.abort();
      } catch {
        /* already finished */
      }
      throw e;
    }
  }

  /** Physically removes the profile and everything stored under it, in one transaction. */
  async deleteProfile(profileId: string): Promise<void> {
    const tx = (await this.getDb()).transaction(ALL, 'readwrite');
    tx.objectStore(PROFILES).delete(profileId);
    for (const s of CHILDREN) tx.objectStore(s).delete(ofProfile(profileId));
    await transactionDone(tx);
  }
}
