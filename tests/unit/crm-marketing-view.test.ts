import { describe, expect, it, vi } from 'vitest';
import { ruleVersionOf } from '../../src/crm/fitRules';
import { buildCrmMarketingView } from '../../src/crm/marketingView';
import type { ProjectIcp } from '../../src/crm/projectIcp';
import { emptyCrmState } from '../../src/crm/store';
import type { ProjectProfile } from '../../src/projects/types';
import { PROJECT, kept } from '../fixtures/qa/observations';
import { makeRun } from '../fixtures/qa/reportRun';

const NOW = Date.UTC(2026, 11, 23);
const alpha: ProjectIcp = { id: 'technical', label: 'Technical', include: [{ attribute: 'role', match: { anyOf: ['Engineer'] } }] };
const beta: ProjectIcp = { id: 'design', label: 'Design', include: [{ attribute: 'role', match: { anyOf: ['Designer'] } }] };
const version = ruleVersionOf(alpha);

function crm() {
  const state = emptyCrmState();
  state.config.taxonomy = { version: 2, segments: [], projects: [alpha, beta] };
  state.queue = Array.from({ length: 60 }, (_, i) => ({
    id: `crm:canary-${i}`, crmId: `canary-${i}`, rowHint: i + 2, displayName: 'Private contact canary',
    status: 'reviewed', verifiedOn: '2026-12-10', attempts: 1, updatedAt: NOW,
  }));
  for (const [i, contact] of state.queue.entries()) {
    state.inputs[contact.id] = { role: i < 30 ? 'Platform Engineer' : 'Product Designer', company: 'Private employer canary' };
  }
  return state;
}

function profile(revision = version): ProjectProfile {
  return { schemaVersion: 1, id: 'technical-web', revision: 1, active: true, createdAt: NOW, updatedAt: NOW,
    config: { name: 'Synthetic linked site', icp: [{ id: alpha.id, version: revision }], environments: [], roles: [], worksheets: [],
      limits: { maxPages: 5, maxActions: 5, maxMinutes: 5, maxModelCalls: 0 } },
  };
}

describe('local CRM marketing report', () => {
  it('counts configured professional categories with their own rule version and never exposes contact values', async () => {
    const state = crm();
    const result = await buildCrmMarketingView(state, NOW, 10);
    expect(result.report.projects.map((p) => [p.projectId, p.ruleVersion, p.sample])).toEqual([
      ['technical', version, 60], ['design', ruleVersionOf(beta), 60],
    ]);
    expect(result.opportunities.map((o) => o.findingId)).toEqual(expect.arrayContaining(['technical:role:engineer', 'design:role:designer']));
    expect(JSON.stringify(result)).not.toMatch(/canary|Platform Engineer|Product Designer/);
    const suppressed = await buildCrmMarketingView(state, NOW, 70);
    expect(suppressed.opportunities).toEqual([]);
    expect(suppressed.report.projects.every((p) => p.sample === 0)).toBe(true);
    await expect(buildCrmMarketingView(state, NOW, 4)).rejects.toThrow(/minimum cohort/);
  });

  it('uses the project’s own category even when another project matches a different term in the same role', async () => {
    const state = crm();
    for (const contact of state.queue.slice(0, 30)) state.inputs[contact.id]!.role = 'Design Engineer';
    const withOther = await buildCrmMarketingView(state, NOW, 10);
    state.config.taxonomy.projects = [alpha, { ...beta, include: [{ attribute: 'role', match: { anyOf: ['Design'] } }] }];
    const overlapping = await buildCrmMarketingView(state, NOW, 10);
    const technical = (view: Awaited<ReturnType<typeof buildCrmMarketingView>>) => view.report.projects[0]?.distributions;
    expect(technical(overlapping)).toEqual(technical(withOther));
    expect(technical(overlapping)?.find((d) => d.dimension === 'role')?.groups).toEqual([{ value: 'Engineer', count: 30 }]);
    expect(JSON.stringify(technical(overlapping))).not.toContain('"Design"');
  });

  it('honours current owner decisions and compares an earlier version without treating it as current approval', async () => {
    const state = crm();
    const old = 'older-version';
    state.assessments = state.queue.slice(0, 12).map((q) => ({
      contactId: q.id, projectId: alpha.id, status: 'weak', ruleVersion: old, reviewedAt: NOW - 86_400_000,
    }));
    state.assessments.push({ contactId: state.queue[15]!.id, projectId: alpha.id, status: 'weak', ruleVersion: version, reviewedAt: NOW });
    state.queue[17]!.status = 'skipped';
    const result = await buildCrmMarketingView(state, NOW, 10);
    expect(result.comparisons.technical).toEqual([{ from: old, to: version, sample: 12, same: 0, stricter: 0, looser: 100 }]);
    expect(result.report.projects[0]).toMatchObject({ sample: 59, unknownFitRate: 20 });
    expect(result.report.projects[0]?.findings.find((finding) => finding.value === 'Engineer')).toMatchObject({ sample: 17, strongShare: 95 });
  });

  it('attaches only fresh observed friction to a uniquely linked current ICP', async () => {
    const other = 'qp_12345678123456781234567812345678';
    const run = await makeRun({ id: 'own-audit', startedAt: NOW - 5000, endedAt: NOW - 1, status: 'completed', coverage: [] }, [
      kept({ id: 'owned', runId: 'own-audit', projectKey: PROJECT, rule: 'visual-overflow', observedAt: NOW - 4000, title: 'Private wording canary' }),
      kept({ id: 'guessed', runId: 'own-audit', projectKey: PROJECT, rule: 'a11y-error-text', basis: 'heuristic', observedAt: NOW - 4000 }),
    ]);
    const latestOwnedRun = vi.fn(async () => ({ run, projectKey: PROJECT }));
    const result = await buildCrmMarketingView(crm(), NOW, 10, { profiles: async () => [profile()], latestOwnedRun });
    expect(latestOwnedRun).toHaveBeenCalledExactlyOnceWith('technical-web');
    expect(result.friction.technical).toEqual([expect.objectContaining({ runId: 'own-audit', label: 'The page overflowed horizontally.' })]);
    expect(result.friction.design).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('Private wording canary');
    const foreign = await makeRun({ id: 'foreign-audit', startedAt: NOW - 5000, endedAt: NOW - 1, status: 'completed', coverage: [] }, [
      kept({ id: 'foreign', runId: 'foreign-audit', projectKey: other, rule: 'a11y-name-control', observedAt: NOW - 4000 }),
    ]);
    const mismatch = await buildCrmMarketingView(crm(), NOW, 10, {
      profiles: async () => [profile()], latestOwnedRun: async () => ({ run: foreign, projectKey: PROJECT }),
    });
    expect(mismatch.friction.technical).toEqual([]);
    for (const profiles of [[profile('old')], [profile(), { ...profile(), id: 'duplicate-binding' }]]) {
      const withheld = await buildCrmMarketingView(crm(), NOW, 10, { profiles: async () => profiles, latestOwnedRun });
      expect(withheld.friction.technical).toEqual([]);
    }
  });
});
