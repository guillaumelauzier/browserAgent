/**
 * Contacts the owner excluded or deleted (#358), remembered so an import does
 * not bring them back. Deleting a contact must not leave its data behind, so
 * only a keyed hash (HMAC-SHA-256 with a random key made on this device) of
 * each identity key is kept. It cannot be read back, but whoever can open
 * this browser profile has the key too and could test a link they already know.
 */
export interface Suppression {
  /** Random key, hex. Never leaves this device. */
  key: string;
  hashes: string[];
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export const newSuppression = (): Suppression => ({ key: hex(crypto.getRandomValues(new Uint8Array(32))), hashes: [] });

/** Keyed hashes of identity keys (see identity.ts), in the same order. */
export async function hashKeys(secret: string, keys: readonly string[]): Promise<string[]> {
  if (!keys.length) return [];
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Promise.all(keys.map(async (x) => hex(new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(x))).subarray(0, 16))));
}

export const suppress = (s: Suppression, hashes: readonly string[]): Suppression => ({ ...s, hashes: [...new Set([...s.hashes, ...hashes])] });
export const lift = (s: Suppression, hashes: readonly string[]): Suppression => ({ ...s, hashes: s.hashes.filter((h) => !hashes.includes(h)) });
