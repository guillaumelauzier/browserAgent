/**
 * Which addresses a company inspection may open (#367). Deterministic: the
 * owner's approved domains decide, never page text, a canonical link or a
 * redirect. Everything else is refused, and an address that imitates an
 * approved domain is reported for review.
 */
import { domainMatches } from '../../shared/util/url';

export interface ApprovedCompany {
  /** The owner's own stable key for this company. */
  id: string;
  /** Name the owner knows it by; only compared, never stored as a fact. */
  name: string;
  /** ISO 3166-1 alpha-2, when the owner knows it. */
  country?: string;
  /** Approved official domains. A domain covers its subdomains. */
  domains: readonly string[];
  /** Approved subsidiaries: their pages may be read, and their facts name them. */
  subsidiaries?: readonly { name: string; domain: string }[];
}

export type AddressRefusal = 'invalid' | 'private_network' | 'lookalike' | 'outside_domains' | 'ambiguous_domain' | 'login' | 'download';

export type AddressCheck = { ok: true; url: string; subsidiary?: string } | { ok: false; reason: AddressRefusal; host?: string };

const LOGIN_RE = /(?:^|[/_.-])(?:log-?in|sign-?in|sign-?up|register|account|my-?account|mein-?konto|anmelden|connexion|accedi|inloggen|auth|sso|admin|wp-admin|checkout|cart|warenkorb|panier)(?:[/_.-]|$)/i;
const LOGIN_HOST_RE = /^(?:login|signin|auth|sso|accounts?|admin|intranet)\./i;
const DOWNLOAD_RE = /\.(?:pdf|zip|gz|tar|7z|rar|exe|msi|dmg|pkg|apk|docx?|xlsx?|pptx?|csv|xml|json|mp[34]|mov|avi|jpe?g|png|gif|svg|webp|ics|vcf)$/i;
/** Names that only resolve inside a network. Every literal IP address is refused as well. */
const PRIVATE_NAME_RE = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|private|home\.arpa)$/i;

export const hostKey = (host: string): string => host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');

const isIpLiteral = (host: string) => host.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);

/** Letters often swapped to imitate a name. */
const fold = (s: string) => s.replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/0/g, 'o').replace(/[1!|]/g, 'l').replace(/i/g, 'l').replace(/5/g, 's').replace(/-/g, '');

/** Whether one edit (change, insert, delete or neighbour swap) turns `a` into `b`. */
function oneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const rest = (s: string, n: number) => s.slice(i + n);
  return rest(a, 1) === rest(b, 1) || rest(a, 1) === rest(b, 0) || rest(a, 0) === rest(b, 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(a, 2) === rest(b, 2));
}

/** Second-level parts that are registries, not names ("example.co.uk"). */
const REGISTRY_PARTS = new Set(['co', 'com', 'net', 'org', 'gov', 'ac', 'edu', 'or', 'ne', 'go']);

/** First parts that name a service, not a company. */
const GENERIC_PARTS = new Set(['shop', 'store', 'app', 'web', 'blog', 'site', 'en', 'de', 'fr', 'it', 'es', 'nl', 'uk', 'us', 'eu', 'corporate', 'about', 'home']);

/** The part of a host that carries the name: "shop.example.co.uk" → "example". */
function nameLabel(host: string): string {
  const parts = hostKey(host).split('.');
  let i = parts.length - 2;
  if (i > 0 && REGISTRY_PARTS.has(parts[i]!) && parts[parts.length - 1]!.length === 2) i--;
  return parts[Math.max(0, i)]!;
}

/**
 * Whether `host` imitates `domain`: the same name under another ending, a
 * near-identical or confusable spelling, the name inside a longer one, or an
 * internationalised name. A person must decide; it is never opened.
 */
export function looksLike(host: string, domain: string): boolean {
  if (domainMatches(host, hostKey(domain))) return false;
  // An approved subdomain ("brand.hosting.example") is named by its own first part, not by the host's.
  const first = hostKey(domain).split('.')[0]!;
  const want = GENERIC_PARTS.has(first) ? nameLabel(domain) : first;
  if (want.length < 3) return false;
  const labels = hostKey(host).split('.');
  if (labels.some((l) => l.startsWith('xn--'))) return true;
  if (labels.some((l) => `-${l}-`.includes(`-${want}-`))) return true;
  const got = nameLabel(host);
  return want.length >= 5 && (fold(got) === fold(want) || oneEdit(got, want));
}

/**
 * Checks an address against one company's approved domains. `others` are the
 * rest of the owner's list: a domain approved for two companies cannot say
 * which one a page belongs to.
 */
export function checkAddress(raw: string, company: ApprovedCompany, others: readonly ApprovedCompany[] = []): AddressCheck {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || !host) return { ok: false, reason: 'invalid' };
  if (isIpLiteral(host) || PRIVATE_NAME_RE.test(host) || !host.includes('.')) return { ok: false, reason: 'private_network', host };
  if (u.port) return { ok: false, reason: 'outside_domains', host };
  const covers = (c: ApprovedCompany) => [...c.domains, ...(c.subsidiaries ?? []).map((s) => s.domain)].some((d) => domainMatches(host, hostKey(d)));
  if (!covers(company)) {
    const like = [...company.domains, ...(company.subsidiaries ?? []).map((s) => s.domain)].some((d) => looksLike(host, d));
    return { ok: false, reason: like ? 'lookalike' : 'outside_domains', host };
  }
  if (others.some((o) => o.id !== company.id && covers(o))) return { ok: false, reason: 'ambiguous_domain', host };
  if (LOGIN_HOST_RE.test(host) || LOGIN_RE.test(u.pathname)) return { ok: false, reason: 'login', host };
  if (DOWNLOAD_RE.test(u.pathname)) return { ok: false, reason: 'download', host };
  u.hash = '';
  // The most specific approved domain wins ("sub.example.com" may be a subsidiary of "example.com").
  const own = company.domains.filter((d) => domainMatches(host, hostKey(d))).map((d) => hostKey(d).length);
  const sub = (company.subsidiaries ?? []).filter((s) => domainMatches(host, hostKey(s.domain))).sort((a, b) => hostKey(b.domain).length - hostKey(a.domain).length)[0];
  return { ok: true, url: u.toString(), ...(sub && hostKey(sub.domain).length > Math.max(0, ...own) && { subsidiary: sub.name }) };
}
