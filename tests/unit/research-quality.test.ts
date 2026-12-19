import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseProtocolDocument, type ReceiptV1 } from '../../src/research/protocol/schemas';
import {
  assessClaim,
  assessQuality,
  canonicalSourceUrl,
  dedupeEvidence,
  deliveryFromReceipt,
  evidenceFromReportSources,
  evidenceIdFor,
  renderQualitySummary,
  sourceIdFor,
  type ClaimInput,
  type DeliveryStatus,
  type EvidenceInput,
  type QualityPolicy,
} from '../../src/research/quality';
import { collectSources } from '../../src/research/report';
import type { ResearchProjectDetail } from '../../src/research/types';

const DIR = resolve(import.meta.dirname, '../fixtures/research-quality');

interface Scenario {
  description: string;
  policy: QualityPolicy;
  delivery: DeliveryStatus;
  evidence: EvidenceInput[];
  claims: { id: string; text: string; evidenceRefs: ({ ref: number; stance: 'supports' | 'contradicts' } | { missing: string; stance: 'supports' | 'contradicts' })[] }[];
  expect: { evidenceCount: number; duplicates: string[]; canonicalUrl?: string; claims: Record<string, string>; accuracy: string; unresolved?: string[] };
}

const scenarios = readdirSync(DIR)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => [f, JSON.parse(readFileSync(join(DIR, f), 'utf8')) as Scenario] as const);

function claimsOf(s: Scenario): ClaimInput[] {
  const idOf = (i: number) => {
    const e = s.evidence[i]!;
    const c = canonicalSourceUrl(e.sourceUrl);
    if (!c.ok) throw new Error(c.reason);
    return evidenceIdFor(c.url, e.quote);
  };
  return s.claims.map((c) => ({ id: c.id, text: c.text, evidence: c.evidenceRefs.map((r) => ({ evidenceId: 'ref' in r ? idOf(r.ref) : r.missing, stance: r.stance })) }));
}

describe('research quality fixtures (#62)', () => {
  it('covers duplicate, unsupported, stale, conflicting and unresolved scenarios', () => {
    const statuses = new Set(scenarios.flatMap(([, s]) => Object.values(s.expect.claims)));
    expect([...statuses].sort()).toEqual(['conflicting', 'stale_source', 'supported', 'unresolved', 'unsupported']);
    expect(scenarios.some(([, s]) => s.expect.duplicates.length > 0)).toBe(true);
  });

  it.each(scenarios)('%s', (_f, s) => {
    const q = assessQuality({ delivery: s.delivery, evidence: s.evidence, claims: claimsOf(s), policy: s.policy });
    expect(q.evidence).toHaveLength(s.expect.evidenceCount);
    expect(q.duplicates.map((d) => d.kind)).toEqual(s.expect.duplicates);
    if (s.expect.canonicalUrl) expect(q.evidence[0]!.canonicalUrl).toBe(s.expect.canonicalUrl);
    expect(Object.fromEntries(q.claims.map((c) => [c.claimId, c.status]))).toEqual(s.expect.claims);
    expect(q.accuracy).toBe(s.expect.accuracy);
    expect(q.unresolved).toEqual(s.expect.unresolved ?? []);
    // Delivery is reported as given and never upgrades accuracy.
    expect(q.delivery).toBe(s.delivery);
  });
});

describe('canonical URLs and ids', () => {
  it.each([
    ['https://www.Example.com:443/a/b/?utm_medium=x&z=1&a=2#frag', 'https://example.com/a/b?a=2&z=1'],
    ['http://example.com//a//b/', 'https://example.com/a/b'],
    ['https://example.com/', 'https://example.com/'],
    ['https://example.com:8443/A?fbclid=1', 'https://example.com:8443/A'],
    ['https://example.com/report.', 'https://example.com/report'],
  ])('%s → %s', (raw, url) => {
    expect(canonicalSourceUrl(raw)).toEqual({ ok: true, url });
  });

  it.each([
    ['', 'empty'],
    ['ftp://example.com/x', 'unsupported scheme ftp:'],
    ['https://user:pw@example.com/', 'contains credentials'],
    ['javascript:alert(1)', 'unsupported scheme javascript:'],
    ['not a url', 'not a URL'],
  ])('rejects %s', (raw, reason) => {
    expect(canonicalSourceUrl(raw)).toEqual({ ok: false, reason });
  });

  it('derives stable ids that ignore whitespace but not wording, and fit receipt.v1', () => {
    const a = evidenceIdFor('https://example.com/a', 'Output  rose\n12%.');
    expect(a).toBe(evidenceIdFor('https://example.com/a', 'Output rose 12%.'));
    expect(a).not.toBe(evidenceIdFor('https://example.com/a', 'Output rose 13%.'));
    expect(a).toMatch(/^ev1-[0-9a-f]{16}$/);
    expect(sourceIdFor('https://example.com/a')).toMatch(/^src1-[0-9a-f]{16}$/);
    const receipt = JSON.parse(readFileSync(resolve(import.meta.dirname, '../fixtures/research-protocol/positive/receipt-verified.json'), 'utf8')) as ReceiptV1;
    expect(parseProtocolDocument({ ...receipt, evidenceIds: [a] }).ok).toBe(true);
  });

  it('keeps different quotes from one source as separate evidence with the same source id', () => {
    const d = dedupeEvidence([
      { sourceUrl: 'https://example.com/a', quote: 'one' },
      { sourceUrl: 'https://www.example.com/a/', quote: 'two' },
      { sourceUrl: 'mailto:x@example.com' },
    ]);
    expect(d.evidence).toHaveLength(2);
    expect(d.evidence[0]!.sourceId).toBe(d.evidence[1]!.sourceId);
    expect(d.duplicates).toEqual([]);
    expect(d.rejected).toEqual([{ url: 'mailto:x@example.com', reason: 'unsupported scheme mailto:' }]);
  });
});

describe('claim rules', () => {
  const now = 1_800_000_000_000;
  const policy = { now, maxSourceAgeDays: 30 };
  const d = dedupeEvidence([
    { sourceUrl: 'https://a.example.com/1', quote: 'x', publishedAt: now - 1_000 },
    { sourceUrl: 'https://a.example.com/1', quote: 'y', publishedAt: now - 1_000 },
    { sourceUrl: 'https://b.example.com/1', quote: 'z' },
    { sourceUrl: 'https://c.example.com/1', quote: 'old', publishedAt: now - 90 * 86_400_000 },
  ]);
  const map = new Map(d.evidence.map((e) => [e.id, e]));
  const [ax, ay, bz, cold] = d.evidence.map((e) => e.id) as [string, string, string, string];
  const claim = (evidence: ClaimInput['evidence']): ClaimInput => ({ id: 'c', text: 't', evidence });

  it('counts two quotes from one source as one independent source', () => {
    const r = assessClaim(claim([{ evidenceId: ax, stance: 'supports' }, { evidenceId: ay, stance: 'supports' }]), map, { ...policy, minIndependentSources: 2 });
    expect(r.status).toBe('unresolved');
    expect(r.supportingSources).toHaveLength(1);
  });

  it('lists undated sources and still counts them', () => {
    const r = assessClaim(claim([{ evidenceId: ax, stance: 'supports' }, { evidenceId: bz, stance: 'supports' }]), map, { ...policy, minIndependentSources: 2 });
    expect(r.status).toBe('supported');
    expect(r.undatedSources).toHaveLength(1);
    expect(r.reasons.join(' ')).toContain('no date');
  });

  it('ignores stale contradiction but not fresh contradiction', () => {
    expect(assessClaim(claim([{ evidenceId: ax, stance: 'supports' }, { evidenceId: cold, stance: 'contradicts' }]), map, policy).status).toBe('supported');
    expect(assessClaim(claim([{ evidenceId: cold, stance: 'supports' }, { evidenceId: bz, stance: 'contradicts' }]), map, policy).status).toBe('unsupported');
  });

  it('marks a claim whose references all dangle as unresolved', () => {
    const r = assessClaim(claim([{ evidenceId: 'ev1-0000000000000000', stance: 'supports' }]), map, policy);
    expect(r).toMatchObject({ status: 'unresolved', missingEvidence: ['ev1-0000000000000000'] });
  });
});

describe('delivery is separate from accuracy', () => {
  const v = (verification: ReceiptV1['verification']) => deliveryFromReceipt({ verification });
  it('maps receipt verification to delivery only', () => {
    expect(v({ status: 'verified', checkedAt: 1, method: 'drive_api', content: 'checked', fileId: '1SyntheticDocAbCdEf00', modifiedTime: '2027-01-01T00:00:00Z' })).toBe('verified');
    expect(v({ status: 'verified', checkedAt: 1, method: 'user_attested', content: 'not_checked', fileId: '1SyntheticDocAbCdEf00', modifiedTime: '2027-01-01T00:00:00Z' })).toBe('attested');
    expect(v({ status: 'missing', checkedAt: 1 })).toBe('pending');
    expect(v({ status: 'ambiguous', checkedAt: 1 })).toBe('pending');
    expect(v({ status: 'rejected', checkedAt: 1 })).toBe('failed');
  });

  it('reports no claims as not assessed, and renders every non-supported claim marked', () => {
    const empty = assessQuality({ delivery: 'verified', evidence: [], claims: [], policy: { now: 0, maxSourceAgeDays: 1 } });
    expect(empty.accuracy).toBe('not_assessed');
    const s = scenarios.find(([f]) => f === 'unresolved-claim.json')![1];
    const q = assessQuality({ delivery: 'pending', evidence: s.evidence, claims: claimsOf(s), policy: s.policy });
    const md = renderQualitySummary(q, () => 'Widget prices rose 5%.');
    expect(md).toContain('- Delivery: pending');
    expect(md).toContain('- Accuracy: has unresolved');
    expect(md).toContain('[UNRESOLVED] Widget prices rose 5%.');
    expect(md).toContain('Delivery is pending; the assessed text may not be the published document.');
  });
});

describe('integration with the M6 report sources', () => {
  it('turns collectSources output into deduplicated evidence', () => {
    const detail = {
      project: { sessionNames: { s1: 'Alpha', s2: 'Beta' } },
      assignments: [
        { id: 'a1', kind: 'research', state: 'completed', responseId: 'r1' },
        { id: 'a2', kind: 'research', state: 'completed', responseId: 'r2' },
      ],
      responses: [
        { id: 'r1', sessionId: 's1', text: 'See https://www.example.com/x/?utm_source=a.', citations: ['https://example.com/x'] },
        { id: 'r2', sessionId: 's2', text: 'Also http://example.com/x#top and https://other.example.org/y' },
      ],
    } as unknown as Pick<ResearchProjectDetail, 'project' | 'assignments' | 'responses'>;
    const sources = collectSources(detail);
    expect(sources.length).toBeGreaterThan(2); // report.ts keeps URL spellings apart
    const d = dedupeEvidence(evidenceFromReportSources(sources, 1));
    expect(d.evidence.map((e) => e.canonicalUrl)).toEqual(['https://example.com/x', 'https://other.example.org/y']);
    expect(d.evidence[0]!.citedBy.sort()).toEqual(['Alpha', 'Beta']);
    expect(d.evidence[0]!.fromPlatform).toBe(true);
  });
});
