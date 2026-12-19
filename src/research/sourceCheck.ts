import { checkSourceUrl, type SourceUrlPolicy } from './sources';
import type { SourceVerification } from './types';

/**
 * Pure rules for checking cited sources against the pages they point to (#7,
 * owner decision 2026-12-19: fetch with approval). What an answer claims a
 * source says, which sites a check would visit, whether a page contains the
 * claim, and what verdict that gives. No I/O here; `SourceVerifier` does the
 * fetching after the user approves the list of sites.
 */

/** Shortest quote worth comparing; shorter quoted words ("yes", a name) prove nothing. */
export const MIN_CLAIM_CHARS = 12;
export const MAX_CLAIM_CHARS = 400;
export const MAX_CLAIMS_PER_SOURCE = 5;
/** Share of a quote's words that must appear together on the page. */
export const DEFAULT_MATCH_THRESHOLD = 0.85;
export const MAX_EVIDENCE_CHARS = 240;

const URL_IN_TEXT = /https?:\/\/[^\s<>()[\]{}"'`]+/g;
const trimTrailing = (s: string) => s.replace(/[.,;:!?*_~]+$/, '');
/** "…", “…”, «…» and > blockquote lines. Single quotes are left out: apostrophes break them. */
const QUOTES = [/"([^"\n]+)"/g, /\u201c([^\u201d\n]+)\u201d/g, /\u00ab\s?([^\u00bb\n]+?)\s?\u00bb/g];

/**
 * What the answer quotes next to a link: quoted text and blockquote lines in
 * the paragraph that carries the link (whose canonical form is `canonicalUrl`).
 * A link that is only a platform citation, or has no quote beside it, has no
 * claim: its page can be checked for reachability only.
 */
export function sourceClaims(text: string, canonicalUrl: string, policy: SourceUrlPolicy = {}): string[] {
  const claims: string[] = [];
  for (const para of text.split(/\n\s*\n/)) {
    const links = (para.match(URL_IN_TEXT) ?? []).map(trimTrailing);
    const cites = links.some((l) => {
      const c = checkSourceUrl(l, policy);
      return c.ok && c.url === canonicalUrl;
    });
    if (!cites) continue;
    // Quotes are looked for with the links taken out, so a quoted URL is not a claim.
    const prose = para.replace(URL_IN_TEXT, ' ');
    const found = [...QUOTES.flatMap((re) => [...prose.matchAll(re)].map((m) => m[1]!)), ...prose.split('\n').filter((l) => /^\s*>/.test(l)).map((l) => l.replace(/^\s*>\s?/, ''))];
    for (const q of found) {
      const claim = q.replace(/\s+/g, ' ').trim();
      if (claim.length < MIN_CLAIM_CHARS) continue;
      const clipped = claim.slice(0, MAX_CLAIM_CHARS);
      if (!claims.includes(clipped)) claims.push(clipped);
    }
  }
  return claims.slice(0, MAX_CLAIMS_PER_SOURCE);
}

/** Lower case, NFKC, typographic quotes and dashes folded, punctuation dropped, whitespace collapsed. */
export function normaliseForMatch(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ClaimMatch {
  matched: boolean;
  /** 1 for an exact (normalised) match; else the best share of the quote's words found together. */
  score: number;
  /** Page text around the match (normalised), for the record. Absent when nothing matched. */
  excerpt?: string;
}

/**
 * Whether the page contains the quoted text. Exact after normalisation, or
 * else the best window of the page's words (as long as the quote) that holds
 * at least `threshold` of the quote's words. Kept simple on purpose: it
 * tolerates small edits and paraphrased punctuation, not rewording.
 */
export function matchClaim(pageText: string, claim: string, threshold = DEFAULT_MATCH_THRESHOLD): ClaimMatch {
  const page = normaliseForMatch(pageText);
  const quote = normaliseForMatch(claim);
  if (!quote) return { matched: false, score: 0 };
  const exact = page.indexOf(quote);
  if (exact >= 0) return { matched: true, score: 1, excerpt: excerptAt(page, exact, quote.length) };
  const words = page.split(' ');
  const want = quote.split(' ');
  const n = want.length;
  if (!words.length || words.length < n) return { matched: false, score: 0 };
  const need = new Map<string, number>();
  for (const w of want) need.set(w, (need.get(w) ?? 0) + 1);
  const have = new Map<string, number>();
  let hits = 0;
  const add = (w: string, d: 1 | -1) => {
    const before = have.get(w) ?? 0;
    const after = before + d;
    have.set(w, after);
    const cap = need.get(w) ?? 0;
    hits += Math.min(after, cap) - Math.min(before, cap);
  };
  let best = 0;
  let bestAt = 0;
  for (let i = 0; i < words.length; i++) {
    add(words[i]!, 1);
    if (i >= n) add(words[i - n]!, -1);
    if (i >= n - 1 && hits > best) {
      best = hits;
      bestAt = i - n + 1;
    }
  }
  const score = best / n;
  if (score < threshold) return { matched: false, score };
  const start = words.slice(0, bestAt).join(' ').length + (bestAt ? 1 : 0);
  return { matched: true, score, excerpt: excerptAt(page, start, words.slice(bestAt, bestAt + n).join(' ').length) };
}

function excerptAt(text: string, start: number, length: number): string {
  const pad = Math.max(20, Math.floor((MAX_EVIDENCE_CHARS - length) / 2));
  const from = Math.max(0, start - pad);
  const to = Math.min(text.length, start + length + pad, from + MAX_EVIDENCE_CHARS);
  return `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`;
}

/** The distinct sites (host names) a check of these URLs would open, in first-seen order. */
export function collectDomains(urls: string[], policy: SourceUrlPolicy = {}): string[] {
  const out: string[] = [];
  for (const raw of urls) {
    const c = checkSourceUrl(raw, policy);
    if (!c.ok) continue;
    const host = new URL(c.url).hostname.toLowerCase();
    if (!out.includes(host)) out.push(host);
  }
  return out;
}

/** The same site, allowing only the usual http→https and www. redirects. */
export function sameSite(a: string, b: string): boolean {
  const bare = (h: string) => h.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  return bare(a) === bare(b);
}

/** A verdict the user made (or one stored before automatic checks existed). Automatic checks never replace it. */
export function isManualVerdict(v: SourceVerification | undefined): boolean {
  return !!v && v.state !== 'unverified' && v.by !== 'auto';
}

/** What reading a cited page gave. */
export type PageReadOutcome =
  | { kind: 'loaded'; status?: number; text: string }
  /** The page could not be loaded at all (DNS, connection, browser error page). */
  | { kind: 'unreachable'; detail: string };

export type SourceCheckOutcome = 'match' | 'no_match' | 'unreachable' | 'no_claim';

export interface SourceCheckVerdict {
  outcome: SourceCheckOutcome;
  /** Absent when the check gives no verdict (reachable, but nothing quoted to compare). */
  state?: 'verified' | 'disputed';
  /** Why: for the user and the stored note. */
  reason: string;
  /** Page text that matched (sanitised, clipped). */
  evidence?: string;
  score?: number;
}

/**
 * The verdict rules: a page that answered with an HTTP error, or could not be
 * loaded, is disputed; a page that contains every quoted claim is checked; a
 * page missing any of them is disputed; a reachable page with nothing quoted
 * gets no verdict (reachability alone does not show the source says anything).
 */
export function decideVerdict(page: PageReadOutcome, claims: string[], threshold = DEFAULT_MATCH_THRESHOLD): SourceCheckVerdict {
  if (page.kind === 'unreachable') return { outcome: 'unreachable', state: 'disputed', reason: `The page could not be loaded: ${page.detail}` };
  if (page.status !== undefined && page.status >= 400) return { outcome: 'unreachable', state: 'disputed', reason: `The page answered HTTP ${page.status}.` };
  if (!claims.length) return { outcome: 'no_claim', reason: 'The page loaded, but the answer quotes nothing from it to compare.' };
  let worst: { claim: string; m: ClaimMatch } | undefined;
  let best: ClaimMatch | undefined;
  for (const claim of claims) {
    const m = matchClaim(page.text, claim, threshold);
    if (!m.matched) {
      if (!worst || m.score < worst.m.score) worst = { claim, m };
    } else if (!best || m.score > best.score) best = m;
  }
  if (worst) {
    const q = worst.claim.length > 80 ? `${worst.claim.slice(0, 80)}…` : worst.claim;
    return { outcome: 'no_match', state: 'disputed', reason: `Quoted text not found on the page: "${q}"`, score: worst.m.score };
  }
  return { outcome: 'match', state: 'verified', reason: claims.length === 1 ? 'The page contains the quoted text.' : `The page contains all ${claims.length} quoted passages.`, ...(best?.excerpt && { evidence: best.excerpt }), score: best?.score ?? 1 };
}
