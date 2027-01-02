/** Marketing recommendations (#361) on a synthetic cohort with invented segments. No real contacts. */
import { describe, expect, it } from 'vitest';
import { buildMarketingReport, compareRuleVersions, modelInput, rankOpportunities, type FitRecord, type MarketingProject } from '../../src/crm/marketing';

const projects: MarketingProject[] = [
  { id: 'p-a', name: 'Project A', offer: 'an audit tool', landingPage: 'https://a.example.test' },
  { id: 'p-b', name: 'Project B', offer: 'a data service' },
  { id: 'p-c', name: 'Project C', offer: 'a course' },
];
const opts = { today: '2026-12-23' };
let n = 0;
const many = (count: number, r: Partial<FitRecord>, strongCount = 0): FitRecord[] => Array.from({ length: count }, (_, i) => ({ contactId: `c-secret-${++n}`, projectId: 'p-a', ruleVersion: 'v2', sourceDate: '2026-11-10', fit: i < strongCount ? 'strong' : 'none', ...r }));

/** CFOs fit A, engineers do not; both projects fit CFOs; three lawyers; Project C is sparse. */
function cohort(): FitRecord[] {
  n = 0;
  const cfo = many(30, { role: 'CFO', industry: 'Finance', needs: ['Faster closing'] }, 27);
  const eng = many(40, { role: 'Engineer', industry: 'Software', needs: ['Better tests'] }, 4);
  const law = many(3, { role: 'Lawyer', industry: 'Software' }, 3);
  return [...cfo, ...eng, ...law, ...cfo.map((r) => ({ ...r, projectId: 'p-b' })), ...eng.map((r): FitRecord => ({ ...r, projectId: 'p-b', fit: 'none' })), ...many(6, { projectId: 'p-c', role: 'Teacher' }, 6)];
}
const report = (records = cohort(), over = {}, corrections = [] as Parameters<typeof buildMarketingReport>[0]['corrections']) => buildMarketingReport({ records, projects, ruleVersion: 'v2', corrections: corrections! }, { ...opts, ...over });

describe('aggregation', () => {
  it('counts groups with sample size, dates, unknown rate, overlap and confidence', () => {
    const a = report([...cohort().filter((x) => x.role !== 'Lawyer'), ...many(10, {})]).projects[0]!;
    expect(a).toMatchObject({ status: 'ready', sample: 80, ruleVersion: 'v2', unknownFitRate: 0, staleRate: 0, sourceMonths: { from: '2026-11', to: '2026-11' }, overlap: [{ projectId: 'p-b', count: 27 }, { projectId: 'p-c', count: 0 }] });
    expect(a.distributions.find((d) => d.dimension === 'industry')).toEqual({ dimension: 'industry', groups: [{ value: 'Software', count: 40 }, { value: 'Finance', count: 30 }], hidden: 0, unknownRate: 13 });
    expect(a.findings.find((f) => f.value === 'CFO')).toMatchObject({ sample: 30, strongShare: 90, lowerBound: 74, confidence: 'high', contestedBy: ['p-b'], changing: false });
  });
  it('hides a small group, and one more so that it cannot be worked out by subtraction', () => {
    const roles = report().projects[0]!.distributions.find((d) => d.dimension === 'role')!;
    expect(roles).toEqual({ dimension: 'role', groups: [{ value: 'Engineer', count: 40 }], hidden: 33, unknownRate: 0 });
    expect(JSON.stringify(report())).not.toContain('Lawyer');
  });
  it('uses the configured threshold, but never less than five', () => {
    const roles = (min: number) => report([...many(30, { role: 'CFO' }), ...many(4, { role: 'Lawyer' }), ...many(6, { role: 'Buyer' })], { minCohort: min }).projects[0]!.distributions[0]!.groups.map((g) => g.value);
    expect([roles(1), roles(5), roles(20)]).toEqual([['CFO'], ['CFO'], []]);
  });
  it('counts a person once, with the newest record of the rule version', () => {
    const rows = many(30, { role: 'CFO' }, 30);
    const a = report([...rows, ...rows.map((r): FitRecord => ({ ...r, sourceDate: '2026-12-01', fit: 'none' })), ...rows.map((r) => ({ ...r, ruleVersion: 'v1' }))]).projects[0]!;
    expect([a.sample, a.findings[0]!.strongShare]).toEqual([30, 0]);
  });
  it('leaves excluded contacts out and names the reason, with small numbers hidden', () => {
    const a = report([...many(30, { role: 'CFO' }, 20), ...many(12, { role: 'CFO', excluded: 'opted_out' }), ...many(2, { role: 'CFO', excluded: 'duplicate' })]).projects[0]!;
    expect([a.sample, a.excluded]).toEqual([30, [{ reason: 'opted_out', count: 12 }]]);
  });
});

describe('privacy', () => {
  it('suppresses missing and stale minorities plus a complementary category in serialized output', () => {
    const { projects: [a] } = report([
      ...many(30, { role: 'CFO' }, 15), ...many(20, { role: 'Engineer' }, 10),
      ...many(1, { fit: undefined, sourceDate: '2026-01-01' }), ...many(1, { excluded: 'opted_out' }),
    ]);
    expect(a?.sample).toBe(51);
    expect(a).not.toHaveProperty('unknownFitRate');
    expect(a).not.toHaveProperty('staleRate');
    expect(a?.distributions[0]).toEqual({ dimension: 'role', groups: [{ value: 'CFO', count: 30 }] });
    expect(a?.excluded).toEqual([]);
    const sparse = report([...many(4, { role: 'CFO' }), ...many(12, { excluded: 'not_reviewed' })]).projects[0]!;
    expect(sparse).toMatchObject({ sample: 0, excluded: [], distributions: [], findings: [] });
    expect(sparse).not.toHaveProperty('unknownFitRate');
  });

  it('never puts a contact or contact details into the report', () => {
    const rows = [...cohort(), ...many(15, { role: 'write to ada@example.test' }), ...many(15, { industry: '+41 44 555 01 00' }), ...many(15, { region: 'https://example.test/ada' })];
    const text = modelInput(report(rows));
    for (const secret of ['c-secret', 'ada@', '555', 'example.test/ada']) expect(text).not.toContain(secret);
  });
  it('refuses a model input that still holds an address', () => {
    const r = report();
    r.projects[0]!.name = 'ada@example.test';
    expect(() => modelInput(r)).toThrow(/contact details/);
  });
});

describe('recommendations', () => {
  it('rests every proposal on a finding and marks the rest as assumptions', () => {
    const r = report(cohort().filter((x) => x.role !== 'Lawyer'));
    const list = rankOpportunities(r, projects);
    expect(list.length).toBeGreaterThan(0);
    const ids = r.projects.flatMap((p) => p.findings.map((f) => f.id));
    for (const o of list) {
      expect(ids).toContain(o.findingId);
      expect(o.message.basis).not.toBe('assumption');
      expect((o.message.basis as string[]).every((b) => ids.includes(b))).toBe(true);
      expect([o.channel.basis, o.landingPage.basis, o.callToAction.basis]).toEqual(['assumption', 'assumption', 'assumption']);
      for (const text of [o.rationale, o.metric, o.comparison, o.falsifiedIf]) expect(text.length).toBeGreaterThan(20);
      expect(o.cautions.join()).toContain('not the market');
    }
    expect(list.map((o) => o.rank)).toEqual(list.map((_, i) => i + 1));
    expect(list.some((o) => o.findingId === 'p-a:role:engineer')).toBe(false);
    // Both projects want the CFOs: each proposal says so.
    const cfo = list.filter((o) => o.findingId.endsWith(':role:cfo'));
    expect(cfo.map((o) => o.projectId).sort()).toEqual(['p-a', 'p-b']);
    expect(cfo.find((o) => o.projectId === 'p-a')!.cautions.join()).toContain('Fits Project B about as well');
  });
  it('says when there is too little data and proposes nothing', () => {
    const r = report();
    const c = r.projects.find((p) => p.projectId === 'p-c')!;
    expect(c).toMatchObject({ status: 'insufficient_data', sample: 0, distributions: [], findings: [] });
    expect(rankOpportunities(r, projects).some((o) => o.projectId === 'p-c')).toBe(false);
    const unjudged = buildMarketingReport({ records: many(60, { role: 'CFO' }).map(({ fit, ...x }, i): FitRecord => (i < 20 ? { ...x, fit: fit! } : x)), projects: [projects[0]!], ruleVersion: 'v2' }, opts).projects[0]!;
    expect(unjudged).toMatchObject({ status: 'insufficient_data', unknownFitRate: 67, reason: '30 contacts with reviewed fit are needed for recommendations.' });
  });
  it('warns about a group whose share is changing, and lowers confidence for old sources', () => {
    const old = '2026-01-10';
    const r = report([...many(5, { role: 'CFO', sourceDate: old }, 5), ...many(45, { role: 'Engineer', sourceDate: old }), ...many(35, { role: 'CFO' }, 33), ...many(15, { role: 'Engineer' })]);
    expect(r.projects[0]!.staleRate).toBe(50);
    expect(r.projects[0]!.findings.find((f) => f.value === 'CFO')).toMatchObject({ changing: true });
    expect(r.projects[0]!.findings.find((f) => f.value === 'Engineer')).toMatchObject({ confidence: 'low' });
    expect(rankOpportunities(r, projects)[0]!.cautions.join()).toContain('changing');
  });
});

describe('review', () => {
  it('applies a reviewer’s corrections before counting', () => {
    const rows = many(40, { role: 'CFO' }, 40);
    const corrections = rows.slice(0, 20).map((r) => ({ contactId: r.contactId, projectId: 'p-a', field: 'fit' as const, value: 'none' }));
    const a = report(rows, {}, corrections).projects[0]!;
    expect([a.corrected, a.findings[0]!.strongShare]).toEqual([20, 50]);
    expect(rows[0]!.fit).toBe('strong');
    expect(() => report(rows, {}, [{ ...corrections[0]!, value: 'great' }])).toThrow();
  });
  it('compares two rule versions on the same people, and hides a small comparison', () => {
    const v1 = many(40, { ruleVersion: 'v1' }, 20);
    const v2 = v1.map((r, i): FitRecord => ({ ...r, ruleVersion: 'v2', fit: i < 10 ? 'possible' : r.fit! }));
    expect(compareRuleVersions([...v1, ...v2], 'p-a', 'v1', 'v2')).toEqual({ from: 'v1', to: 'v2', sample: 40, same: 75, stricter: 25, looser: 0 });
    expect(compareRuleVersions([...v1.slice(0, 4), ...v2.slice(0, 4)], 'p-a', 'v1', 'v2')).toEqual({ from: 'v1', to: 'v2' });
    expect(compareRuleVersions([...v1, { ...v1[0]!, ruleVersion: 'v2', fit: 'none' }, ...v1.slice(1).map((r) =>
      ({ ...r, ruleVersion: 'v2' }))], 'p-a', 'v1', 'v2')).toEqual({ from: 'v1', to: 'v2', sample: 40 });
  });
});
