/**
 * Research quality and provenance (issue #62). See docs/RESEARCH-QUALITY.md.
 *
 * Delivery is not accuracy. A receipt verified in Drive (#37, receipt.v1)
 * proves a document exists where it should; it says nothing about whether the
 * claims inside are true. This module keeps the two apart:
 *
 *  - provenance: every piece of evidence has a canonical source URL, a stable
 *    source id and a stable evidence id derived from content, never from
 *    array positions or model output;
 *  - deduplication: exact duplicates and the same quote from the same
 *    canonical source under a different URL spelling are merged, with a record
 *    of what was merged;
 *  - claim support: each claim is supported, unsupported, conflicting,
 *    stale-source or unresolved by deterministic rules over its evidence;
 *  - a quality summary that reports delivery and accuracy separately.
 *
 * Pure functions with no I/O: nothing here fetches a URL or asks a model.
 * Independent checks (opening the source, reading the quote) are recorded as
 * evidence fields by whoever performed them.
 */
import type { ReportSource } from './report';
import type { ReceiptV1 } from './protocol/schemas';

/* ------------------------------------------------------------------ */
/* Canonical URLs and stable ids                                       */
/* ------------------------------------------------------------------ */

/** Query parameters that identify a campaign or click, not the resource. */
export const TRACKING_PARAMS: readonly string[] = ['fbclid', 'gclid', 'dclid', 'msclkid', 'mc_cid', 'mc_eid', 'ref_src', 'igshid', '_hsenc', '_hsmi'];
const TRACKING_PREFIXES = ['utm_'];

export type CanonicalUrl = { ok: true; url: string } | { ok: false; reason: string };

/**
 * The canonical form of a source URL, used for identity and deduplication:
 * http(s) only, no credentials; scheme reported as https; host lowercased
 * without a leading "www." and without a default port; fragment and tracking
 * parameters removed; remaining parameters sorted; a trailing slash removed
 * (except the root); trailing sentence punctuation removed. Path case is kept.
 */
export function canonicalSourceUrl(raw: string): CanonicalUrl {
  const trimmed = raw.trim().replace(/[.,;:!?*_~)\]>]+$/, '');
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (trimmed.length > 2048) return { ok: false, reason: 'longer than 2048 characters' };
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'not a URL' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, reason: `unsupported scheme ${u.protocol}` };
  if (u.username || u.password) return { ok: false, reason: 'contains credentials' };
  const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (!host) return { ok: false, reason: 'no host' };
  const port = u.port && u.port !== '80' && u.port !== '443' ? `:${u.port}` : '';
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !TRACKING_PARAMS.includes(k.toLowerCase()) && !TRACKING_PREFIXES.some((p) => k.toLowerCase().startsWith(p)))
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : a < b ? -1 : 1));
  const query = params.length ? `?${new URLSearchParams(params).toString()}` : '';
  let path = u.pathname.replace(/\/{2,}/g, '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return { ok: true, url: `https://${host}${port}${path}${query}` };
}

function fnv1a(s: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/** 64-bit content key from two independent FNV-1a hashes. Identity, not security. */
function stableHash(s: string): string {
  return `${fnv1a(s, 0x811c9dc5)}${fnv1a(s, 0x01000193 ^ s.length)}`;
}

/** Whitespace-collapsed text: formatting differences do not change identity. */
export const normalizeQuote = (q: string | undefined) => (q ?? '').replace(/\s+/g, ' ').trim();

/** `src1-<16 hex>` for a canonical URL. */
export const sourceIdFor = (canonicalUrl: string) => `src1-${stableHash(canonicalUrl)}`;

/** `ev1-<16 hex>` for a canonical URL and quote; matches receipt.v1 `evidenceIds`. */
export const evidenceIdFor = (canonicalUrl: string, quote?: string) => `ev1-${stableHash(`${canonicalUrl}\n${normalizeQuote(quote)}`)}`;

/* ------------------------------------------------------------------ */
/* Evidence and deduplication                                          */
/* ------------------------------------------------------------------ */

export interface EvidenceInput {
  sourceUrl: string;
  /** The passage relied on, as found in the source (optional: a bare citation). */
  quote?: string;
  /** Publication date of the source content, epoch ms, when known. */
  publishedAt?: number;
  /** When the source was read, epoch ms. */
  retrievedAt?: number;
  /** Who cited it (agent or session name). */
  citedBy?: string;
  /** Returned by the platform as a citation rather than only mentioned in text. */
  fromPlatform?: boolean;
}

export interface Evidence {
  id: string;
  sourceId: string;
  canonicalUrl: string;
  /** Every spelling of the URL that was merged into this evidence, first first. */
  urls: string[];
  quote?: string;
  publishedAt?: number;
  retrievedAt?: number;
  citedBy: string[];
  fromPlatform: boolean;
}

export interface DuplicateRecord {
  /** The evidence the duplicate was merged into. */
  evidenceId: string;
  url: string;
  kind: 'exact' | 'canonical_url';
}

export interface DedupeResult {
  evidence: Evidence[];
  duplicates: DuplicateRecord[];
  rejected: { url: string; reason: string }[];
}

/**
 * Builds evidence with canonical ids and merges duplicates. Same URL string
 * and quote: `exact`. Different URL spelling with the same canonical URL and
 * quote: `canonical_url`. Same source with a different quote stays separate
 * evidence (same source id). Order of first appearance is kept.
 */
export function dedupeEvidence(inputs: readonly EvidenceInput[]): DedupeResult {
  const byId = new Map<string, Evidence>();
  const duplicates: DuplicateRecord[] = [];
  const rejected: DedupeResult['rejected'] = [];
  for (const input of inputs) {
    const c = canonicalSourceUrl(input.sourceUrl);
    if (!c.ok) {
      rejected.push({ url: input.sourceUrl.slice(0, 200), reason: c.reason });
      continue;
    }
    const quote = normalizeQuote(input.quote);
    const id = evidenceIdFor(c.url, quote);
    const raw = input.sourceUrl.trim();
    const prev = byId.get(id);
    if (prev) {
      duplicates.push({ evidenceId: id, url: raw, kind: prev.urls.includes(raw) ? 'exact' : 'canonical_url' });
      if (!prev.urls.includes(raw)) prev.urls.push(raw);
      if (input.citedBy && !prev.citedBy.includes(input.citedBy)) prev.citedBy.push(input.citedBy);
      prev.fromPlatform ||= !!input.fromPlatform;
      // Keep the most informative dates: the earliest publication, the latest read.
      if (input.publishedAt !== undefined) prev.publishedAt = Math.min(prev.publishedAt ?? Infinity, input.publishedAt);
      if (input.retrievedAt !== undefined) prev.retrievedAt = Math.max(prev.retrievedAt ?? -Infinity, input.retrievedAt);
      continue;
    }
    byId.set(id, {
      id,
      sourceId: sourceIdFor(c.url),
      canonicalUrl: c.url,
      urls: [raw],
      ...(quote && { quote }),
      ...(input.publishedAt !== undefined && { publishedAt: input.publishedAt }),
      ...(input.retrievedAt !== undefined && { retrievedAt: input.retrievedAt }),
      citedBy: input.citedBy ? [input.citedBy] : [],
      fromPlatform: !!input.fromPlatform,
    });
  }
  return { evidence: [...byId.values()], duplicates, rejected };
}

/** Evidence inputs from the M6 report's collected sources (src/research/report.ts), read at `retrievedAt`. */
export function evidenceFromReportSources(sources: readonly ReportSource[], retrievedAt?: number): EvidenceInput[] {
  return sources.flatMap((s) => (s.citedBy.length ? s.citedBy : [undefined]).map((who) => ({ sourceUrl: s.url, fromPlatform: s.fromPlatform, ...(who && { citedBy: who }), ...(retrievedAt !== undefined && { retrievedAt }) })));
}

/* ------------------------------------------------------------------ */
/* Claim support                                                       */
/* ------------------------------------------------------------------ */

export const CLAIM_STATUSES = ['supported', 'unsupported', 'conflicting', 'stale_source', 'unresolved'] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export interface ClaimInput {
  id: string;
  text: string;
  /** Evidence ids (from dedupeEvidence / evidenceIdFor) and what each says about the claim. */
  evidence: { evidenceId: string; stance: 'supports' | 'contradicts' }[];
}

export interface QualityPolicy {
  now: number;
  /** A source whose content date (published, else retrieved) is older than this is stale. */
  maxSourceAgeDays: number;
  /** Distinct canonical sources needed for `supported` (independence). Default 1. */
  minIndependentSources?: number;
}

export interface ClaimAssessment {
  claimId: string;
  status: ClaimStatus;
  /** Distinct source ids by role. */
  supportingSources: string[];
  contradictingSources: string[];
  staleSources: string[];
  undatedSources: string[];
  /** Referenced evidence ids that were not found. */
  missingEvidence: string[];
  reasons: string[];
}

const DAY_MS = 86_400_000;

/**
 * Deterministic support status. Rules in order:
 *  1. no evidence references → unsupported;
 *  2. fresh support and fresh contradiction → conflicting;
 *  3. at least `minIndependentSources` distinct fresh supporting sources → supported;
 *  4. only contradiction (fresh) → unsupported;
 *  5. support exists but all of it is stale → stale_source;
 *  6. anything else (too few independent sources, dangling references) → unresolved.
 * Undated sources count as fresh but are listed, so a reviewer can check them.
 */
export function assessClaim(claim: ClaimInput, evidence: ReadonlyMap<string, Evidence>, policy: QualityPolicy): ClaimAssessment {
  const min = Math.max(1, policy.minIndependentSources ?? 1);
  const maxAge = policy.maxSourceAgeDays * DAY_MS;
  const supportFresh = new Set<string>();
  const supportStale = new Set<string>();
  const contraFresh = new Set<string>();
  const stale = new Set<string>();
  const undated = new Set<string>();
  const missing: string[] = [];
  for (const ref of claim.evidence) {
    const e = evidence.get(ref.evidenceId);
    if (!e) {
      if (!missing.includes(ref.evidenceId)) missing.push(ref.evidenceId);
      continue;
    }
    const date = e.publishedAt ?? e.retrievedAt;
    const isStale = date !== undefined && policy.now - date > maxAge;
    if (date === undefined) undated.add(e.sourceId);
    if (isStale) stale.add(e.sourceId);
    if (ref.stance === 'supports') (isStale ? supportStale : supportFresh).add(e.sourceId);
    else if (!isStale) contraFresh.add(e.sourceId);
  }
  // A source both fresh-supporting and stale (two quotes) counts as fresh support.
  for (const s of supportFresh) supportStale.delete(s);
  const reasons: string[] = [];
  if (missing.length) reasons.push(`${missing.length} referenced evidence item(s) not found.`);
  if (undated.size) reasons.push(`${undated.size} source(s) have no date; freshness not established.`);
  let status: ClaimStatus;
  if (!claim.evidence.length) {
    status = 'unsupported';
    reasons.push('No evidence is cited for this claim.');
  } else if (supportFresh.size && contraFresh.size) {
    status = 'conflicting';
    reasons.push(`${supportFresh.size} source(s) support and ${contraFresh.size} contradict it.`);
  } else if (supportFresh.size >= min) {
    status = 'supported';
    reasons.push(`${supportFresh.size} independent current source(s) support it.`);
  } else if (contraFresh.size) {
    status = 'unsupported';
    reasons.push(`Only contradicting evidence (${contraFresh.size} source(s)).`);
  } else if (supportStale.size && !supportFresh.size) {
    status = 'stale_source';
    reasons.push(`Supported only by source(s) older than ${policy.maxSourceAgeDays} days.`);
  } else {
    status = 'unresolved';
    reasons.push(supportFresh.size ? `${supportFresh.size} of ${min} required independent source(s).` : 'No usable evidence could be resolved.');
  }
  return {
    claimId: claim.id,
    status,
    supportingSources: [...supportFresh, ...supportStale],
    contradictingSources: [...contraFresh],
    staleSources: [...stale],
    undatedSources: [...undated],
    missingEvidence: missing,
    reasons,
  };
}

/* ------------------------------------------------------------------ */
/* Delivery vs accuracy                                                */
/* ------------------------------------------------------------------ */

/**
 * verified: the extension found the document through the Drive API;
 * attested: a person said it exists (proves nothing about the agent);
 * pending: not found yet or ambiguous; failed: rejected or error.
 */
export type DeliveryStatus = 'verified' | 'attested' | 'pending' | 'failed';

export function deliveryFromReceipt(r: Pick<ReceiptV1, 'verification'>): DeliveryStatus {
  const v = r.verification;
  if (v.status === 'verified') return v.method === 'drive_api' ? 'verified' : 'attested';
  if (v.status === 'missing' || v.status === 'ambiguous') return 'pending';
  return 'failed';
}

export type AccuracyStatus = 'not_assessed' | 'all_supported' | 'has_issues' | 'has_unresolved';

export interface QualitySummary {
  /** From the receipt only. Never implies accuracy. */
  delivery: DeliveryStatus;
  accuracy: AccuracyStatus;
  counts: Record<ClaimStatus, number>;
  claims: ClaimAssessment[];
  evidence: Evidence[];
  duplicates: DuplicateRecord[];
  rejectedSources: DedupeResult['rejected'];
  /** Ids of claims explicitly marked unresolved. */
  unresolved: string[];
  limitations: string[];
}

/**
 * Assesses a deliverable's claims. Accuracy is computed from the claims
 * alone: `delivery` is passed through and does not change it.
 */
export function assessQuality(input: { delivery: DeliveryStatus; evidence: readonly EvidenceInput[]; claims: readonly ClaimInput[]; policy: QualityPolicy }): QualitySummary {
  const d = dedupeEvidence(input.evidence);
  const byId = new Map(d.evidence.map((e) => [e.id, e]));
  const claims = input.claims.map((c) => assessClaim(c, byId, input.policy));
  const counts = Object.fromEntries(CLAIM_STATUSES.map((s) => [s, 0])) as Record<ClaimStatus, number>;
  for (const c of claims) counts[c.status] += 1;
  let accuracy: AccuracyStatus;
  if (!claims.length) accuracy = 'not_assessed';
  else if (counts.unsupported || counts.conflicting || counts.stale_source) accuracy = 'has_issues';
  else if (counts.unresolved) accuracy = 'has_unresolved';
  else accuracy = 'all_supported';
  const limitations = ['Claim status reflects the evidence recorded, not an independent re-reading of every source.'];
  if (!claims.length) limitations.push('No claims were extracted, so accuracy was not assessed.');
  if (input.delivery !== 'verified') limitations.push(`Delivery is ${input.delivery}; the assessed text may not be the published document.`);
  return { delivery: input.delivery, accuracy, counts, claims, evidence: d.evidence, duplicates: d.duplicates, rejectedSources: d.rejected, unresolved: claims.filter((c) => c.status === 'unresolved').map((c) => c.claimId), limitations };
}

const LABEL: Record<ClaimStatus, string> = {
  supported: 'Supported',
  unsupported: 'UNSUPPORTED',
  conflicting: 'CONFLICTING',
  stale_source: 'STALE SOURCE',
  unresolved: 'UNRESOLVED',
};

/** Markdown section for a report: delivery and accuracy on separate lines; every non-supported claim marked. */
export function renderQualitySummary(q: QualitySummary, claimText: (id: string) => string): string {
  const out = ['## Quality and provenance', '', `- Delivery: ${q.delivery}`, `- Accuracy: ${q.accuracy.replace('_', ' ')} (${CLAIM_STATUSES.map((s) => `${s.replace('_', ' ')} ${q.counts[s]}`).join(', ')})`, `- Evidence: ${q.evidence.length} item(s) from ${new Set(q.evidence.map((e) => e.sourceId)).size} source(s); ${q.duplicates.length} duplicate(s) merged; ${q.rejectedSources.length} unusable URL(s)`, ''];
  for (const c of q.claims) out.push(`- [${LABEL[c.status]}] ${claimText(c.claimId).replace(/\s+/g, ' ').trim()} — ${c.reasons.join(' ')}`);
  if (q.claims.length) out.push('');
  for (const l of q.limitations) out.push(`_${l}_`);
  return `${out.join('\n')}\n`;
}
