/**
 * What is known here about the issue of each finding (#356): the link, and a
 * post whose outcome is not known yet. Kept in its own small database, so its
 * versions never mix with others. No text of a post is stored, only digests.
 */
import type { Account, Repository } from '../../integrations/github/GitHubClient';
import { AgentError } from '../../shared/types/results';
import { requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import type { PostAction } from './matching';

export const QA_ISSUES_DB_NAME = 'browser-intelligence-agent-qa-issues';
const STORE = 'issues';

export interface IssueLink {
  repositoryId: number;
  repository: string;
  number: number;
  at: number;
}

/** Saved before a post is sent, removed when its outcome is known. While it is there, nothing else is posted for the finding. */
export interface PostIntent {
  digest: string;
  action: PostAction;
  projectKey: string;
  repositoryId: Repository['id'];
  repository: string;
  accountId: Account['id'];
  account: string;
  /** The issue commented on. */
  issue?: number;
  textDigest: string;
  /** Highest issue number, or highest comment ID of the issue, just before the post. Ours is higher. */
  before: number;
  at: number;
  /** When a complete check first did not find it. */
  missingSince?: number;
}

export interface IssueRecord {
  fingerprint: string;
  /** Raised by every change. An approval holds for one revision. */
  revision: number;
  link?: IssueLink;
  intent?: PostIntent;
}

export function openQaIssuesDatabase(name: string = QA_ISSUES_DB_NAME, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'fingerprint' });
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open the QA issues database'));
    req.onblocked = () => reject(new Error('QA issues database open blocked by another connection'));
  });
}

export class IssueStore {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}

  async get(fingerprint: string): Promise<IssueRecord> {
    const store = (await this.getDb()).transaction(STORE).objectStore(STORE);
    return ((await requestToPromise(store.get(fingerprint))) as IssueRecord | undefined) ?? { fingerprint, revision: 0 };
  }

  /** Replaces the link and the intent, if nothing changed since `from` was read. On disk when it returns. */
  async replace(from: IssueRecord, next: Pick<IssueRecord, 'link' | 'intent'>): Promise<IssueRecord> {
    const tx = (await this.getDb()).transaction(STORE, 'readwrite', { durability: 'strict' });
    const done = transactionDone(tx);
    const store = tx.objectStore(STORE);
    const now = (await requestToPromise(store.get(from.fingerprint))) as IssueRecord | undefined;
    if ((now?.revision ?? 0) !== from.revision) {
      await done;
      throw new AgentError('APPROVAL_STALE', 'Something else changed the issue of this finding. Look again.', false);
    }
    const record: IssueRecord = { fingerprint: from.fingerprint, revision: from.revision + 1, ...(next.link && { link: next.link }), ...(next.intent && { intent: next.intent }) };
    store.put(record);
    await done;
    return record;
  }
}
