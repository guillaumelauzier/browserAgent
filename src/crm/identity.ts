/**
 * Stable contact identity (#71, #73): the CRM's own ID when the row has one,
 * otherwise the normalized LinkedIn profile slug. Row numbers are never an
 * identity: rows move when someone sorts or inserts.
 */
import { normalizeProfileUrl } from './profileUrl';

export const MAX_CRM_ID_CHARS = 128;

export function normalizeCrmId(value: string | undefined): string | undefined {
  const v = (value ?? '').trim().replace(/\s+/g, ' ');
  if (!v || v.length > MAX_CRM_ID_CHARS) return undefined;
  return v;
}

/** Every key the row can be matched by. Two rows sharing any key are the same contact. */
export function identityKeys(crmId: string | undefined, profileUrl: string | undefined): string[] {
  const keys: string[] = [];
  const id = normalizeCrmId(crmId);
  if (id) keys.push(`crm:${id.toLowerCase()}`);
  if (profileUrl) {
    const p = normalizeProfileUrl(profileUrl);
    if (p.ok) keys.push(`li:${p.slug}`);
  }
  return keys;
}

/** Common keys do not authorize a match when another key of the same kind conflicts. */
export function identityKeysDisagree(a: readonly string[], b: readonly string[]): boolean {
  return ['crm:', 'li:'].some((prefix) => {
    const left = a.filter((k) => k.startsWith(prefix));
    const right = b.filter((k) => k.startsWith(prefix));
    return !!left.length && !!right.length && (!left.every((k) => right.includes(k)) || !right.every((k) => left.includes(k)));
  });
}

/** The primary stable ID: CRM ID first, profile second. Undefined when the row has neither. */
export function contactIdFor(crmId: string | undefined, profileUrl: string | undefined): string | undefined {
  return identityKeys(crmId, profileUrl)[0];
}
