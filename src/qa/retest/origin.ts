/** Which address a retest may touch (#357). Exact origins only; there are no patterns. */
import { isManualOnlyDomain } from '../../security/policy/SecurityPolicy';

/** The origin of an address, or undefined when anything about it is unusual. */
function originOf(address: unknown): string | undefined {
  if (typeof address !== 'string' || address.length > 4000 || !/^https?:\/\/[^/\\]/i.test(address) || /[\s\\\p{Cc}\p{Cf}]/u.test(address)) return undefined;
  try {
    const u = new URL(address);
    return u.username || u.password || u.hostname.endsWith('.') ? undefined : u.origin;
  } catch {
    return undefined;
  }
}

/** What the owner typed, as an exact origin. A path, query or user name is refused, not dropped. */
export function parseOrigin(typed: unknown): string | undefined {
  const text = typeof typed === 'string' ? typed.trim() : '';
  const origin = /^[a-z]+:\/\/[^/?#@*]+\/?$/i.test(text) ? originOf(text) : undefined;
  return origin && !isManualOnlyDomain(origin) ? origin : undefined;
}

export const isOnOrigin = (address: unknown, approved: string): boolean => originOf(address) === approved;
