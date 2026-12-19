import { describe, expect, it } from 'vitest';
import { buildReport } from '../../src/research/report';
import { checkSourceUrl, deriveEvidence, isPrivateHost, sourceEvidenceId, sourceState, SOURCE_MAX_AGE_MS } from '../../src/research/sources';
import type { ResearchProjectDetail, ResearchResponse, SourceEvidence } from '../../src/research/types';

const DAY = 86_400_000;

describe('source URL policy', () => {
  it('accepts public http(s) links and canonicalises them', () => {
    expect(checkSourceUrl('https://Example.org:443/a/b?utm_source=x&id=7&fbclid=y#frag')).toEqual({ ok: true, url: 'https://example.org/a/b?id=7' });
    expect(checkSourceUrl('http://news.example.com/story?utm_medium=mail')).toEqual({ ok: true, url: 'http://news.example.com/story' });
    expect(checkSourceUrl('  https://example.org  ')).toEqual({ ok: true, url: 'https://example.org/' });
  });

  it('rejects other schemes, credentials and over-long or invalid links', () => {
    expect(checkSourceUrl('javascript:alert(1)')).toEqual({ ok: false, reason: 'scheme' });
    expect(checkSourceUrl('file:///etc/passwd')).toEqual({ ok: false, reason: 'scheme' });
    expect(checkSourceUrl('data:text/html,<b>x</b>')).toEqual({ ok: false, reason: 'scheme' });
    expect(checkSourceUrl('ftp://example.org/x')).toEqual({ ok: false, reason: 'scheme' });
    expect(checkSourceUrl('https://user:pw@example.org/')).toEqual({ ok: false, reason: 'credentials' });
    expect(checkSourceUrl('https://token@example.org/')).toEqual({ ok: false, reason: 'credentials' });
    expect(checkSourceUrl(`https://example.org/${'a'.repeat(2100)}`)).toEqual({ ok: false, reason: 'too_long' });
    expect(checkSourceUrl('not a url')).toEqual({ ok: false, reason: 'invalid' });
    expect(checkSourceUrl('')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects private, loopback, link-local and local-only hosts unless configured', () => {
    for (const u of [
      'http://localhost:8080/x',
      'http://app.localhost/',
      'http://127.0.0.1/',
      'http://2130706433/', // 127.0.0.1 in decimal
      'http://0x7f.1/', // 127.0.0.1 in hex shorthand
      'http://10.1.2.3/',
      'http://172.20.0.1/',
      'http://192.168.1.1/admin',
      'http://169.254.169.254/latest/meta-data',
      'http://100.64.0.1/',
      'http://0.0.0.0/',
      'http://[::1]/',
      'http://[fd00::1]/',
      'http://[fe80::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://printer.local/',
      'http://wiki.corp/',
      'http://intranet/',
      'http://router.home.arpa/',
    ]) {
      expect(checkSourceUrl(u), u).toEqual({ ok: false, reason: 'private_host' });
    }
    expect(checkSourceUrl('http://192.168.1.1/admin', { allowPrivateHosts: true })).toEqual({ ok: true, url: 'http://192.168.1.1/admin' });
    expect(isPrivateHost('8.8.8.8')).toBe(false);
    expect(isPrivateHost('172.32.0.1')).toBe(false);
    expect(isPrivateHost('[2001:db8::1]')).toBe(false);
    expect(isPrivateHost('example.org')).toBe(false);
  });
});

describe('source evidence', () => {
  const answer = (over: Partial<ResearchResponse> = {}): ResearchResponse => ({
    id: 'resp1',
    projectId: 'p1',
    assignmentId: 'a1',
    sessionId: 's1',
    text: 'See https://example.org/report#part2. Also https://example.org/report?utm_campaign=z and http://10.0.0.5/secret and https://u:p@example.net/.',
    finishReason: 'stop',
    citations: ['https://example.org/report', 'javascript:alert(1)'],
    receivedAt: 5_000,
    ...over,
  });

  it('records evidence ID, canonical URL, retrieval time, fingerprint and an unverified state', async () => {
    const { sources, rejected } = await deriveEvidence('p1', answer());
    expect(sources).toEqual([
      {
        evidenceId: sourceEvidenceId('p1', 'https://example.org/report'),
        canonicalUrl: 'https://example.org/report',
        retrievedAt: 5_000,
        fromPlatform: true,
        fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
        verification: { state: 'unverified' },
      },
    ]);
    expect(rejected).toEqual({ scheme: 1, private_host: 1, credentials: 1 });
    // Rejected links are not stored anywhere in the evidence.
    expect(JSON.stringify(sources)).not.toMatch(/10\.0\.0\.5|u:p@|javascript/);
  });

  it('keeps evidence IDs stable per project and URL, and fingerprints bound to the answer text', async () => {
    const a = (await deriveEvidence('p1', answer())).sources[0]!;
    const again = (await deriveEvidence('p1', answer())).sources[0]!;
    const otherText = (await deriveEvidence('p1', answer({ text: 'Different https://example.org/report' }))).sources[0]!;
    const otherProject = (await deriveEvidence('p2', answer())).sources[0]!;
    expect(again).toEqual(a);
    expect(otherText.evidenceId).toBe(a.evidenceId);
    expect(otherText.fingerprint).not.toBe(a.fingerprint);
    expect(otherProject.evidenceId).not.toBe(a.evidenceId);
  });

  it('marks a verification stale when it ages out, newer evidence arrives, or the fingerprint changed', () => {
    const verified = (at: number, fp = 'f1'): Pick<SourceEvidence, 'retrievedAt' | 'verification'> => ({ retrievedAt: 1_000, verification: { state: 'verified', at, fingerprint: fp } });
    const now = 10 * DAY;
    expect(sourceState([{ retrievedAt: 1_000, verification: { state: 'unverified' } }], { now })).toEqual({ state: 'unverified' });
    expect(sourceState([verified(now - DAY)], { now, fingerprint: 'f1' }).state).toBe('verified');
    // Older than the maximum age.
    const aged = sourceState([verified(now - SOURCE_MAX_AGE_MS - 1)], { now: now + SOURCE_MAX_AGE_MS });
    expect(aged.state).toBe('stale');
    expect(aged.staleReason).toMatch(/more than 30 day/);
    expect(sourceState([verified(now - 2 * DAY)], { now, maxAgeMs: DAY }).state).toBe('stale');
    // A newer answer cites the source after it was checked.
    const cited = sourceState([verified(2_000), { retrievedAt: 3_000, verification: { state: 'unverified' } }], { now: 4_000 });
    expect(cited).toMatchObject({ state: 'stale', staleReason: 'Cited again after it was checked.' });
    // Evidence differs from what the verdict was made against.
    expect(sourceState([verified(2_000, 'old')], { now: 3_000, fingerprint: 'new' })).toMatchObject({ state: 'stale', staleReason: 'The evidence changed after it was checked.' });
    // The latest verdict wins; disputes are kept as disputes.
    expect(sourceState([{ retrievedAt: 1_000, verification: { state: 'disputed', at: 2_500 } }, verified(2_000)], { now: 3_000 }).state).toBe('disputed');
  });

  it('shows evidence IDs and states in the report and leaves out private links', async () => {
    const r = answer({ text: 'Data at https://example.org/report and http://192.168.0.10/dashboard' });
    const { sources } = await deriveEvidence('p1', r);
    sources[0]!.verification = { state: 'verified', at: 1_000 };
    r.sources = sources;
    const detail: ResearchProjectDetail = {
      project: { id: 'p1', title: 'T', question: 'Q', coordinatorId: 'c', researcherIds: ['s1'], sessionNames: { s1: 'Gemini' }, maxRounds: 1, autoDispatch: false, budget: {}, status: 'completed', createdAt: 0, updatedAt: 0 },
      runs: [{ id: 'run1', projectId: 'p1', round: 1, status: 'completed', corrections: 0, final: false, startedAt: 0 }],
      assignments: [{ id: 'a1', projectId: 'p1', runId: 'run1', sessionId: 's1', prompt: 'p', idempotencyKey: 'k', state: 'completed', attempts: 1, responseId: 'resp1', updatedAt: 0 }],
      responses: [r],
      artifacts: [],
    };
    // retrievedAt (5 000) is after the check (1 000): the report says the source needs checking again.
    const md = buildReport(detail, { now: 10_000 });
    const section = md.slice(md.indexOf('## Sources'), md.indexOf('## Research log'));
    expect(section).toContain(`1. <https://example.org/report> — returned by Gemini · ${sources[0]!.evidenceId} · stale`);
    expect(section).not.toContain('192.168.0.10');
    sources[0]!.verification = { state: 'verified', at: 6_000 };
    expect(buildReport(detail, { now: 10_000 })).toContain(`· ${sources[0]!.evidenceId} · verified`);
  });
});
