/**
 * RUN-02 (#373): an aggregate marketing plan per project without personal data.
 * The fixture feeds labeled cohorts directly to the report generator.
 */
import { describe, expect, it } from 'vitest';
import { buildMarketingReport, modelInput, rankOpportunities, type FitRecord } from '../../src/crm/marketing';
import { CONTACTS, EXPECTED_PROJECTS, PROJECTS, personalDataIn, type ProjectTitle } from '../fixtures/run02/crm';
import { COHORT, EXPECTED_PLAN, EXPECTED_TESTS, SPARSE } from '../fixtures/run02/marketing';

const today = '2026-12-25';
const projects = PROJECTS.map((p) => ({ id: p.title, name: p.title, offer: `the ${p.title} service` }));
const record = (contactId: string, projectId: ProjectTitle, strong: boolean, role?: string): FitRecord => ({ contactId, projectId, ruleVersion: 'v1', sourceDate: '2026-12-01', fit: strong ? 'strong' : 'none', ...(role && { role }) });
const plan = (records: FitRecord[]) => {
  const report = buildMarketingReport({ records, projects, ruleVersion: 'v1' }, { today });
  return { report, tests: rankOpportunities(report, projects) };
};

describe('RUN-02 marketing plan', () => {
  it('17 contacts are too few: every project says so and nothing is recommended', () => {
    const { report, tests } = plan(PROJECTS.flatMap(({ title }) => CONTACTS.map((c) => record(`run02-example-${c.row}`, title, EXPECTED_PROJECTS[title].some(([row, fit]) => row === c.row && fit === 'Strong candidate'), c.professional))));
    expect(report.projects.map((p) => [p.projectId, p.status, p.findings.length])).toEqual(PROJECTS.map((p) => [p.title, 'insufficient_data', 0]));
    expect(tests).toEqual([]);
    expect(personalDataIn(JSON.stringify(report))).toEqual([]);
    // No single contact's job title shows either.
    for (const c of CONTACTS) if (c.professional) expect(JSON.stringify(report)).not.toContain(c.professional);
  });

  it('a larger cohort gives each project its own plan, or the reason why there is none', () => {
    const records: FitRecord[] = [];
    let n = 0;
    for (const { role, count, strong } of COHORT) for (let i = 0; i < count; i++) {
      const id = `run02-example-${(n++ % 17) + 2}-${n}`;
      for (const title of ['Atlas', 'Beacon'] as const) records.push(record(id, title, i < strong[title], role));
      if (n <= SPARSE) for (const title of ['Cedar', 'Delta', 'Ember'] as const) records.push(record(id, title, true, role));
    }
    const { report, tests } = plan(records);
    for (const p of report.projects) {
      const want = EXPECTED_PLAN[p.projectId as ProjectTitle];
      if (!want) {
        expect(p, p.projectId).toMatchObject({ status: 'insufficient_data', sample: 0, findings: [], distributions: [] });
        continue;
      }
      const roles = p.distributions.find((d) => d.dimension === 'role')!;
      expect({ status: p.status, sample: p.sample, shown: roles.groups.length }, p.projectId).toEqual({
        status: 'ready', sample: want.sample, shown: want.shown,
      });
      // The fixture has one refused role. The combined complement is safe,
      // while publishing either component would reveal the small remainder.
      expect(p.sample - roles.groups.reduce((n, group) => n + group.count, 0)).toBe(want.hidden + 1);
      expect(roles.hidden).toBeUndefined();
      expect(roles.unknownRate).toBeUndefined();
    }
    const findings = report.projects.flatMap((p) => p.findings);
    expect(tests.map((t) => {
      const f = findings.find((x) => x.id === t.findingId)!;
      return { projectId: t.projectId, role: f.value, sample: f.sample, strongShare: f.strongShare, overallShare: f.overallShare, lowerBound: f.lowerBound };
    })).toEqual(EXPECTED_TESTS);
    for (const t of tests) {
      for (const s of [t.message, t.channel, t.landingPage, t.callToAction]) expect(s.basis === 'assumption' || s.basis.every((id) => findings.some((f) => f.id === id))).toBe(true);
      expect(t.metric && t.comparison && t.falsifiedIf).toBeTruthy();
    }
    for (const text of [JSON.stringify(report), JSON.stringify(tests), modelInput(report)]) {
      expect(personalDataIn(text)).toEqual([]);
      expect(text).not.toMatch(/Librarian|Teacher|run02-example|@/);
    }
  });
});
