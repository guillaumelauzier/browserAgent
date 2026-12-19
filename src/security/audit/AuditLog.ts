import type { AuditEntry } from '../../shared/types/messages';
import type { BrowserAction } from '../../shared/types/actions';
import { LIMITS } from '../../shared/constants';
import { scrubSecrets } from '../credentials';
import { normalizeNavigableUrl } from '../../shared/util/url';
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
    copy.url = redactNavigationUrl(action.url);
  }
  return copy;
}

/**
 * A navigate/openTab action as the side panel shows it (timeline, approval
 * prompt): the address without credentials or token parameters (#13). The
 * action that executes keeps the real address; only this copy is redacted.
 */
export function redactActionForDisplay<A extends BrowserAction>(action: A): A {
  if ((action.type !== 'navigate' && action.type !== 'openTab') || typeof action.url !== 'string') return action;
  const url = redactNavigationUrl(action.url);
  return url === action.url ? action : { ...action, url };
}

/**
 * Like redactUrl, for an address as the user or model typed it: a schemeless
 * "user:pw@host" is read the way navigation reads it (https://user:pw@host/).
 */
export function redactNavigationUrl(raw: string): string {
  const normalized = normalizeNavigableUrl(raw);
  if (normalized) {
    try {
      const u = new URL(normalized);
      if (u.username || u.password) return redactUrl(normalized);
    } catch {
      /* fall through */
    }
  }
  // Not navigable as written ("user:pw@host" reads as a "user:" scheme): still drop a leading userinfo.
  return redactUrl(raw).replace(/^((?:[a-z][a-z0-9+.-]*:)?\/\/)?[^\s/?#@]+@/i, '$1redacted@');
}

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;

/** Free text (summaries, evidence, error messages) with every embedded URL redacted. */
export function redactUrlsInText(text: string): string {
  return scrubSecrets(text.replace(URL_IN_TEXT, (u) => redactUrl(u)));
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
