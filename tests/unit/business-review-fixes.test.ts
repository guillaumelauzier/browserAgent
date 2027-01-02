/** Regressions from the review of #506: long use, interrupted writes and deletion. Synthetic companies only. */
import { describe, expect, it } from 'vitest';
import { detectChanges } from '../../src/business/sheets/changes';
import { BusinessDirectory } from '../../src/business/sheets/directory';
import { headersOf, MANAGED, MANUAL_HEADERS } from '../../src/business/sheets/views';
import type { Observation } from '../../src/business/types';
import { BUSINESS_LIMITS } from '../../src/business/validate';
import { BusinessWorkbench } from '../../src/business/workbench';
import { FakeSheet } from '../fixtures/business/sheet';

const ROOT = 'https://orbit-example.test/';
const LEGAL = `${ROOT}mentions-legales`;
const PRODUCTS = `${ROOT}products`;
const BOOK = 'synthetic-business-book-00001';
const DAY = 86_400_000;
type Line = { text: string; heading?: number };
const products = (...names: string[]): Line[] => [{ heading: 1, text: 'Products' }, ...names.map((text) => ({ heading: 2, text }))];
const letters = 'abcdefghijklmnopqrstuvwxyz';
const catalogue = (n: number, word = 'Module') => Array.from({ length: n }, (_, i) => `${word} ${letters[i % 26]}${letters[Math.floor(i / 26)]} Planner`);
const BRIEF = { products: ['Warehouse Scheduling'], markets: ['FR'], industries: [], partnerCapabilities: [] };

async function setup() {
  let saved: Record<string, unknown> = {};
  let n = 0;
  let now = Date.parse('2027-01-01T10:00:00Z');
  let reachable = true;
  const area = { async get() { return structuredClone(saved); }, async set(v: Record<string, unknown>) { saved = { ...saved, ...structuredClone(v) }; } };
  const pages: Record<string, Line[]> = {
    [ROOT]: [{ heading: 1, text: 'Welcome to Orbit' }, { text: 'Scheduling for warehouses.' }],
    [LEGAL]: [{ text: 'Company: Orbit Example Systems SAS' }, { text: 'SIREN : 552 100 554' }, { text: 'Industry: Logistics Software' }, { text: 'We operate in France.' }],
    [PRODUCTS]: products('Warehouse Scheduling', 'Freight Visibility'),
  };
  const workbench = new BusinessWorkbench({ area, now: () => now, newId: (p) => `${p}-${++n}`, capture: async (_id, url) => ({ status: 'ready', page: { url, title: 'Orbit', lines: pages[url]!, links: [], jsonLd: [], truncated: false } }) });
  const venture = await workbench.createVenture('Synthetic venture');
  const company = await workbench.addCompany(venture, { name: 'Orbit Example Systems SAS', address: ROOT, country: 'FR', approved: true });
  const sheet = FakeSheet.of([...MANAGED.map((k) => headersOf('competitors')[k]), ...MANUAL_HEADERS], [], 6);
  const create = () => new BusinessDirectory({
    area, workbench, now: () => now, newId: () => `write-${++n}`, account: async () => 'account-a',
    workbook: async () => (reachable ? [{ sheetId: 6, title: 'Competitors', rowCount: 1000, columnCount: 26 }] : []),
    transport: () => { const t = sheet.ports().transport; return { ...t, writeValues: async (cells) => { sheet.intent = {} as never; return t.writeValues(cells); } }; },
  });
  const directory = create();
  const read = (url: string, refresh = false) => workbench.capture(venture, company, { tabId: 1, url, refresh });
  const record = async () => (await workbench.view(venture, company)).company.record;
  const proposals = async () => (await directory.view(venture)).companies[0]!.proposals;
  const ready = async () => {
    await read(LEGAL);
    await read(PRODUCTS);
    await directory.brief(venture, BRIEF);
    await directory.link(venture, 'competitors', `https://docs.google.com/spreadsheets/d/${BOOK}/edit#gid=6`);
    await directory.decide(venture, company, (await proposals())[0]!.digest, 'confirmed');
  };
  return { workbench, directory, create, venture, company, sheet, pages, read, record, proposals, ready, stored: () => saved, now: () => now, advance: (ms: number) => { now += ms; }, setReachable: (v: boolean) => { reachable = v; } };
}
const live = (list: readonly Observation[] = []) => list.filter((o) => o.supersededAt === undefined);
const names = (list: readonly Observation[] = []) => live(list).map((o) => o.value).sort();

describe('refreshing a company for years', () => {
  it('keeps storing what the page says now, and a bounded history', async () => {
    const f = await setup();
    f.pages[PRODUCTS] = products(...catalogue(40));
    await f.read(LEGAL);
    await f.read(PRODUCTS);
    for (let i = 0; i < 60; i++) {
      f.advance(7 * DAY);
      await f.read(LEGAL, true);
      expect((await f.read(PRODUCTS, true)).added).toBe(40);
    }
    f.advance(DAY);
    f.pages[PRODUCTS] = products('Brand New Thing');
    await f.read(PRODUCTS, true);
    const list = (await f.record()).fields.products!;
    expect(names(list)).toEqual(['Brand New Thing']);
    expect(list.length).toBeLessThan(BUSINESS_LIMITS.observationsPerField);
    // The first date a value was seen is still known.
    expect(Math.min(...list.map((o) => o.observedAt))).toBe(Date.parse('2027-01-01T10:00:00Z'));
  }, 20_000);

  it('reports only a real change, whatever happened in between', async () => {
    const f = await setup();
    await f.read(LEGAL);
    await f.read(PRODUCTS);
    for (let i = 0; i < 12; i++) { f.advance(3 * DAY); await f.read(LEGAL, true); await f.read(PRODUCTS, true); }
    let r = await f.record();
    for (let back = 0; back < 36; back++) expect(detectChanges(r, r, f.now() - back * DAY, f.now())).toEqual([]);
    f.advance(DAY);
    f.pages[PRODUCTS] = products('Warehouse Scheduling');
    await f.read(PRODUCTS, true);
    r = await f.record();
    expect(detectChanges(r, r, f.now() - 30 * DAY, f.now())).toEqual([expect.objectContaining({ field: 'products', kind: 'value' })]);
  });

  it('holds for random pages and pauses: stored live claims always equal the last complete reading', async () => {
    let seed = 20270102;
    const random = (n: number) => { seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0; return (seed >>> 8) % n; };
    const pool = catalogue(40, 'Suite');
    const f = await setup();
    await f.read(LEGAL);
    for (let step = 0; step < 60; step++) {
      f.advance((1 + random(240)) * DAY / 4);
      await f.read(LEGAL, true);
      const shown = pool.filter(() => random(3) > 0);
      f.pages[PRODUCTS] = products(...shown);
      await f.read(PRODUCTS, true);
      const { fields } = await f.record();
      expect(names(fields.products)).toEqual([...shown].sort());
      for (const list of Object.values(fields) as Observation[][]) {
        expect(list.length).toBeLessThanOrEqual(BUSINESS_LIMITS.observationsPerField);
        expect(new Set(list.map((o) => o.id)).size).toBe(list.length);
        for (const o of list) expect(o.supersededAt ?? Infinity).toBeGreaterThan(o.observedAt);
      }
    }
  }, 20_000);

  it('says so when a page really does not fit, and changes nothing', async () => {
    const f = await setup();
    f.pages[PRODUCTS] = products(...catalogue(150));
    await f.read(LEGAL);
    await f.read(PRODUCTS);
    const before = structuredClone(f.stored());
    f.advance(DAY);
    f.pages[PRODUCTS] = products(...catalogue(150, 'Other'));
    await expect(f.read(PRODUCTS, true)).rejects.toThrow('evidence limit');
    expect(f.stored()).toEqual(before);
  });

  it('accepts any order of reading', async () => {
    const f = await setup();
    for (const url of [ROOT, LEGAL, PRODUCTS]) await f.read(url);
    expect((await f.workbench.view(f.venture, f.company)).company.identity).toEqual({ status: 'consistent', reasons: [] });
    await f.directory.brief(f.venture, BRIEF);
    expect(await f.proposals()).toHaveLength(1);
  });
});

describe('classification decisions', () => {
  it('survive a change of the brief that does not concern them, and not one that does', async () => {
    const f = await setup();
    await f.ready();
    const state = async () => (await f.proposals()).find((p) => p.view === 'competitors')!.state;
    await f.directory.brief(f.venture, { ...BRIEF, partnerCapabilities: ['Freight Visibility'] });
    expect(await state()).toBe('confirmed');
    await f.directory.brief(f.venture, { ...BRIEF, products: ['Warehouse Scheduling', 'Route Planning'] });
    expect(await state()).toBe('proposed');
  });

  it('never run out, and a decision that applies is never the one dropped', async () => {
    const f = await setup();
    await f.ready();
    const first = (await f.proposals())[0]!.digest;
    for (let i = 0; i < 520; i++) {
      await f.directory.brief(f.venture, { ...BRIEF, partnerCapabilities: ['Freight Visibility'], industries: [`Industry ${letters[i % 26]}${letters[Math.floor(i / 26)]}`] });
      const p = (await f.proposals()).find((x) => x.view === 'partners')!;
      await f.directory.decide(f.venture, f.company, p.digest, i % 2 ? 'confirmed' : 'rejected');
    }
    const last = (await f.proposals()).find((x) => x.view === 'partners')!;
    expect(last.state).toBe('confirmed');
    for (let i = 0; i < 20; i++) await f.directory.decide(f.venture, f.company, last.digest, i % 2 ? 'confirmed' : 'rejected');
    const kept = (f.stored().businessDirectories as { ventures: Record<string, { decisions: { digest: string }[] }> }).ventures[f.venture]!.decisions;
    expect(kept.length).toBeLessThanOrEqual(500);
    expect(kept.filter((d) => d.digest === last.digest)).toHaveLength(1);
    expect(kept.some((d) => d.digest === first)).toBe(false);
  });
});

describe('a write that cannot be read back', () => {
  const interrupted = async (land: boolean) => {
    const f = await setup();
    await f.ready();
    const { hash } = await f.directory.preview(f.venture, 'competitors');
    f.sheet.onWrite = (arrive) => { if (land) arrive(); f.setReachable(false); throw new Error('socket'); };
    expect(await f.directory.apply(f.venture, 'competitors', hash)).toMatchObject({ stopped: 'read_back_failed' });
    return f;
  };

  it('can be given up after the worksheet is gone: nothing is sent and nothing counts as written', async () => {
    const f = await interrupted(false);
    await expect(f.directory.giveUp(f.venture, 'competitors', true)).rejects.toThrow('may still arrive');
    f.advance(10 * 60_000);
    await expect(f.directory.giveUp(f.venture, 'competitors', false)).rejects.toThrow('may stay unknown');
    await expect(f.directory.removeVenture(f.venture, () => f.workbench.remove(f.venture))).rejects.toThrow('Reconcile');
    const again = f.create();
    expect(await again.giveUp(f.venture, 'competitors', true)).toEqual({ results: null });
    const view = await again.view(f.venture);
    expect(view.targets.competitors).toBeUndefined();
    expect(view.givenUp).toEqual([{ view: 'competitors', sheetId: 6, at: f.now(), rows: 1 }]);
    expect(f.sheet.writes).toBe(1);
    await again.removeVenture(f.venture, () => f.workbench.remove(f.venture));
    expect(JSON.stringify(f.stored())).not.toContain('Orbit');
  });

  it('is read instead when the worksheet is there after all', async () => {
    const f = await interrupted(true);
    f.advance(10 * 60_000);
    f.setReachable(true);
    expect(await f.directory.giveUp(f.venture, 'competitors', true)).toEqual({ results: { 'add:reg:FR|fr-sirene|552100554': 'verified' } });
    const view = await f.directory.view(f.venture);
    expect(view.targets.competitors).toEqual({ sheetId: 6, pending: false });
    expect(view.givenUp).toEqual([]);
  });

  it('never makes a second row after the same worksheet is linked again', async () => {
    const f = await interrupted(true);
    f.advance(10 * 60_000);
    await f.directory.giveUp(f.venture, 'competitors', true);
    f.setReachable(true);
    await f.directory.link(f.venture, 'competitors', `https://docs.google.com/spreadsheets/d/${BOOK}/edit#gid=6`);
    expect((await f.directory.preview(f.venture, 'competitors')).changes).toEqual([]);
    expect(f.sheet.writes).toBe(1);
  });
});

it('deletes a company with the cells kept about it, but not while a write about it is open', async () => {
  const f = await setup();
  await f.ready();
  await f.directory.apply(f.venture, 'competitors', (await f.directory.preview(f.venture, 'competitors')).hash);
  expect(JSON.stringify(f.stored().businessDirectories)).toContain('Orbit Example');
  await f.directory.removeCompany(f.venture, f.company, () => f.workbench.remove(f.venture, f.company));
  expect(JSON.stringify(f.stored())).not.toContain('Orbit');

  const g = await setup();
  await g.ready();
  const { hash } = await g.directory.preview(g.venture, 'competitors');
  g.sheet.onWrite = () => { g.setReachable(false); throw new Error('socket'); };
  await g.directory.apply(g.venture, 'competitors', hash);
  await expect(g.directory.removeCompany(g.venture, g.company, () => g.workbench.remove(g.venture, g.company))).rejects.toThrow('Reconcile');
  expect((await g.workbench.get(g.venture)).companies).toHaveLength(1);
});
