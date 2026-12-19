import type { AuditEntry } from '../../shared/types/messages';
import type { BrowserAction } from '../../shared/types/actions';
import { LIMITS } from '../../shared/constants';
import { scrubSecrets } from '../credentials';
import { STORES, requestToPromise, transactionDone } from '../../storage/indexeddb/db';

export interface AuditLog {
  append(entry: AuditEntry): Promise<void>;
  recent(limit?: number): Promise<AuditEntry[]>;
  clear(): Promise<void>;
}

/**
 * Removes user-typed content from an action before it is persisted, and
 * credentials from navigation addresses: user:password@ and token-shaped
 * query parameters (#13).
 */
export function redactAction(action: BrowserAction): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...action };
  if (action.type === 'type') {
    copy.text = `[${action.text.length} chars]`;
  }
  if ((action.type === 'navigate' || action.type === 'openTab') && typeof action.url === 'string') {
    copy.url = redactUrl(action.url);
  }
  return copy;
}

/** A URL without embedded credentials or token query parameters, for logs and audit. */
export function redactUrl(raw: string): string {
  let out = raw;
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = 'redacted';
      u.password = '';
      out = u.toString();
    }
  } catch {
    /* not a URL: scrub the text as it is */
  }
  return scrubSecrets(out);
}

export class IndexedDbAuditLog implements AuditLog {
  constructor(
    private readonly getDb: () => Promise<IDBDatabase>,
    private readonly maxEntries: number = LIMITS.auditMaxEntries,
  ) {}

  async append(entry: AuditEntry): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(STORES.audit, 'readwrite');
    const store = tx.objectStore(STORES.audit);
    const { id: _ignored, ...rest } = entry;
    store.add(rest);
    // Cap size: delete oldest beyond maxEntries.
    const count = await requestToPromise(store.count());
    if (count > this.maxEntries) {
      let toDelete = count - this.maxEntries;
      const cursorReq = store.openCursor();
      await new Promise<void>((resolve, reject) => {
        cursorReq.onsuccess = () => {
          const c = cursorReq.result;
          if (!c || toDelete <= 0) return resolve();
          c.delete();
          toDelete--;
          c.continue();
        };
        cursorReq.onerror = () => reject(cursorReq.error);
      });
    }
    await transactionDone(tx);
  }

  async recent(limit = 100): Promise<AuditEntry[]> {
    const db = await this.getDb();
    const tx = db.transaction(STORES.audit, 'readonly');
    const out: AuditEntry[] = [];
    const cursorReq = tx.objectStore(STORES.audit).openCursor(null, 'prev');
    await new Promise<void>((resolve, reject) => {
      cursorReq.onsuccess = () => {
        const c = cursorReq.result;
        if (!c || out.length >= limit) return resolve();
        out.push(c.value as AuditEntry);
        c.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
    return out;
  }

  async clear(): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(STORES.audit, 'readwrite');
    tx.objectStore(STORES.audit).clear();
    await transactionDone(tx);
  }
}

/** For tests and environments without IndexedDB. */
export class MemoryAuditLog implements AuditLog {
  readonly entries: AuditEntry[] = [];
  private nextId = 1;
  async append(entry: AuditEntry): Promise<void> {
    this.entries.push({ ...entry, id: this.nextId++ });
  }
  async recent(limit = 100): Promise<AuditEntry[]> {
    return this.entries.slice(-limit).reverse();
  }
  async clear(): Promise<void> {
    this.entries.length = 0;
  }
}
