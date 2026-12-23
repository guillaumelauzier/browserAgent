/**
 * Characterization of the stored ICP segments (#339). The expected values were
 * recorded against main @ 3841e29, before per-project ICPs existed: segments
 * an owner already saved must load unchanged and keep the same matches,
 * confidences and rationale. Synthetic data only.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { segmentContact, type IcpSubject, type IcpTaxonomy } from '../../src/crm/icp';
import { CrmService } from '../../src/crm/service';
import { CrmStore, emptyCrmState, memoryArea, type CrmState } from '../../src/crm/store';
import { syntheticCrm } from '../integration/crmFakes';

const LEGACY: IcpTaxonomy = {
  segments: [
    {
      id: 'vc-partners',
      label: 'VC partner',
      criteria: [
        { dimension: 'seniority', attribute: 'role', match: { anyOf: ['partner', 'associé'] }, weight: 2 },
        { dimension: 'industry', attribute: 'industry', match: { anyOf: ['venture capital'] } },
      ],
    },
    {
      id: 'eu-fintech',
      label: 'EU fintech',
      criteria: [
        { dimension: 'industry', attribute: 'industry', match: { anyOf: ['fintech', 'payments'] } },
        { dimension: 'geography', attribute: 'location', match: { anyOf: ['berlin', 'lyon'] } },
        { dimension: 'companySize', attribute: 'companySize', match: { range: { min: 11, max: 500 } } },
      ],
      minMatches: 2,
    },
    // Accepted by the word list of the time ("retraités" is not an English term); must stay as saved.
    { id: 'savings', label: 'Savings products', criteria: [{ dimension: 'investmentFocus', attribute: 'investmentFocus', match: { anyOf: ['épargne retraités', 'savings'] } }] },
  ],
};

const SUBJECTS: Record<string, IcpSubject> = {
  both: { role: 'Managing Partner', industry: 'Venture Capital; Fintech', location: 'Lyon, FR', companySize: '51-200' },
  partial: { role: 'Associe', companySize: '5,000 employees' },
  quirk: { investmentFocus: 'Epargne retraites' },
  none: { role: 'Engineer', industry: 'Mining', location: 'Oslo', companySize: '4', investmentFocus: 'Metals' },
  empty: {},
};

/** State as main @ 3841e29 stored it: no ICP version and no per-project fields anywhere. */
function legacyState(): CrmState {
  const { queue, captures, owned, jobs, sheetIntents, version } = emptyCrmState();
  const ids = Object.keys(SUBJECTS);
  return {
    version, captures, owned, jobs, sheetIntents,
    config: { schema: { headerRow: 1, columns: { crmId: 'CRM ID' } }, retention: { days: 90 }, taxonomy: structuredClone(LEGACY), batchRows: 25 },
    queue: [...queue, ...ids.map((id, i) => ({ id, crmId: id, rowHint: i + 2, status: 'skipped' as const, history: [], updatedAt: 0 }))] as unknown as CrmState['queue'],
    inputs: structuredClone(SUBJECTS),
  } as CrmState;
}

async function setup() {
  const area = memoryArea();
  area.data.crm = legacyState();
  const store = new CrmStore(area);
  const svc = new CrmService({ store, transport: () => syntheticCrm(), now: () => 0, newId: () => 'id' });
  return { store, svc };
}

describe('stored ICP segments keep their results (#339)', () => {
  it('gives the recorded tags, unknowns, confidences and rationale', () => {
    const got = Object.fromEntries(Object.entries(SUBJECTS).map(([k, s]) => {
      const r = segmentContact(LEGACY, s);
      return [k, { tags: r.tags, unknown: r.unknown, scores: r.results.map((x) => `${x.status} ${x.confidence}`), rationale: r.rationale }];
    }));
    expect(got).toMatchInlineSnapshot(`
      {
        "both": {
          "rationale": "VC partner (100%) — matched role contains "partner", industry contains "venture capital"; EU fintech (100%) — matched industry contains "fintech", location contains "lyon", company size in 11–500; Savings products: unknown — missing investment focus",
          "scores": [
            "match 1",
            "match 1",
            "unknown 0",
          ],
          "tags": [
            "VC partner",
            "EU fintech",
          ],
          "unknown": [
            "Savings products",
          ],
        },
        "empty": {
          "rationale": "VC partner: unknown — missing role, industry; EU fintech: unknown — missing industry, location, company size; Savings products: unknown — missing investment focus",
          "scores": [
            "unknown 0",
            "unknown 0",
            "unknown 0",
          ],
          "tags": [],
          "unknown": [
            "VC partner",
            "EU fintech",
            "Savings products",
          ],
        },
        "none": {
          "rationale": "No segment matched",
          "scores": [
            "no_match 0",
            "no_match 0",
            "no_match 0",
          ],
          "tags": [],
          "unknown": [],
        },
        "partial": {
          "rationale": "VC partner: unknown — matched role contains "associé" — missing industry; EU fintech: unknown — missing industry, location; Savings products: unknown — missing investment focus",
          "scores": [
            "unknown 0.67",
            "unknown 0",
            "unknown 0",
          ],
          "tags": [],
          "unknown": [
            "VC partner",
            "EU fintech",
            "Savings products",
          ],
        },
        "quirk": {
          "rationale": "VC partner: unknown — missing role, industry; EU fintech: unknown — missing industry, location, company size; Savings products (100%) — matched investment focus contains "épargne retraités"",
          "scores": [
            "unknown 0",
            "unknown 0",
            "match 1",
          ],
          "tags": [
            "Savings products",
          ],
          "unknown": [
            "VC partner",
            "EU fintech",
          ],
        },
      }
    `);
  });

  it('gives the recorded results over 3,125 generated contacts', () => {
    const roles = [undefined, 'Partner', 'Associé', 'Partnerships lead', 'CFO'];
    const industries = [undefined, 'Venture capital', 'Payments', 'Fintech / venture-capital', 'Mining'];
    const places = [undefined, 'Berlin', 'LYON', 'Lyons', 'Oslo'];
    const sizes = [undefined, '11', '500+', '10k', 'many'];
    const focus = [undefined, 'Savings', 'épargne retraités', 'Metals', ' '];
    const hash = createHash('sha256');
    for (const role of roles) for (const industry of industries) for (const location of places) for (const companySize of sizes) for (const investmentFocus of focus) {
      hash.update(JSON.stringify(segmentContact(LEGACY, { role, industry, location, companySize, investmentFocus })));
    }
    expect(hash.digest('hex')).toMatchInlineSnapshot(`"cacf5aa8466e2b21419ac9c1482aa604a42a90bf21d665a618f92041b20278c2"`);
  });

  it('loads a stored state unchanged and proposes the recorded CRM values', async () => {
    const { store, svc } = await setup();
    const s = await store.load();
    expect(s.config.taxonomy).toEqual(LEGACY);
    expect(svc.proposals(s).map((p) => [p.contactId, p.values.icpTags ?? null, p.values.icpRationale ?? null])).toMatchInlineSnapshot(`
      [
        [
          "both",
          "VC partner, EU fintech",
          "VC partner (100%) — matched role contains "partner", industry contains "venture capital"; EU fintech (100%) — matched industry contains "fintech", location contains "lyon", company size in 11–500; Savings products: unknown — missing investment focus",
        ],
        [
          "partial",
          null,
          "VC partner: unknown — matched role contains "associé" — missing industry; EU fintech: unknown — missing industry, location; Savings products: unknown — missing investment focus",
        ],
        [
          "quirk",
          "Savings products",
          "VC partner: unknown — missing role, industry; EU fintech: unknown — missing industry, location, company size; Savings products (100%) — matched investment focus contains "épargne retraités"",
        ],
        [
          "none",
          null,
          null,
        ],
        [
          "empty",
          null,
          "VC partner: unknown — missing role, industry; EU fintech: unknown — missing industry, location, company size; Savings products: unknown — missing investment focus",
        ],
      ]
    `);
  });

  it('saves other settings without refusing the segments already stored', async () => {
    const { store, svc } = await setup();
    await svc.configure({ retentionDays: 30, taxonomy: structuredClone(LEGACY) });
    expect((await store.load()).config).toMatchObject({ retention: { days: 30 }, taxonomy: LEGACY });
  });
});
