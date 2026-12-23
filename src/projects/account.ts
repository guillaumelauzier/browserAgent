/**
 * Which test account a page shows (#344). The owner points at the place where
 * the site shows it, and a salted fingerprint of its text is kept, never the
 * text. The answer can only stop or hold a run.
 */
import type { AccountMark } from './types';

/** What a page shows at the owner's selector. `text` only when exactly one visible element matches. */
export interface AccountSeen { matches: number; text?: string }
/** Reads the top document of a tab. Rejects, or gives no text, when the account cannot be seen. */
export type AccountReader = (tabId: number, selector: string) => Promise<AccountSeen>;

/** match: the remembered account. other: another text was there for the whole wait. unseen: nothing to compare. */
export type AccountState = 'match' | 'other' | 'unseen';

export const MARK_RE = /^[0-9a-f]{32}\.[0-9a-f]{64}$/;
const POLL_MS = 200;

const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

async function digest(salt: string, text: string): Promise<string> {
  const plain = text.normalize('NFKC').replace(/\s+/g, ' ').trim();
  return `${salt}.${hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}\n${plain}`))))}`;
}

export const markOf = (text: string): Promise<string> => digest(hex(crypto.getRandomValues(new Uint8Array(16))), text);
const matches = async (mark: string, text: string): Promise<boolean> => (await digest(mark.slice(0, 32), text)) === mark;

/**
 * Compares until it matches or the time is up, because sites fill in the
 * account after the page has loaded. Without `needed`, a page that shows no
 * account is not waited for.
 */
export async function accountState(read: AccountReader, tabId: number, mark: AccountMark, waitMs: number, needed: boolean): Promise<AccountState> {
  const until = Date.now() + waitMs;
  for (;;) {
    const text = (await read(tabId, mark.selector).catch(() => undefined))?.text;
    if (text !== undefined && (await matches(mark.mark, text))) return 'match';
    if (text === undefined && !needed) return 'unseen';
    if (Date.now() >= until) return text === undefined ? 'unseen' : 'other';
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}
