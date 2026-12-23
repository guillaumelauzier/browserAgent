/**
 * Per-project ICP fit over the labelled synthetic corpus (#339). The labels
 * were written from the readers' notes and committed before the evaluator
 * existed. The misses below are the rules' real errors on that corpus: they
 * are recorded, not tuned away. A synthetic result says nothing about accuracy
 * on real contacts.
 *
 * Print the report: `npx vitest run --silent=false tests/unit/crm-icp-corpus.test.ts`
 */
import { describe, expect, it } from 'vitest';
import type { FitEvidence, FitStatus } from '../../src/crm/fitRules';
import type { IcpTaxonomy } from '../../src/crm/icp';
import { assessContact, currentRuleVersion, validateIcpSettings, type ProjectAttribute, type ProjectIcp } from '../../src/crm/projectIcp';
import corpus from '../fixtures/crm-icp/corpus.json';

const settings: IcpTaxonomy = { version: 2, segments: [], projects: corpus.projects as ProjectIcp[] };
const contacts = corpus.contacts as unknown as { id: string; group: string; evidence: Partial<Record<ProjectAttribute, string | string[]>>; labels: Record<string, FitStatus> }[];

const evidence = (c: (typeof contacts)[number]): FitEvidence<ProjectAttribute>[] =>
  Object.entries(c.evidence).flatMap(([attribute, v]) => [v].flat().map((value, i) => ({ ref: `note${i + 1}:${attribute}`, attribute: attribute as ProjectAttribute, value })));

const rows = contacts.flatMap((c) => assessContact(settings, {}, evidence(c)).fits.map((f) => ({ contact: c, project: f.projectId, got: f.status, want: c.labels[f.projectId]! })));

function report(project: string) {
  const mine = rows.filter((r) => r.project === project);
  const tp = mine.filter((r) => r.got === 'match' && r.want === 'match').length;
  const ratio = (n: number, d: number) => `${n}/${d}`;
  return {
    precision: ratio(tp, mine.filter((r) => r.got === 'match').length),
    recall: ratio(tp, mine.filter((r) => r.want === 'match').length),
    abstentions: `${mine.filter((r) => r.got === 'unknown').length} (${mine.filter((r) => r.got === 'unknown' && r.want === 'unknown').length} labelled unknown)`,
    corrections: mine.filter((r) => r.got !== r.want).length,
  };
}

describe('per-project ICP corpus (#339)', () => {
  it('is complete: valid rules and one label per contact and project', () => {
    expect(validateIcpSettings(settings)).toEqual([]);
    const ids = corpus.projects.map((p) => p.id).sort();
    for (const c of contacts) expect(Object.keys(c.labels).sort(), c.id).toEqual(ids);
    expect(new Set(contacts.map((c) => c.group))).toEqual(new Set(['same role, different needs', 'overlap', 'multilingual', 'contradictory', 'missing evidence', 'other']));
  });

  it('reports precision and recall of "match", abstentions and corrections per project', () => {
    const table = Object.fromEntries(corpus.projects.map((p) => [p.id, report(p.id)]));
    console.info(JSON.stringify(table, null, 2));
    expect(table).toMatchInlineSnapshot(`
      {
        "gallery-site": {
          "abstentions": "3 (3 labelled unknown)",
          "corrections": 1,
          "precision": "2/2",
          "recall": "2/3",
        },
        "invoice-automation": {
          "abstentions": "7 (2 labelled unknown)",
          "corrections": 9,
          "precision": "4/6",
          "recall": "4/6",
        },
        "town-consultation": {
          "abstentions": "3 (3 labelled unknown)",
          "corrections": 1,
          "precision": "2/2",
          "recall": "2/3",
        },
        "treasury-dashboard": {
          "abstentions": "7 (2 labelled unknown)",
          "corrections": 5,
          "precision": "3/3",
          "recall": "3/3",
        },
      }
    `);
  });

  it('lists every disagreement with the labels', () => {
    expect(rows.filter((r) => r.got !== r.want).map((r) => `${r.contact.id} ${r.project}: labelled ${r.want}, rules ${r.got}`)).toMatchInlineSnapshot(`
      [
        "c07 invoice-automation: labelled match, rules weak",
        "c09 invoice-automation: labelled weak, rules unknown",
        "c09 treasury-dashboard: labelled weak, rules unknown",
        "c10 invoice-automation: labelled weak, rules unknown",
        "c10 treasury-dashboard: labelled weak, rules unknown",
        "c10 gallery-site: labelled match, rules weak",
        "c12 town-consultation: labelled match, rules weak",
        "c16 invoice-automation: labelled conflict, rules match",
        "c17 invoice-automation: labelled weak, rules unknown",
        "c17 treasury-dashboard: labelled weak, rules unknown",
        "c20 invoice-automation: labelled weak, rules unknown",
        "c20 treasury-dashboard: labelled weak, rules unknown",
        "c21 invoice-automation: labelled weak, rules unknown",
        "c21 treasury-dashboard: labelled weak, rules unknown",
        "c23 invoice-automation: labelled weak, rules match",
        "c24 invoice-automation: labelled match, rules weak",
      ]
    `);
  });

  it('never turns missing evidence into a decision against a contact', () => {
    // Removing evidence may lose a decision, never create a "weak" or a "conflict" that the full evidence did not give.
    for (const c of contacts) {
      const full = new Map(assessContact(settings, {}, evidence(c)).fits.map((f) => [f.projectId, f.status]));
      for (const drop of evidence(c)) {
        for (const f of assessContact(settings, {}, evidence(c).filter((e) => e.ref !== drop.ref)).fits) {
          if (f.status === 'conflict') expect(full.get(f.projectId), `${c.id} without ${drop.ref}`).toBe('conflict');
          if (f.status === 'weak') expect(['weak', 'conflict'], `${c.id} without ${drop.ref}`).toContain(full.get(f.projectId));
        }
      }
    }
  });

  it('a correction by the owner settles every disagreement', () => {
    for (const r of rows.filter((x) => x.got !== x.want)) {
      const review = { contactId: r.contact.id, projectId: r.project, status: r.want, reviewedAt: 0, ruleVersion: currentRuleVersion(settings, r.project)! };
      expect(assessContact(settings, {}, evidence(r.contact), [review]).fits.find((f) => f.projectId === r.project)).toMatchObject({ status: r.want, decidedBy: 'owner', ruleStatus: r.got });
    }
  });
});
