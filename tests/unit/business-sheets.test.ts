import { describe, expect, it } from 'vitest';
import { SHEET_LIMITS, applyPlan, planHash, readSheet, reconcile } from '../../src/business/sheets/apply';
import { detectChanges, sourcesToRefresh } from '../../src/business/sheets/changes';
import { planSheet, planToCsv, type SheetBinding, type SheetPlan } from '../../src/business/sheets/plan';
import { MANAGED, MANUAL_HEADERS, buildRows, headersOf, type Classification, type Company, type View } from '../../src/business/sheets/views';
import type { BusinessRecord } from '../../src/business/types';
import { AgentError } from '../../src/shared/types/results';
import { DAY, NOW, PROVIDER, REG_A, REG_B, ROLE, corroborated, dissolved, record, registry, site, withObservation } from '../fixtures/business/records';
import { FakeSheet } from '../fixtures/business/sheet';

const headers = (view: View) => [...MANAGED.map((c) => headersOf(view)[c]), ...MANUAL_HEADERS];
const COLS = MANAGED.length + MANUAL_HEADERS.length;
const col = (c: (typeof MANAGED)[number]) => MANAGED.indexOf(c);
const because = (view: View, id: string, over: Partial<Classification> = {}): Classification => ({ view, state: 'proposed', confidence: 'medium', observationIds: [id], reason: view === 'partners' ? 'Resells routers' : 'Sells the same routers', productOverlap: ['Example Router'], ...over });

/** Company n. Every third has no registration, every second a register entry; every fifth is in both views. */
function company(n: number): Company {
  const host = `c${n}.example.test`;
  const at = { url: `https://${host}/imprint` };
  const reg = { ...REG_A, number: `10${String(n).padStart(4, '0')}` };
  const known = n % 3 !== 0;
  const r = record(`company-${n}`, {
    officialDomain: [site(`d${n}`, host, at)],
    legalName: [site(`n${n}`, `Company ${n} Example Ltd`, at), ...(known && n % 2 === 0 ? [registry(`nr${n}`, `Company ${n} Example Ltd`, reg)] : [])],
    products: [site(`p${n}`, `Router ${n}`, at)],
    ...(known ? { registration: [site(`r${n}`, reg, at), ...(n % 2 === 0 ? [registry(`rr${n}`, reg, reg)] : [])] } : {}),
  });
  const views: View[] = n % 5 === 0 ? ['partners', 'competitors'] : [n % 2 ? 'partners' : 'competitors'];
  return { record: r, classifications: views.map((v) => because(v, `p${n}`)) };
}
const hundred = () => Array.from({ length: 100 }, (_, i) => company(i + 1));

const binding = (s: FakeSheet, view: View): SheetBinding => ({ accountId: s.account, spreadsheetId: s.spreadsheetId, sheetId: s.sheetId, view });
async function preview(s: FakeSheet, view: View, companies: Company[], now = NOW): Promise<SheetPlan> {
  const snap = await readSheet(s.ports().transport, 1, COLS);
  const r = planSheet(binding(s, view), buildRows(view, companies, now), snap!, s.written);
  if (!r.ok) throw new Error(JSON.stringify(r.header));
  return r.plan;
}
const approve = async (plan: SheetPlan, changeIds = plan.changes.map((c) => c.id)) => ({ binding: plan.binding, planHash: await planHash(plan), changeIds });
async function sync(s: FakeSheet, view: View, companies: Company[], ports = s.ports()) {
  const plan = await preview(s, view, companies);
  return { plan, result: await applyPlan(plan, await approve(plan), COLS, ports) };
}
const keys = (s: FakeSheet) => s.values().slice(1).map((r) => r[0]);
const tally = (r: Awaited<ReturnType<typeof applyPlan>>) => (r.ok ? Object.values(r.results).reduce<Record<string, number>>((m, x) => ({ ...m, [x]: (m[x] ?? 0) + 1 }), {}) : r.error);
const withName = (c: Company, id: string, name: string): Company => ({ ...c, record: { ...c.record, fields: { ...c.record.fields, legalName: [site(id, name, { url: c.record.fields.officialDomain![0]!.url })] } } });

describe('100 companies in two worksheets', () => {
  it('adds each company once per view, and an identical rerun writes nothing', async () => {
    const all = hundred();
    const tabs = { partners: FakeSheet.of(headers('partners')), competitors: FakeSheet.of(headers('competitors'), [], 8) };
    for (const view of ['partners', 'competitors'] as const) {
      const s = tabs[view];
      const expected = all.filter((c) => c.classifications.some((x) => x.view === view)).length;
      const { result } = await sync(s, view, all);
      expect(tally(result)).toEqual({ verified: expected });
      expect(new Set(keys(s)).size).toBe(expected);
      const writes = s.writes;
      const again = await sync(s, view, all);
      expect(again.plan).toMatchObject({ changes: [], held: [], unchanged: expected });
      expect(s.writes).toBe(writes);
    }
    expect(tabs.partners.rows.length + tabs.competitors.rows.length - 2).toBe(120);
  });

  it('says "confirmed" only for companies with a register entry of their own', () => {
    for (const c of hundred()) {
      const row = buildRows(c.classifications[0]!.view, [c], NOW).rows[0]!;
      const confirmed = c.record.fields.legalName!.some((o) => o.sourceType === 'registry');
      expect(row.cells.verification.startsWith('Unknown')).toBe(!confirmed);
      expect(row.provisional).toBe(!c.record.fields.registration);
    }
  });

  it('continues after an interruption without a duplicate', async () => {
    const all = hundred();
    const s = FakeSheet.of(headers('partners'));
    // The second batch arrives, but the answer is lost and the worker dies before the read-back.
    let n = 0;
    const p = s.ports();
    const dying = { ...p, transport: { ...p.transport, writeValues: async (c: Parameters<typeof p.transport.writeValues>[0]) => { await p.transport.writeValues(c); if (++n === 2) throw new Error('worker stopped'); }, readRows: async (...a: Parameters<typeof p.transport.readRows>) => { if (n === 2) throw new Error('worker stopped'); return p.transport.readRows(...a); } } };
    const first = await sync(s, 'partners', all, dying);
    expect(first.result).toMatchObject({ ok: true, stopped: 'read_back_failed' });
    const plan = await preview(s, 'partners', all);
    expect(await applyPlan(plan, await approve(plan), COLS, s.ports())).toEqual({ ok: false, error: 'pending_intent' });
    const r = await reconcile(COLS, s.ports());
    expect(r?.ok && Object.values(r.results).every((x) => x === 'verified')).toBe(true);
    await sync(s, 'partners', all);
    expect(keys(s)).toHaveLength(60);
    expect(new Set(keys(s)).size).toBe(60);
  });
});

describe('rows', () => {
  it('keeps market research apart from reviews of companies and persons', () => {
    const r: BusinessRecord = { ...corroborated(), kyb: { status: 'in_review' }, individualChecks: [{ id: 'person-1', status: 'pending', provider: { id: PROVIDER, reference: 'case-ab12cd34' } }] };
    const { rows } = buildRows('partners', [{ record: r, classifications: [because('partners', 'p1')] }], NOW);
    expect(rows[0]!.cells.verification).toBe('Confirmed by register');
    expect(JSON.stringify(rows)).not.toMatch(new RegExp(`${PROVIDER}|case-ab|person-1|in_review|${ROLE}`));
  });

  describe('a registration that is not active', () => {
    const verification = (r: BusinessRecord, now = NOW) => buildRows('partners', [{ record: r, classifications: [because('partners', 'p1')] }], now).rows[0]!.cells.verification;
    const status = (id: string, state: 'active' | 'suspended' | 'in_liquidation' | 'dissolved', reg = REG_A, extra = {}) => registry(id, { state }, reg, extra);

    it.each([['dissolved', 'Dissolved, per register'], ['in_liquidation', 'In liquidation, per register'], ['suspended', 'Suspended, per register']] as const)('%s reads "%s", never "Confirmed"', (state, text) => {
      expect(verification({ ...corroborated(), fields: { ...corroborated().fields, registrationStatus: [status('s', state)] } })).toBe(text);
    });
    it('counts even when the website says the company is active, and a doubt about its identity stays', () => {
      expect(verification(dissolved())).toBe('Dissolved, per register');
      const r = withObservation(dissolved(), 'legalName', site('other', 'Another Example Ltd'));
      expect(verification(r)).toBe('Sources disagree; Dissolved, per register');
    });
    it('still counts when the entry is old, until a newer entry says otherwise', () => {
      expect(verification(dissolved(), NOW + 100 * DAY)).toBe('Unknown: company statement only; Dissolved, per register');
      expect(verification(withObservation(dissolved(), 'registrationStatus', status('newer', 'active', REG_A, { observedAt: NOW })))).toBe('Confirmed by register');
      expect(verification(withObservation(dissolved(), 'registrationStatus', status('older', 'active', REG_A, { observedAt: NOW - 5 * DAY })))).toBe('Dissolved, per register');
    });
    it('says nothing when only the website, or the entry of another company, says so', () => {
      expect(verification({ ...corroborated(), fields: { ...corroborated().fields, registrationStatus: [site('w', { state: 'dissolved' as const })] } })).toBe('Confirmed by register');
      expect(verification(withObservation(corroborated(), 'registrationStatus', status('foreign', 'dissolved', REG_B, { observedAt: NOW })))).toBe('Confirmed by register');
    });
    it('updates a row that an earlier version wrote as confirmed', async () => {
      const s = FakeSheet.of(headers('partners'));
      const list = (r: BusinessRecord): Company[] => [{ record: r, classifications: [because('partners', 'p1')] }];
      await sync(s, 'partners', list(corroborated()));
      const { plan } = await sync(s, 'partners', list(dissolved()));
      expect(plan.held).toEqual([]);
      expect(plan.changes.map((c) => c.changes)).toEqual([[{ column: 'verification', before: 'Confirmed by register', after: 'Dissolved, per register' }]]);
      expect(s.values()[1]![col('verification')]).toBe('Dissolved, per register');
    });
  });

  it('shows both sides of a disagreement', () => {
    const c = company(1);
    const r = withObservation(c.record, 'legalName', site('n1b', 'Company One Ltd', { url: 'https://c1.example.test/' }));
    expect(buildRows('partners', [{ ...c, record: r }], NOW).rows[0]!.cells).toMatchObject({ legalName: 'Company 1 Example Ltd | Company One Ltd', verification: 'Sources disagree' });
  });

  it('does not place companies without identity, with the same key, or without their evidence', () => {
    const c = company(3);
    const same = { ...c, record: { ...c.record, id: 'copy' } };
    const reason = (list: Company[]) => buildRows('partners', list, NOW).unplaced.map((u) => u.reason);
    expect(reason([c, same])).toEqual(['same_key_as_another_record', 'same_key_as_another_record']);
    expect(reason([c, { ...same, classifications: [] }])).toEqual(['same_key_as_another_record']);
    expect(buildRows('partners', [c, same], NOW).rows).toEqual([]);
    expect(reason([{ ...c, classifications: [because('partners', 'elsewhere')] }])).toEqual(['evidence_not_in_record']);
    expect(reason([{ ...c, record: { ...c.record, fields: { products: c.record.fields.products } } }])).toEqual(['no_identity']);
    expect(buildRows('partners', [{ ...c, classifications: [because('partners', 'p3', { state: 'rejected' })] }], NOW)).toEqual({ rows: [], unplaced: [] });
  });
});

describe('the proposed diff', () => {
  const start = async (list: Company[]) => {
    const s = FakeSheet.of(headers('partners'));
    await sync(s, 'partners', list);
    return s;
  };

  it('finds moved rows and columns, and leaves the owner\'s columns alone', async () => {
    const list = [company(1), company(5), company(7)];
    const s = await start(list);
    const f = COLS - 1;
    s.rows[1]![f] = { value: 'Call in May' };
    s.rows[2]![f] = { value: '=TODAY()', formula: true };
    s.rows = [s.rows[0]!, s.rows[3]!, s.rows[2]!, s.rows[1]!].map((r) => Array.from({ length: COLS }, (_, i) => r[COLS - 1 - i] ?? { value: '' }));
    const { result } = await sync(s, 'partners', [withName(list[0]!, 'x1', 'Company Uno Ltd'), list[1]!, list[2]!]);
    expect(tally(result)).toEqual({ verified: 1 });
    const row = s.rows.find((r) => r[COLS - 1]!.value.endsWith('100001'))!;
    expect(row[COLS - 1 - col('legalName')]!.value).toBe('Company Uno Ltd');
    expect(row[0]!.value).toBe('Call in May');
    expect(s.rows[2]![0]).toEqual({ value: '=TODAY()', formula: true });
  });

  it('stops for a renamed or repeated header', async () => {
    const s = await start([company(1)]);
    s.rows[0]![col('legalName')] = { value: 'Firm' };
    s.rows[0]![COLS] = { value: 'website ' };
    const snap = await readSheet(s.ports().transport, 1, COLS + 1);
    expect(planSheet(binding(s, 'partners'), buildRows('partners', [company(1)], NOW), snap!, {})).toEqual({ ok: false, header: [{ column: 'Legal name', problem: 'missing' }, { column: 'Website', problem: 'duplicate' }] });
  });

  it('holds cells the owner changed and cells with a formula', async () => {
    const s = await start([company(1)]);
    s.rows[1]![col('legalName')] = { value: 'My own name' };
    s.rows[1]![col('products')] = { value: 'x', formula: true };
    const c = company(1);
    const plan = await preview(s, 'partners', [{ ...c, classifications: [because('partners', 'p1', { reason: 'New reason' })] }]);
    expect(plan.held.map((h) => h.kind)).toEqual(['edited_by_hand', 'formula']);
    expect(plan.changes[0]!.changes.map((x) => x.column)).toEqual(['reason']);
  });

  it('reports rows it does not know and rows that appear twice', async () => {
    const s = await start([company(1), company(5)]);
    s.rows.push([{ value: 'domain:unknown.example.test' }], structuredClone(s.rows[1]!));
    const plan = await preview(s, 'partners', [withName(company(1), 'x', 'Changed Ltd'), company(5)]);
    expect(plan.changes).toEqual([]);
    expect(plan.held).toMatchObject([{ kind: 'duplicate_rows', count: 2 }, { kind: 'unmatched_row', key: 'domain:unknown.example.test' }]);
  });

  it('gives a provisional row its registration as a separate change', async () => {
    const c = company(3);
    const s = await start([c]);
    expect(keys(s)).toEqual(['domain:c3.example.test']);
    const known = { ...c, record: withObservation(c.record, 'registration', site('r3', REG_A, { url: 'https://c3.example.test/imprint' })) };
    const { plan, result } = await sync(s, 'partners', [known]);
    expect(plan.changes).toMatchObject([{ kind: 'rekey', key: 'domain:c3.example.test' }]);
    expect(tally(result)).toEqual({ verified: 1 });
    expect(keys(s)).toEqual(['reg:XA|example-registry-a|0012345']);
    expect(Object.keys(s.written)).toEqual(keys(s));
    // Its history moved along: a later change is ours to write, not an owner's edit.
    expect((await preview(s, 'partners', [withName(known, 'x3', 'Renamed Ltd')])).held).toEqual([]);
  });

  it('does not guess when two companies share the domain of a provisional row', async () => {
    const c = company(3);
    const s = await start([c]);
    const at = { url: 'https://c3.example.test/imprint' };
    const two = ['1', '2'].map((n) => ({ ...c, record: { ...withObservation(c.record, 'registration', site(`r${n}`, { ...REG_A, number: `77${n}` }, at)), id: `sub-${n}` } }));
    const plan = await preview(s, 'partners', two);
    expect(plan.changes).toEqual([]);
    expect(plan.held.map((h) => h.kind)).toEqual(['provisional_row_ambiguous', 'provisional_row_ambiguous']);
    // Without the provisional row both are placed, although they share a domain.
    expect((await preview(FakeSheet.of(headers('partners')), 'partners', two)).changes).toHaveLength(2);
  });

  it('does not rewrite a row when only the source date moved on', async () => {
    const c = company(1);
    const s = await start([c]);
    const later = structuredClone(c);
    later.record.fields.products![0]!.observedAt = NOW - DAY;
    expect(await preview(s, 'partners', [later])).toMatchObject({ changes: [], dateOnly: 1 });
  });

  it('exports without live formulas', async () => {
    const c = company(1);
    const plan = await preview(FakeSheet.of(headers('partners')), 'partners', [{ ...c, classifications: [because('partners', 'p1', { reason: '=HYPERLINK("https://x.example.test")' })] }]);
    expect(planToCsv(plan)).toContain(`"'=HYPERLINK(`);
  });
});

describe('writing', () => {
  it('writes only to the approved account, spreadsheet, worksheet, plan and rows', async () => {
    const list = [company(1), company(5)];
    const s = FakeSheet.of(headers('partners'));
    const plan = await preview(s, 'partners', list);
    const ok = await approve(plan);
    const refuse = async (a: typeof ok, ports = s.ports(), p = plan) => {
      const r = await applyPlan(p, a, COLS, ports);
      return r.ok ? 'written' : r.error;
    };
    expect(await refuse({ ...ok, binding: { ...ok.binding, sheetId: 8 } })).toBe('wrong_destination');
    expect(await refuse({ ...ok, binding: { ...ok.binding, view: 'competitors' } })).toBe('wrong_destination');
    expect(await refuse(ok, s.ports({ spreadsheetId: 'another' }))).toBe('wrong_destination');
    expect(await refuse(ok, { ...s.ports(), transport: { ...s.ports().transport, sheetId: 8 } })).toBe('wrong_destination');
    expect(await refuse(ok, s.ports({ accountId: async () => 'gacct-other' }))).toBe('wrong_account');
    expect(await refuse(ok, s.ports({ accountId: async () => undefined }))).toBe('wrong_account');
    expect(await refuse({ ...ok, changeIds: ['add:reg:other'] })).toBe('unknown_change');
    expect(await refuse(ok, s.ports(), { ...plan, changes: plan.changes.slice(1) })).toBe('plan_changed');
    expect(s.writes).toBe(0);
    await applyPlan(plan, await approve(plan, [plan.changes[1]!.id]), COLS, s.ports());
    expect(keys(s)).toEqual([plan.changes[1]!.key]);
  });

  it('skips a row that changed after the preview, and finds one that moved', async () => {
    const s = FakeSheet.of(headers('partners'));
    const list = [company(1), company(5), company(7)];
    await sync(s, 'partners', list);
    const plan = await preview(s, 'partners', list.map((c, i) => withName(c, `z${i}`, `Changed ${i} Ltd`)));
    s.rows[1]![col('legalName')] = { value: 'Edited meanwhile' };
    s.rows = [s.rows[0]!, s.rows[3]!, s.rows[1]!, s.rows[2]!];
    expect(tally(await applyPlan(plan, await approve(plan), COLS, s.ports()))).toEqual({ changed_since_preview: 1, verified: 2 });
    expect(s.values().slice(1).map((r) => r[col('legalName')])).toEqual(['Changed 2 Ltd', 'Edited meanwhile', 'Changed 1 Ltd']);
  });

  it('does not add a company that somebody else added meanwhile', async () => {
    const s = FakeSheet.of(headers('partners'));
    const plan = await preview(s, 'partners', [company(1)]);
    s.rows.push([{ value: plan.changes[0]!.key }]);
    expect(tally(await applyPlan(plan, await approve(plan), COLS, s.ports()))).toEqual({ changed_since_preview: 1 });
    expect(s.writes).toBe(0);
  });

  it('refuses a header that changed after the preview', async () => {
    const s = FakeSheet.of(headers('partners'));
    const plan = await preview(s, 'partners', [company(1)]);
    s.rows[0]![0] = { value: 'Key' };
    expect(await applyPlan(plan, await approve(plan), COLS, s.ports())).toMatchObject({ ok: false, error: 'header_changed' });
  });

  it('waits for a write without an answer, which may still arrive', async () => {
    const s = FakeSheet.of(headers('partners'));
    let late = () => {};
    s.onWrite = (land) => {
      late = land;
      throw new Error('timeout');
    };
    const { result } = await sync(s, 'partners', [company(1)]);
    expect(result).toMatchObject({ stopped: 'write_failed' });
    expect(tally(result)).toEqual({ uncertain: 1 });
    expect((await sync(s, 'partners', [company(1)])).result).toEqual({ ok: false, error: 'pending_intent' });
    late();
    const r = await reconcile(COLS, s.ports());
    expect(r?.ok && Object.values(r.results)).toEqual(['verified']);
    expect((await sync(s, 'partners', [company(1)])).plan.changes).toEqual([]);
    expect(s.writes).toBe(1);
  });

  it('allows a new attempt once a lost write can no longer arrive', async () => {
    const s = FakeSheet.of(headers('partners'));
    s.onWrite = () => { throw new Error('timeout'); };
    await sync(s, 'partners', [company(1)]);
    await reconcile(COLS, s.ports());
    expect(s.intent).toBeDefined();
    s.clock += SHEET_LIMITS.lateWriteMs;
    const r = await reconcile(COLS, s.ports());
    expect(r?.ok && Object.values(r.results)).toEqual(['not_applied']);
    expect(tally((await sync(s, 'partners', [company(1)])).result)).toEqual({ verified: 1 });
  });

  it('knows at once that a refused write did nothing', async () => {
    const s = FakeSheet.of(headers('partners'));
    s.onWrite = () => { throw new AgentError('PERMISSION_REQUIRED', 'no', false, { status: 403 }); };
    const { result } = await sync(s, 'partners', [company(1)]);
    expect(tally(result)).toEqual({ not_applied: 1 });
    expect(s.intent).toBeUndefined();
  });

  it('stops between batches when cancelled or when the account changes', async () => {
    const list = hundred();
    const c = new AbortController();
    const s = FakeSheet.of(headers('partners'));
    s.onWrite = (land) => (land(), c.abort());
    const cancelled = await sync(s, 'partners', list, s.ports({ signal: c.signal }));
    expect(cancelled.result).toMatchObject({ stopped: 'cancelled' });
    expect(tally(cancelled.result)).toEqual({ verified: 50, not_attempted: 10 });
    const t = FakeSheet.of(headers('partners'));
    t.onWrite = (land) => (land(), void (t.account = 'gacct-other'));
    expect((await sync(t, 'partners', list)).result).toMatchObject({ stopped: 'account_changed' });
    expect(t.writes).toBe(1);
  });

  it('refuses a sheet that is too large to read whole', async () => {
    const s = FakeSheet.of(headers('partners'), Array.from({ length: SHEET_LIMITS.rows + 1 }, (_, i) => [`domain:x${i}.example.test`]));
    expect(await readSheet(s.ports().transport, 1, COLS)).toBeUndefined();
  });
});

describe('changes since the last look', () => {
  const base = company(2).record;
  const at = { url: 'https://c2.example.test/imprint' };
  it('reports another value and other support, with the earlier evidence', () => {
    const renamed = { ...base, fields: { ...base.fields, products: [site('p9', 'Switch 9', at)] } };
    expect(detectChanges(base, renamed, NOW, NOW)).toEqual([expect.objectContaining({ field: 'products', kind: 'value', before: { status: 'self_reported', values: ['Router 2'], observationIds: ['p2'] } })]);
    const alone = company(1).record;
    const reg = alone.fields.registration![0]!.value as typeof REG_A;
    expect(detectChanges(alone, withObservation(alone, 'legalName', registry('new', 'Company 1 Example Ltd', reg)), NOW, NOW)).toMatchObject([{ field: 'legalName', kind: 'support', after: { status: 'registry_corroborated' } }]);
  });
  it('ignores a repeated value, another spelling and ageing', () => {
    const again = withObservation(base, 'legalName', site('n2b', 'COMPANY 2 EXAMPLE LTD.', at));
    expect(detectChanges(base, again, NOW, NOW)).toEqual([]);
    expect(detectChanges(company(1).record, company(1).record, NOW, NOW + 400 * DAY)).toEqual([]);
  });
  it('lists evidence that needs a new look', () => {
    expect(sourcesToRefresh(base, NOW)).toEqual([]);
    expect(sourcesToRefresh(base, NOW + 100 * DAY).map((x) => x.field)).toEqual(['legalName', 'registration']);
    expect(sourcesToRefresh(base, NOW + 200 * DAY).map((x) => x.field)).toEqual(expect.arrayContaining(['officialDomain', 'products']));
  });
});
