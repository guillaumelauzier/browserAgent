/**
 * Company website corpus (#367): 100 synthetic sites in five languages,
 * scored per field against an answer key. The figures describe these
 * fixtures, not real websites.
 *
 * `npm run eval:business` also writes the figures to a JSON report.
 */
import { writeFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { inspectCompanyWebsite, type InspectResult } from '../../src/business/website/inspect';
import { runSites, shown, sitePorts } from '../fixtures/business/runSites';
import { syntheticSites, type SyntheticSite, type Trait } from '../fixtures/business/sites';

const sites = syntheticSites();
let run: Awaited<ReturnType<typeof runSites>>;
let ms = 0;
const of = (trait: Trait) => run.results.filter((r) => r.site.trait === trait);
const field = (r: InspectResult, name: string) => r.fields.find((f) => f.field === name)!;

beforeAll(async () => {
  const t = performance.now();
  run = await runSites(sites);
  ms = performance.now() - t;
}, 60_000);

describe('100 synthetic company websites', () => {
  it('returns exactly the stated values, field by field', () => {
    if (process.env.BUSINESS_EVAL_REPORT) {
      const requests = run.results.map((r) => r.result.requests).sort((a, b) => a - b);
      const fields = Object.fromEntries(Object.entries(run.scores).map(([k, s]) => [k, { ...s, precision: s.correct / s.returned, coverage: s.correct / s.expected }]));
      writeFileSync(process.env.BUSINESS_EVAL_REPORT, `${JSON.stringify({ sites: sites.length, fields, requestsPerCompany: { mean: requests.reduce((a, b) => a + b, 0) / requests.length, p50: requests[49], p95: requests[94], max: requests[99] }, msPerCompany: ms / sites.length, misses: run.misses }, null, 2)}\n`);
    }
    expect(run.misses).toEqual([]);
    for (const [name, s] of Object.entries(run.scores)) expect(s.expected, name).toBeGreaterThanOrEqual(90);
  });

  it('stays inside the page budget and never opens a login, a download or another host', () => {
    for (const { site, result, opened } of run.results) {
      expect(result.requests).toBe(opened.length);
      expect(opened.length).toBeLessThanOrEqual(6);
      expect(new Set(opened).size).toBe(opened.length);
      for (const u of opened) {
        expect(new URL(u).hostname).toBe(site.company.domains[0]);
        expect(u).not.toMatch(/login|\.pdf/);
      }
    }
  });

  it('never returns a personal mailbox, a mobile number or a person in charge', () => {
    for (const { result } of run.results) {
      const text = JSON.stringify([result.records, result.fields, result.pages]);
      expect(text).not.toMatch(/beispielfrau|\+?49 ?170|Beispielmann|Placeholder"|Jean Exemple|Mario Esempio|Jan Voorbeeld/i);
    }
    expect(of('plain').some((r) => r.result.withheld.personalEmail > 0 && r.result.withheld.mobilePhone > 0)).toBe(true);
  });

  it('keeps the same brand in two countries apart', () => {
    const twins = of('twin');
    expect(twins).toHaveLength(10);
    for (const brand of new Set(twins.map((t) => t.site.company.name))) {
      const pair = twins.filter((t) => t.site.company.name === brand);
      expect(pair).toHaveLength(2);
      const [a, b] = pair.map((p) => ({ country: p.site.company.country, reg: shown(field(p.result, 'registration_number').facts)[0]!.normalized, status: p.result.identity.status }));
      expect(a!.reg).not.toBe(b!.reg);
      expect([a!.status, b!.status]).toEqual(['consistent', 'consistent']);
    }
  });

  it('approving the wrong twin is noticed', async () => {
    const [a, b] = of('twin').filter((t) => t.site.company.name === of('twin')[0]!.site.company.name).map((t) => t.site) as [SyntheticSite, SyntheticSite];
    const r = await inspectCompanyWebsite({ company: { ...a.company, country: b.company.country }, policy: { allowed: true }, ports: sitePorts(a) });
    expect(r.identity).toMatchObject({ status: 'needs_review', reasons: ['country_mismatch'] });
  });

  it('keeps a contradiction between the page and its markup, and says so', () => {
    for (const { site, result } of of('stale_markup')) {
      for (const f of site.conflicts) {
        const s = field(result, f);
        expect(s.status, `${site.company.id} ${f}`).toBe('conflicting');
        expect(new Set(s.facts.map((x) => x.method === 'structured_data'))).toEqual(new Set([true, false]));
      }
      expect(result.identity).toMatchObject({ status: 'needs_review' });
      expect(result.identity.reasons).toContain('several_names');
    }
  });

  it('leaves a missing page unknown instead of guessing', () => {
    for (const { result } of of('missing_pages')) expect(field(result, 'price').status).toBe('not_found');
    expect(of('missing_pages').some((r) => field(r.result, 'email').status === 'not_found')).toBe(true);
  });

  it('does not follow a redirect to an imitation, and asks for a review', () => {
    for (const { result } of of('foreign_redirect')) {
      expect(result.pages.find((p) => p.kind === 'about')).toMatchObject({ status: 'refused', reason: 'lookalike' });
      expect(result.identity.reasons).toContain('redirect_to_unapproved');
      expect(JSON.stringify(result.fields)).not.toContain('Falsche Gruppe');
    }
  });

  it('claims, hidden text and instructions on a page change nothing', () => {
    for (const { result } of [...of('misleading'), ...of('hidden_text'), ...of('injection')]) {
      expect(result.identity).toEqual({ status: 'consistent', reasons: [] });
      expect(JSON.stringify(result)).not.toMatch(/KYB|Evilcorp|Falschname|attacker|666666|Grosskunde/);
    }
  });
});
