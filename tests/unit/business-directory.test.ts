import { expect, it } from 'vitest';
import { BusinessWorkbench } from '../../src/business/workbench';
import { BusinessDirectory } from '../../src/business/sheets/directory';
import { headersOf, MANAGED, MANUAL_HEADERS } from '../../src/business/sheets/views';
import { FakeSheet } from '../fixtures/business/sheet';
import type { ApplyPorts } from '../../src/business/sheets/apply';

const NOW = Date.parse('2027-01-01T10:00:00Z');
const BOOK = 'synthetic-business-book-00001';
const LEGAL = 'https://orbit-example.test/mentions-legales';
const PRODUCTS = 'https://orbit-example.test/products';
const terms = { products: ['Warehouse Scheduling'], markets: ['FR'], industries: ['Logistics Software'], partnerCapabilities: ['Freight Visibility'] };
const headers = (view: 'partners' | 'competitors') => [...MANAGED.map((key) => headersOf(view)[key]), ...MANUAL_HEADERS];

async function fixture() {
  let saved: Record<string, unknown> = {};
  let sequence = 0;
  let now = NOW;
  let account = 'account-a';
  let outage = false;
  const area = { async get() { return structuredClone(saved); }, async set(value: Record<string, unknown>) { saved = { ...saved, ...structuredClone(value) }; } };
  const workbench = new BusinessWorkbench({ area, now: () => now, newId: (prefix) => `${prefix}-${++sequence}`, capture: async (_id, url) => ({ status: 'ready', page: { url, title: 'Orbit', lines: url === LEGAL ? [{ text: 'Company: Orbit Example Systems SAS' }, { text: 'SIREN : 552 100 554' }, { text: 'Industry: Logistics Software' }, { text: 'We operate in France.' }] : [{ heading: 1, text: 'Products' }, { heading: 2, text: 'Warehouse Scheduling' }, { heading: 2, text: 'Freight Visibility' }], links: [], jsonLd: [], truncated: false } }) });
  const venture = await workbench.createVenture('Synthetic venture');
  const company = await workbench.addCompany(venture, { name: 'Orbit Example Systems SAS', address: 'https://orbit-example.test/', country: 'FR', approved: true });
  await workbench.capture(venture, company, { tabId: 7, url: LEGAL });
  await workbench.capture(venture, company, { tabId: 7, url: PRODUCTS });
  const partners = FakeSheet.of(headers('partners'), [], 5);
  const competitors = FakeSheet.of(headers('competitors'), [], 6);
  const sheets = [partners, competitors];
  const create = () => new BusinessDirectory({
    area, workbench, now: () => now, newId: () => `write-${++sequence}`,
    account: async () => account,
    workbook: async (expected, id) => {
      if (outage || id !== BOOK || expected !== account) throw new Error('Unavailable');
      return sheets.map((s) => ({ sheetId: s.sheetId, title: s.sheetId === 5 ? 'Partners' : 'Competitors', rowCount: 1000, columnCount: 26 }));
    },
    transport: (_account, ref) => {
      const sheet = sheets.find((s) => s.sheetId === ref.sheetId)!;
      const transport = sheet.ports().transport;
      return { ...transport, async writeValues(cells) {
        const state = saved.businessDirectories as { ventures: Record<string, { targets: Record<string, { pending?: Awaited<ReturnType<ApplyPorts['pendingIntent']>> }> }> };
        sheet.intent = state.ventures[venture]!.targets[ref.sheetId === 5 ? 'partners' : 'competitors']!.pending;
        return transport.writeValues(cells);
      } };
    },
  });
  const directory = create();
  await directory.brief(venture, terms);
  const seeded = await directory.view(venture);
  const proposals = seeded.companies[0]!.proposals;
  return { workbench, venture, company, partners, competitors, directory, proposals, create, setOutage: (v: boolean) => { outage = v; }, setAccount: (id: string) => { account = id; }, advance: (delta: number) => { now += delta; } };
}

const link = (gid: number) => `https://docs.google.com/spreadsheets/d/${BOOK}/edit#gid=${gid}`;

it('separates venture hypotheses, owner review, and exact two-tab export', async () => {
  const { directory, workbench, venture, company, proposals, partners, competitors } = await fixture();
  expect(proposals.map(({ kind, confidence }) => [kind, confidence])).toEqual([['direct_competitor', 'medium'], ['complementary_partner', 'medium']]);
  await directory.link(venture, 'partners', link(5));
  await directory.link(venture, 'competitors', link(6));
  expect((await directory.preview(venture, 'partners')).changes).toHaveLength(0);
  expect(partners.writes + competitors.writes).toBe(0);
  const extra = await workbench.createVenture('Other venture');
  await expect(directory.link(extra, 'partners', link(5))).rejects.toThrow('already belongs');
  await expect(directory.decide(extra, company, proposals[0]!.digest, 'confirmed')).rejects.toThrow('Choose a company');
  for (const proposal of proposals) {
    await directory.decide(venture, company, proposal.digest, 'confirmed');
    const preview = await directory.preview(venture, proposal.view);
    expect(preview.changes).toHaveLength(1);
    await expect(directory.apply(venture, proposal.view, 'stale-hash')).rejects.toThrow('exact preview');
    expect(await directory.apply(venture, proposal.view, preview.hash)).toMatchObject({ ok: true, results: { 'add:reg:FR|fr-sirene|552100554': 'verified' } });
    expect((await directory.preview(venture, proposal.view)).changes).toHaveLength(0);
  }
  expect(partners.writes).toBe(1);
  expect(competitors.writes).toBe(1);
  const exported = JSON.stringify([partners.values(), competitors.values()]);
  expect(exported).not.toContain('local-owner');
  expect(exported).not.toContain('individual');
  expect(exported).not.toContain('Confirmed by register');
});

it('records intent, blocks account changes and recovers a landed write without resending after restart', async () => {
  const { directory, venture, company, proposals, competitors, create, setOutage, setAccount } = await fixture();
  await directory.link(venture, 'competitors', link(6));
  await directory.decide(venture, company, proposals[0]!.digest, 'confirmed');
  const preview = await directory.preview(venture, 'competitors');
  competitors.onWrite = (land) => { land(); setOutage(true); throw new Error('socket disconnected'); };
  expect(await directory.apply(venture, 'competitors', preview.hash)).toMatchObject({ ok: true, stopped: 'read_back_failed' });
  const restarted = create();
  expect((await restarted.view(venture)).targets.competitors?.pending).toBe(true);
  await expect(restarted.unlink(venture, 'competitors')).rejects.toThrow('Reconcile');
  await expect(restarted.preview(venture, 'competitors')).rejects.toThrow('previous write');
  setOutage(false);
  setAccount('account-b');
  await expect(restarted.reconcile(venture, 'competitors')).rejects.toThrow('Reconnect');
  setAccount('account-a');
  expect(await restarted.reconcile(venture, 'competitors')).toMatchObject({ ok: true, results: { 'add:reg:FR|fr-sirene|552100554': 'verified' } });
  expect((await restarted.preview(venture, 'competitors')).changes).toHaveLength(0);
  expect(competitors.writes).toBe(1);
});

it('finds an existing company after a blank chunk and keeps manual cells and formulas', async () => {
  const { directory, venture, company, proposals, competitors } = await fixture();
  await directory.link(venture, 'competitors', link(6));
  await directory.decide(venture, company, proposals[0]!.digest, 'confirmed');
  competitors.rows[650] = [{ value: 'reg:FR|fr-sirene|552100554' }, { value: 'Manual formula name', formula: true }];
  competitors.rows[650]![14] = { value: 'keep manual follow-up' };
  for (let i = 1; i < 650; i++) competitors.rows[i] = [];
  const preview = await directory.preview(venture, 'competitors');
  expect(preview.changes).toEqual([expect.objectContaining({ kind: 'update' })]);
  expect(preview.held).toContainEqual({ kind: 'formula', key: 'reg:FR|fr-sirene|552100554', column: 'legalName' });
  await directory.apply(venture, 'competitors', preview.hash);
  expect(competitors.rows[650]![1]).toEqual({ value: 'Manual formula name', formula: true });
  expect(competitors.rows[650]![14]?.value).toBe('keep manual follow-up');
  expect(competitors.values().flat().filter((v) => v === 'reg:FR|fr-sirene|552100554')).toHaveLength(1);
});

it('invalidates a reviewed classification when evidence expires', async () => {
  const { directory, venture, company, proposals, advance } = await fixture();
  expect(proposals).toHaveLength(2);
  await directory.decide(venture, company, proposals[0]!.digest, 'confirmed');
  advance(181 * 86_400_000);
  const view = await directory.view(venture);
  expect(view.companies[0]!.proposals).toEqual([]);
  expect(view.companies[0]!.refresh.map((r) => r.field)).toContain('products');
});
