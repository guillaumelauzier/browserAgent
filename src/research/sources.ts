import type { ResearchProjectDetail, ResearchResponse, SourceEvidence, SourceRejection, SourceVerification, SourceVerificationState } from './types';

/**
 * Source provenance for research answers (#7).
 *
 * Every link a researcher returned (as a platform citation) or mentioned in
 * its answer is checked by a deterministic URL policy, canonicalised and
 * recorded as evidence on the answer it came from: a stable evidence ID, the
 * canonical URL, when the answer was retrieved, a SHA-256 fingerprint binding
 * the URL to the exact answer text, and its verification. Nothing is fetched
 * here: a source is "verified" when the user says so, or when a check the user
 * approved found the quoted text on the page (`SourceVerifier`). A verdict
 * becomes stale when it ages out or newer evidence cites the source.
 */

export const MAX_SOURCE_URL = 2048;
/** A verification older than this is stale and should be checked again. */
export const SOURCE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
export const MAX_VERIFICATION_NOTE = 500;

export interface SourceUrlPolicy {
  /** Allow loopback, private-network, link-local and local-only names. Default false. */
  allowPrivateHosts?: boolean;
  /**
   * Exact origins accepted although private (e.g. the e2e fixture server).
   * Only test builds pass this; production builds leave it empty.
   */
  allowOrigins?: readonly string[];
}

export type SourceUrlCheck = { ok: true; url: string } | { ok: false; reason: SourceRejection };

/** Query parameters that only track the click; they are dropped from the canonical URL. */
const TRACKING = /^(utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_hsenc|_hsmi|igshid)$/i;
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.intranet', '.corp', '.home.arpa', '.localdomain'];

function ipv4(host: string): number[] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : undefined;
}

function privateIpv4([a, b]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a! >= 224
  );
}

function privateIpv6(literal: string): boolean {
  const h = literal.slice(1, -1).toLowerCase();
  if (h === '::' || h === '::1') return true;
  if (/^f[cd][0-9a-f]{0,2}:/.test(h) || /^fe[89ab][0-9a-f]?:/.test(h)) return true; // fc00::/7, fe80::/10
  // IPv4-mapped (::ffff:7f00:1 after URL normalisation): check the embedded IPv4 address.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mapped) {
    const hi = parseInt(mapped[1]!, 16);
    const lo = parseInt(mapped[2]!, 16);
    return privateIpv4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  }
  return /^::ffff:/.test(h);
}

/** Loopback, private-network, link-local, multicast or a name that only resolves locally. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (host.startsWith('[')) return privateIpv6(host);
  const v4 = ipv4(host);
  if (v4) return privateIpv4(v4);
  if (host === 'localhost' || !host.includes('.')) return true;
  return LOCAL_SUFFIXES.some((s) => host.endsWith(s));
}

/**
 * Checks a source link and returns its canonical form: http(s) only, no
 * credentials, no private or local hosts (unless the policy allows them),
 * no fragment and no click-tracking parameters. Rejected links are never
 * stored, shown as links or opened.
 */
export function checkSourceUrl(raw: string, policy: SourceUrlPolicy = {}): SourceUrlCheck {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'invalid' };
  if (raw.length > MAX_SOURCE_URL) return { ok: false, reason: 'too_long' };
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, reason: 'scheme' };
  if (u.username || u.password) return { ok: false, reason: 'credentials' };
  if (!policy.allowPrivateHosts && isPrivateHost(u.hostname) && !policy.allowOrigins?.includes(u.origin)) return { ok: false, reason: 'private_host' };
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  if (![...u.searchParams.keys()].length) u.search = '';
  const url = u.toString();
  return url.length > MAX_SOURCE_URL ? { ok: false, reason: 'too_long' } : { ok: true, url };
}

/** Stable, non-secret ID for a source within a project (FNV-1a, two seeds). Not a security boundary. */
export function sourceEvidenceId(projectId: string, canonicalUrl: string): string {
  const fnv = (s: string, seed: number) => {
    let h = seed >>> 0;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  };
  const key = `${projectId}\n${canonicalUrl}`;
  return `src-${fnv(key, 0x811c9dc5)}${fnv(key, 0x050c5d1f)}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const URL_IN_TEXT = /https?:\/\/[^\s<>()[\]{}"'`]+/g;
const trimTrailing = (s: string) => s.replace(/[.,;:!?*_~]+$/, '');

/** The links an answer carries: platform citations first, then links mentioned in the text. */
export function sourceCandidates(r: Pick<ResearchResponse, 'citations' | 'text'>): { raw: string; fromPlatform: boolean }[] {
  return [...(r.citations ?? []).map((raw) => ({ raw, fromPlatform: true })), ...(r.text.match(URL_IN_TEXT) ?? []).map((m) => ({ raw: trimTrailing(m), fromPlatform: false }))];
}

/** Evidence derived from one answer: one record per canonical URL, plus counts of rejected links. */
export async function deriveEvidence(
  projectId: string,
  r: ResearchResponse,
  policy: SourceUrlPolicy = {},
): Promise<{ sources: SourceEvidence[]; rejected: Partial<Record<SourceRejection, number>> }> {
  const byUrl = new Map<string, SourceEvidence>();
  const rejected: Partial<Record<SourceRejection, number>> = {};
  const textHash = await sha256Hex(r.text);
  for (const c of sourceCandidates(r)) {
    const checked = checkSourceUrl(c.raw, policy);
    if (!checked.ok) {
      rejected[checked.reason] = (rejected[checked.reason] ?? 0) + 1;
      continue;
    }
    const existing = byUrl.get(checked.url);
    if (existing) {
      existing.fromPlatform ||= c.fromPlatform;
      continue;
    }
    byUrl.set(checked.url, {
      evidenceId: sourceEvidenceId(projectId, checked.url),
      canonicalUrl: checked.url,
      retrievedAt: r.receivedAt,
      fromPlatform: c.fromPlatform,
      fingerprint: await sha256Hex(`${checked.url}\n${r.id}\n${textHash}`),
      verification: { state: 'unverified' },
    });
  }
  return { sources: [...byUrl.values()], rejected };
}

/** Answers whose sources count: completed research answers (not coordinator turns). */
export function sourceResponses(detail: Pick<ResearchProjectDetail, 'assignments' | 'responses'>): ResearchResponse[] {
  const ids = new Set(detail.assignments.filter((a) => a.kind !== 'coordinate' && a.state === 'completed').map((a) => a.responseId));
  return detail.responses.filter((r) => ids.has(r.id));
}

export type ProjectSourceState = SourceVerificationState | 'stale';

/** One source across a project's answers. */
export interface ProjectSource {
  evidenceId: string;
  canonicalUrl: string;
  /** Session names that cited it. */
  citedBy: string[];
  fromPlatform: boolean;
  firstRetrievedAt: number;
  lastRetrievedAt: number;
  /** SHA-256 over the sorted fingerprints of every answer citing it. */
  fingerprint: string;
  state: ProjectSourceState;
  /** Why the state is `stale`. */
  staleReason?: string;
  verification?: SourceVerification;
  occurrences: number;
}

/**
 * The effective state of a source: the user's latest verdict, unless it is
 * older than `maxAgeMs`, newer evidence cites the source after it, or it was
 * made against different evidence (fingerprint).
 */
export function sourceState(
  occurrences: Pick<SourceEvidence, 'retrievedAt' | 'verification'>[],
  opts: { now: number; maxAgeMs?: number; fingerprint?: string },
): { state: ProjectSourceState; verification?: SourceVerification; staleReason?: string } {
  const latest = occurrences
    .map((o) => o.verification)
    .filter((v) => v.state !== 'unverified' && v.at !== undefined)
    .sort((a, b) => b.at! - a.at!)[0];
  if (!latest) return { state: 'unverified' };
  const maxAge = opts.maxAgeMs ?? SOURCE_MAX_AGE_MS;
  if (opts.now - latest.at! > maxAge) return { state: 'stale', verification: latest, staleReason: `Checked more than ${Math.round(maxAge / 86_400_000)} day(s) ago.` };
  if (occurrences.some((o) => o.retrievedAt > latest.at!)) return { state: 'stale', verification: latest, staleReason: 'Cited again after it was checked.' };
  if (opts.fingerprint && latest.fingerprint && latest.fingerprint !== opts.fingerprint) return { state: 'stale', verification: latest, staleReason: 'The evidence changed after it was checked.' };
  return { state: latest.state, verification: latest };
}

/** Groups the evidence stored on a project's answers by canonical URL (synchronous; no fingerprint check). */
export function groupSources(detail: Pick<ResearchProjectDetail, 'project' | 'assignments' | 'responses'>, opts: { now: number; maxAgeMs?: number }): Omit<ProjectSource, 'fingerprint'>[] {
  const groups = new Map<string, { evidence: SourceEvidence[]; citedBy: string[] }>();
  for (const r of sourceResponses(detail)) {
    const name = detail.project.sessionNames[r.sessionId] ?? r.sessionId;
    for (const e of r.sources ?? []) {
      const g = groups.get(e.canonicalUrl) ?? { evidence: [], citedBy: [] };
      g.evidence.push(e);
      if (!g.citedBy.includes(name)) g.citedBy.push(name);
      groups.set(e.canonicalUrl, g);
    }
  }
  return [...groups.entries()].map(([canonicalUrl, g]) => {
    const s = sourceState(g.evidence, opts);
    return {
      evidenceId: g.evidence[0]!.evidenceId,
      canonicalUrl,
      citedBy: g.citedBy,
      fromPlatform: g.evidence.some((e) => e.fromPlatform),
      firstRetrievedAt: Math.min(...g.evidence.map((e) => e.retrievedAt)),
      lastRetrievedAt: Math.max(...g.evidence.map((e) => e.retrievedAt)),
      state: s.state,
      ...(s.staleReason && { staleReason: s.staleReason }),
      ...(s.verification && { verification: s.verification }),
      occurrences: g.evidence.length,
    };
  });
}

/** SHA-256 over sorted per-answer fingerprints: changes whenever the evidence for a source changes. */
export function aggregateFingerprint(fingerprints: string[]): Promise<string> {
  return sha256Hex([...fingerprints].sort().join('\n'));
}
