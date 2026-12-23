/** Per-project ICPs (#339): rules, refusals, owner reviews and their lifecycle. Synthetic data only. */
import { describe, expect, it } from 'vitest';
import { evaluateFit, screenEvidence, type FitEvidence } from '../../src/crm/fitRules';
import type { IcpTaxonomy } from '../../src/crm/icp';
import { assessJob, validatePreferences, type ApplicantPreferences, type JobAttribute } from '../../src/crm/jobPreferences';
import { assessContact, describeFit, evidenceOf, pageAudience, validateIcpSettings, type ContactInputs, type ProjectIcp } from '../../src/crm/projectIcp';
import { refuseForFit, usableEvidence } from '../../src/crm/sensitive';
import { CrmService, migrateContactIds } from '../../src/crm/service';
import { CrmStore, emptyCrmState, memoryArea } from '../../src/crm/store';
import { FakeSheet, syntheticCrm } from '../integration/crmFakes';

const PROJECT: ProjectIcp = {
  id: 'invoices',
  label: 'Invoices',
  include: [
    { attribute: 'role', match: { anyOf: ['cfo'] }, weight: 2 },
    { attribute: 'needs', match: { anyOf: ['invoice automation'] }, weight: 2 },
    { attribute: 'companySize', match: { range: { min: 20, max: 500 } } },
  ],
  exclude: [{ attribute: 'objections', match: { anyOf: ['budget frozen'] } }],
  thresholds: { match: 0.8 },
};
const settings = (...projects: unknown[]) => ({ version: 2, segments: [], projects }) as unknown as IcpTaxonomy;
const fit = (inputs: ContactInputs, p: ProjectIcp = PROJECT) => assessContact(settings(p), inputs, evidenceOf(inputs)).fits[0]!;
const problems = (p: unknown) => validateIcpSettings(settings(p)).map((x) => x.message);
const withKeyword = (k: string) => ({ ...PROJECT, exclude: undefined, include: [{ attribute: 'role', match: { anyOf: [k] } }] });

describe('project fit (#339)', () => {
  it('matches with weights, reason codes, evidence references and a rule version', () => {
    const f = fit({ role: 'CFO', needs: 'Invoice automation', companySize: '5000', objections: 'None' });
    expect(f).toMatchObject({ kind: 'contact_fit', status: 'match', score: 0.8, coverage: 1, decidedBy: 'rules' });
    expect(f.reasons).toEqual([
      { code: 'CRITERION_MATCHED', attribute: 'role', rule: 'contains "cfo"', refs: ['sheet:role'] },
      { code: 'CRITERION_MATCHED', attribute: 'needs', rule: 'contains "invoice automation"', refs: ['sheet:needs'] },
      { code: 'CRITERION_NOT_MATCHED', attribute: 'companySize', refs: ['sheet:companySize'] },
    ]);
    expect(f.ruleVersion).toMatch(/^1-\w+$/);
    expect(fit({}, { ...PROJECT, thresholds: { match: 0.7 } }).ruleVersion).not.toBe(f.ruleVersion);
    expect(fit({}, { ...PROJECT, label: 'Renamed', audience: { roles: ['CFO'] } }).ruleVersion).toBe(f.ruleVersion);
  });

  it('missing evidence is unknown, evidence that points elsewhere is weak', () => {
    expect(fit({}).status).toBe('unknown');
    expect(fit({ role: 'CFO' })).toMatchObject({ status: 'unknown', score: 0.4, coverage: 0.4 });
    expect(fit({ role: 'CFO', companySize: 'not stated' }).reasons).toContainEqual({ code: 'EVIDENCE_MISSING', attribute: 'companySize', refs: [] });
    expect(fit({ role: 'CFO', needs: 'Payroll' }).status).toBe('weak');
  });

  it('an exclusion is a conflict; an exclusion without evidence is pointed out', () => {
    expect(fit({ role: 'CFO', needs: 'Invoice automation', companySize: '50', objections: 'Budget frozen' }).status).toBe('conflict');
    const open = fit({ role: 'CFO', needs: 'Invoice automation', companySize: '50' });
    expect(open.status).toBe('match');
    expect(open.reasons).toContainEqual({ code: 'EXCLUSION_NOT_CHECKED', attribute: 'objections', refs: [] });
  });

  it('sources that disagree on a single-valued attribute are a conflict that names both', () => {
    const inputs = { role: 'CFO', needs: 'Invoice automation', companySize: '50' };
    const f = assessContact(settings(PROJECT), inputs, evidenceOf(inputs, { role: 'Sales lead' })).fits[0]!;
    expect(f.status).toBe('conflict');
    expect(f.reasons).toContainEqual({ code: 'EVIDENCE_DISAGREES', attribute: 'role', refs: ['sheet:role', 'capture:role'] });
    // A profile narrative that does not repeat the title contradicts nothing.
    expect(assessContact(settings(PROJECT), inputs, evidenceOf(inputs, undefined, 'Keen cyclist')).fits[0]!.status).toBe('match');
    expect(assessContact(settings(PROJECT), {}, evidenceOf({ needs: 'Payroll' }, undefined, 'Keen cyclist')).fits[0]!.reasons[1]).toMatchObject({ code: 'EVIDENCE_MISSING', attribute: 'role' });
  });

  it('abstains below the coverage threshold', () => {
    const p: ProjectIcp = { ...PROJECT, thresholds: { match: 0.4, minCoverage: 0.6 } };
    expect(fit({ role: 'CFO' }, p)).toMatchObject({ status: 'unknown' });
    expect(fit({ role: 'CFO' }, p).reasons.at(-1)).toEqual({ code: 'LOW_COVERAGE', refs: [] });
    expect(fit({ role: 'CFO', companySize: '50' }, p).status).toBe('match');
  });

  it('several projects can match, next to segments kept from before', () => {
    const t: IcpTaxonomy = { version: 2, segments: [{ id: 'finance', label: 'Finance', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['cfo'] } }] }], projects: [PROJECT, { id: 'b', label: 'Second', include: [{ attribute: 'role', match: { anyOf: ['cfo'] } }] }] };
    const inputs = { role: 'CFO', needs: 'Invoice automation', companySize: '50' };
    const a = assessContact(t, inputs, evidenceOf(inputs));
    expect(a.tags).toEqual(['Finance', 'Invoices', 'Second']);
    expect(a.rationale).toContain('Finance (100%) — matched role contains "cfo"; Invoices: match (100%)');
  });

  it('ignores projects of a settings version it does not know', () => {
    const later = { ...settings(PROJECT), version: 3 } as unknown as IcpTaxonomy;
    expect(assessContact(later, {}, []).fits).toEqual([]);
    expect(validateIcpSettings(later)[0]!.message).toMatch(/Unknown ICP settings version/);
  });
});

describe('sensitive traits, stand-ins and contact values are refused (#339)', () => {
  it.each([
    ['sensitive', ['Women', 'femmes', 'Frauen', 'Männer', 'mujeres', 'donne', 'mulheres', 'vrouwen', 'النساء', '女性创始人', 'handicapé', 'schwanger', 'católicos', 'musulmans', 'Staatsangehörigkeit', 'nationalité', 'retraités', 'marié', 'wo\u200bmen']],
    ['proxy', ['graduated in 1998', 'graduation year', 'class of 2004', '1998', '1990-1995', 'né en 1980', 'Jahrgang 1975', 'año de graduación', 'recent graduate', 'digital native', 'native English speaker', 'Muttersprachler', 'langue maternelle', 'maternity leave', 'Elternzeit', '25-35 ans', '30 Jahre alt', 'MBA, 2001', 'maiden name', '毕业年份']],
    ['personal', ['ada@example.test', '+41 22 555 01 23', 'https://www.linkedin.com/in/ada-example', '@ada_example']],
  ] as const)('%s wording, in several languages', (kind, list) => {
    for (const k of list) {
      expect(refuseForFit(k)?.kind, k).toBe(kind);
      expect(problems(withKeyword(k)).join(' '), k).toMatch(/Criteria may not/);
    }
  });

  it('never repeats a contact value in the message', () => {
    expect(problems(withKeyword('ada@example.test')).join()).not.toContain('ada@');
    expect(problems(withKeyword('+41 22 555 01 23')).join()).not.toContain('555');
  });

  it.each(['CFO', 'Healthcare', 'Partner manager', 'Marie Example Studio', 'in a timely manner', '10 ans d’expérience', '15 years of experience', 'Best in class', 'Visa payments', 'Agency', 'ISO 27001', 'United Arab Emirates', 'Kunstgalerie'])('keeps professional wording: %s', (k) => {
    expect(refuseForFit(k)).toBeUndefined();
  });

  it('is a word list: phrasing outside it gets through (known gap)', () => {
    expect(refuseForFit('started working in the seventies')).toBeUndefined();
    expect(refuseForFit('kobiety')).toBeUndefined();
  });

  it('refuses it in every text of a project, and in unknown fields', () => {
    expect(problems({ ...PROJECT, label: 'Femmes dirigeantes' }).join()).toMatch(/sensitive traits/);
    expect(problems({ ...PROJECT, id: 'class-of-1998' }).join()).toMatch(/stand-in/);
    expect(problems({ ...PROJECT, audience: { needs: ['tools for retirees', 'mother tongue German'] } }).join()).toMatch(/stand-in/);
    expect(problems({ ...PROJECT, exclude: [{ attribute: 'role', match: { anyOf: ['mothers'] } }] }).join()).toMatch(/sensitive traits/);
    expect(problems({ ...PROJECT, age: 30 })).toEqual(['Unknown field "age".']);
    for (const attribute of ['email', 'phone', 'name', 'age']) expect(problems({ ...PROJECT, include: [{ attribute, match: { anyOf: ['x'] } }] })).toEqual([`Unknown attribute "${attribute}".`]);
  });

  it('a language can be asked for but not excluded', () => {
    const c = { attribute: 'languages', match: { anyOf: ['German'] } };
    expect(problems({ ...PROJECT, include: [c] })).toEqual([]);
    expect(problems({ ...PROJECT, exclude: [c] }).join()).toMatch(/national origin/);
  });

  it('refused evidence is not scored and counts as missing', () => {
    const p: ProjectIcp = { id: 'a', label: 'A', include: [{ attribute: 'role', match: { anyOf: ['network lead'] } }] };
    const f = fit({ role: 'Women network lead' }, p);
    expect(f.status).toBe('unknown');
    expect(f.reasons).toEqual([{ code: 'EVIDENCE_REFUSED', attribute: 'role', refs: ['sheet:role'] }]);
    // Only the clean lines of a longer text are used.
    expect(usableEvidence('CFO at Example Ltd\nExample University, 1994 - 1998\nada@example.test')).toEqual({ text: 'CFO at Example Ltd', refused: true });
    expect(fit({ companySize: '10000-50000' }, { ...p, include: [{ attribute: 'companySize', match: { range: { min: 1999 } } }] }).status).toBe('match');
  });

  it('results and their text carry references, never evidence values', () => {
    const f = fit({ role: 'CFO at Secret Example Ltd', needs: 'Payroll for Secret Example', companySize: '50' });
    expect(JSON.stringify(f) + describeFit(f)).not.toContain('Secret');
  });
});

describe('validation of project JSON', () => {
  it('returns messages for any wrong shape instead of throwing', () => {
    const bad: unknown[] = [null, 'x', [], {}, { id: 'a' }, { ...PROJECT, include: [] }, { ...PROJECT, include: [null] }, { ...PROJECT, include: [{ attribute: 'role', match: { anyOf: [1] } }] },
      { ...PROJECT, include: [{ attribute: 'role', match: {} }] }, { ...PROJECT, include: [{ attribute: 'role', match: { range: { min: 1 } } }] }, { ...PROJECT, include: [{ attribute: 'companySize', match: { range: { min: 9, max: 1 } } }] },
      { ...PROJECT, exclude: {} }, { ...PROJECT, thresholds: 1 }, { ...PROJECT, thresholds: { match: 0 } }, { ...PROJECT, thresholds: { minCoverage: 2 } }, { ...PROJECT, audience: [] }, { ...PROJECT, audience: { roles: 'CFO' } }, { ...PROJECT, audience: { ages: [] } }];
    for (const p of bad) expect(problems(p).length, JSON.stringify(p)).toBeGreaterThan(0);
    expect(problems(PROJECT)).toEqual([]);
    expect(validateIcpSettings({ segments: [], projects: [PROJECT] })[0]!.message).toBe('Projects need "version": 2.');
    expect(validateIcpSettings(settings(PROJECT, PROJECT)).map((p) => p.message).join()).toMatch(/Duplicate id.*Duplicate label/);
  });

  it('checks new and edited segments with the wider list, stored ones as they were saved', () => {
    const old = { segments: [{ id: 's', label: 'Savings', criteria: [{ dimension: 'investmentFocus', attribute: 'investmentFocus', match: { anyOf: ['retraités'] } }] }] } as IcpTaxonomy;
    expect(validateIcpSettings(old, old)).toEqual([]);
    expect(validateIcpSettings(old).map((p) => p.message).join()).toMatch(/sensitive traits/);
    expect(validateIcpSettings({ segments: [{ ...old.segments[0]!, label: 'Edited' }] }, old)).toHaveLength(1);
  });
});

describe('audience, contact fit and job fit stay separate', () => {
  it('the audience of a page neither scores nor depends on a contact', () => {
    const audience = { roles: ['CFO'], needs: ['Payroll'] };
    const inputs = { role: 'CFO', needs: 'Payroll', companySize: '50' };
    expect(pageAudience({ ...PROJECT, audience })).toEqual(audience);
    expect(fit(inputs, { ...PROJECT, audience })).toEqual(fit(inputs));
  });

  it('a job is assessed against the applicant’s preferences only', () => {
    const prefs: ApplicantPreferences = { kind: 'applicant_preferences', include: [{ attribute: 'title', match: { anyOf: ['editor'] } }, { attribute: 'workMode', match: { anyOf: ['remote'] } }], exclude: [{ attribute: 'contractType', match: { anyOf: ['unpaid'] } }] };
    const ev = (o: Partial<Record<JobAttribute, string>>): FitEvidence<JobAttribute>[] => Object.entries(o).map(([k, value]) => ({ ref: `vacancy:${k}`, attribute: k as JobAttribute, value }));
    expect(validatePreferences(prefs)).toEqual([]);
    expect(assessJob(prefs, ev({ title: 'Editor', workMode: 'Remote' }))).toMatchObject({ kind: 'job_fit', status: 'match' });
    expect(assessJob(prefs, ev({ title: 'Editor' })).status).toBe('unknown');
    expect(assessJob(prefs, ev({ title: 'Editor', workMode: 'Remote', contractType: 'Unpaid' })).status).toBe('conflict');
    expect(validatePreferences(PROJECT)).not.toEqual([]);
    expect(problems({ ...PROJECT, kind: 'applicant_preferences' })).toEqual(['Unknown field "kind".']);
  });

  it('gives the same result every time', () => {
    const e = screenEvidence(evidenceOf({ role: 'CFO', needs: 'Payroll' }));
    expect(evaluateFit(PROJECT, e)).toEqual(evaluateFit(structuredClone(PROJECT), e));
  });
});

const REF = { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' };
const SCHEMA = { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', company: 'Company', role: 'Role', location: 'Location', email: 'Business email', reviewStatus: 'Review status' } };
const ROLE_PROJECT: ProjectIcp = { id: 'role-p', label: 'Role project', include: [{ attribute: 'role', match: { anyOf: ['zookeeper'] } }] };

describe('owner-reviewed assessments (#339)', () => {
  async function setup() {
    let now = Date.UTC(2026, 11, 1);
    const area = memoryArea();
    const svc = new CrmService({ store: new CrmStore(area), transport: () => syntheticCrm(), now: () => now, newId: () => 'id' });
    await svc.configure({ sheet: REF, schema: SCHEMA, retentionDays: 10, taxonomy: settings(ROLE_PROJECT) });
    const { view } = await svc.importQueue();
    const id = view.queue[0]!.id;
    await svc.capture({ contactId: id, source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: 'ada@example.test' } });
    const tags = async () => svc.proposals(await new CrmStore(area).load()).find((p) => p.contactId === id)!.values.icpTags;
    const stored = async () => (await new CrmStore(area).load()).assessments;
    return { svc, id, tags, stored, advance: (days: number) => (now += days * 86_400_000) };
  }

  it('stands over the rules, survives a rule edit and goes back on request', async () => {
    const s = await setup();
    expect((await s.svc.fits(s.id))[0]).toMatchObject({ decidedBy: 'rules', status: 'weak' });
    expect(await s.tags()).toBeUndefined();
    expect((await s.svc.reviewFit(s.id, 'role-p', 'match'))[0]).toMatchObject({ decidedBy: 'owner', status: 'match', ruleStatus: 'weak' });
    expect(await s.tags()).toBe('Role project');

    await s.svc.configure({ taxonomy: settings({ ...ROLE_PROJECT, include: [{ attribute: 'role', match: { anyOf: ['astronaut'] } }] }) });
    const edited = (await s.svc.fits(s.id))[0]!;
    expect(edited).toMatchObject({ decidedBy: 'owner', status: 'match' });
    expect(edited.reasons.map((r) => r.code)).toContain('RULES_CHANGED_SINCE_REVIEW');
    await s.svc.importQueue();
    expect(await s.tags()).toBe('Role project');

    expect((await s.svc.reviewFit(s.id, 'role-p', null))[0]).toMatchObject({ decidedBy: 'rules', status: 'weak' });
    expect(await s.stored()).toEqual([]);
  });

  it('refuses unknown contacts, projects and statuses', async () => {
    const s = await setup();
    await expect(s.svc.reviewFit('crm:none', 'role-p', 'match')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(s.svc.reviewFit(s.id, 'none', 'match')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(s.svc.reviewFit(s.id, 'role-p', 'great' as never)).rejects.toMatchObject({ code: 'INVALID_ACTION' });
  });

  it('is deleted with the contact, the project, the worksheet and the retention period', async () => {
    for (const drop of [
      (s: Awaited<ReturnType<typeof setup>>) => s.svc.deleteContact(s.id),
      (s: Awaited<ReturnType<typeof setup>>) => s.svc.configure({ taxonomy: { segments: [] } }),
      (s: Awaited<ReturnType<typeof setup>>) => s.svc.configure({ sheet: { ...REF, sheetId: 8 } }),
      (s: Awaited<ReturnType<typeof setup>>) => (s.advance(11), s.svc.view()),
    ]) {
      const s = await setup();
      await s.svc.reviewFit(s.id, 'role-p', 'match');
      expect(await s.stored()).toHaveLength(1);
      await drop(s);
      expect(await s.stored()).toEqual([]);
    }
  });

  it('follows a contact whose ID changes; one already saved under the new ID wins', () => {
    const s = emptyCrmState();
    const r = (contactId: string, projectId: string, status: 'match' | 'weak') => ({ contactId, projectId, status, reviewedAt: 0, ruleVersion: '1-a' });
    s.assessments = [r('li:ada', 'p1', 'match'), r('li:ada', 'p2', 'match'), r('crm:1', 'p2', 'weak')];
    migrateContactIds(s, new Map([['li:ada', 'crm:1']]));
    expect(s.assessments).toEqual([r('crm:1', 'p1', 'match'), r('crm:1', 'p2', 'weak')]);
  });

  it('reads the per-project columns once the owner maps them', async () => {
    const sheet = new FakeSheet([['CRM ID', 'Name', 'Needs', 'Goals'], ['C-1', 'Ada Example', 'Invoice automation', 'Fewer late payments']]);
    const store = new CrmStore(memoryArea());
    const svc = new CrmService({ store, transport: () => sheet, newId: () => 'id' });
    await svc.configure({ sheet: REF, schema: { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', needs: 'Needs' } }, taxonomy: settings({ id: 'n', label: 'N', include: [{ attribute: 'needs', match: { anyOf: ['invoice automation'] } }] }) });
    const id = (await svc.importQueue()).view.queue[0]!.id;
    expect((await store.load()).inputs[id]).toEqual({ needs: 'Invoice automation' });
    expect((await svc.fits(id))[0]).toMatchObject({ status: 'match', reasons: [{ refs: ['sheet:needs'] }] });
  });

  it('refuses a project about a sensitive trait at the service boundary and keeps the saved settings', async () => {
    const s = await setup();
    await expect(s.svc.configure({ taxonomy: settings({ ...ROLE_PROJECT, label: 'Femmes' }) })).rejects.toMatchObject({ code: 'INVALID_ACTION' });
    expect((await s.svc.view()).config.taxonomy).toEqual(settings(ROLE_PROJECT));
  });
});
