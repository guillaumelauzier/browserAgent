import type { APIRequestContext, BrowserContext, Page } from '@playwright/test';
import type { BusinessResponseMap } from '../../src/shared/types/businessMessages';
import type { Envelope } from '../../src/shared/types/messages';
import { expect, FIXTURE, test } from './fixtures';

/**
 * RUN-02 (#373): worksheet writes started from the Business page of the
 * installed extension, with its worker stopped while one is unanswered.
 *
 * Synthetic company and a mock Google, so this is not live certification.
 * Headers and expected cells are typed out by hand.
 */
const SHEET = 'synthetic-business-restart-0001';
const PUBLIC = '/business-synthetic/orbit-example.test/';
const KEY = 'reg:FR|fr-sirene|552100554';
const COMPANY = [KEY, 'Orbit Example Systems SAS', 'FR', 'FR fr-sirene 552100554', 'orbit-example.test', 'Warehouse Scheduling | Freight Visibility', 'Unknown: company statement only', 'Confirmed by reviewer'];
const SOURCE = ['low', 'https://orbit-example.test/produits.html', expect.stringMatching(/^20\d\d-\d\d-\d\d$/)];
const header = (status: string, how: string) => ['Company key', 'Legal name', 'Country', 'Registration', 'Website', 'Products', 'Verification', status, how, 'Product overlap', 'Confidence', 'Source', 'Source date', 'Reviewer status', 'Follow-up'];
const VIEWS = {
  partners: {
    sheetId: 5, header: header('Partner status', 'Partner opportunity'),
    row: [...COMPANY, 'Observed capabilities: Freight Visibility. Shared markets need evidence.', 'Freight Visibility', ...SOURCE],
  },
  competitors: {
    sheetId: 6, header: header('Competitor status', 'How they compete'),
    row: [...COMPANY, 'Observed product overlap: Warehouse Scheduling. Shared markets need evidence.', 'Warehouse Scheduling', ...SOURCE],
  },
} as const;
type View = keyof typeof VIEWS;
type Send = <T>(msg: Record<string, unknown>) => Promise<Envelope<T>>;

async function ask<T>(send: Send, msg: Record<string, unknown>): Promise<T> {
  const r = await send<T>(msg);
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
}

/** Ends the extension's worker as Chrome does; the next message starts a new one. */
async function stopWorker(context: BrowserContext, panel: Page): Promise<void> {
  const cdp = await context.newCDPSession(panel);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();
}

const writesNow = async (request: APIRequestContext): Promise<{ held: number; cells: Record<string, number> }> => (await request.get(`${FIXTURE}/mock-google/writes`)).json();
const rowsNow = async (request: APIRequestContext): Promise<Record<string, string[][]>> => {
  const book = (await (await request.get(`${FIXTURE}/mock-google/state`)).json())[SHEET] as { sheets: { title: string; values: string[][] }[] };
  return Object.fromEntries(book.sheets.map((s) => [s.title, s.values]));
};

/** A venture with one company, read from two synthetic pages, both classifications confirmed and both worksheets linked. */
async function prepare(send: Send, request: APIRequestContext, openFixture: (path: string) => Promise<{ page: Page; tabId: number }>): Promise<string> {
  await request.post(`${FIXTURE}/mock-google/reset`, { data: { [SHEET]: { title: 'Synthetic directory book', sheets: Object.entries(VIEWS).map(([title, v]) => ({ sheetId: v.sheetId, title, values: [v.header] })) } } });
  await ask(send, { type: 'googleConnect' });
  const ventureId = await ask<string>(send, { type: 'businessCreateVenture', name: 'Synthetic directory' });
  const companyId = await ask<string>(send, { type: 'businessAddCompany', ventureId, input: { name: 'Orbit Example Systems SAS', address: 'https://orbit-example.test/', country: 'FR', approved: true } });
  for (const path of ['mentions-legales.html', 'produits.html']) {
    const { page, tabId } = await openFixture(PUBLIC + path);
    await ask(send, { type: 'businessCapture', ventureId, companyId, input: { tabId, url: page.url() } });
  }
  await ask(send, { type: 'businessBrief', ventureId, input: { products: ['Warehouse Scheduling'], markets: [], industries: [], partnerCapabilities: ['Freight Visibility'], businessModels: [] } });
  const market = await ask<BusinessResponseMap['businessMarket']>(send, { type: 'businessMarket', ventureId });
  for (const { digest } of market.companies[0]!.proposals) await ask(send, { type: 'businessMarketDecision', ventureId, companyId, digest, verdict: 'confirmed' });
  for (const [view, v] of Object.entries(VIEWS)) await ask(send, { type: 'businessConnectDirectory', ventureId, view, url: `https://docs.google.com/spreadsheets/d/${SHEET}/edit#gid=${v.sheetId}` });
  return ventureId;
}

async function approveAndWrite(panel: Page): Promise<void> {
  await panel.getByRole('button', { name: 'Preview worksheet changes' }).click();
  await expect(panel.getByTestId('directory-preview')).toContainText('1 proposed rows');
  await panel.getByText('Send these exact changes to this worksheet.', { exact: true }).click();
  await panel.getByRole('button', { name: 'Write and verify directory' }).click();
}

for (const view of Object.keys(VIEWS) as View[]) {
  for (const applied of [true, false]) {
    test(`Business: worker stopped during a ${view} write that was ${applied ? 'applied' : 'lost'}`, async ({ context, panel, send, openFixture, request }) => {
      const ventureId = await prepare(send, request, openFixture);
      const { header: head, row } = VIEWS[view];
      const other: View = view === 'partners' ? 'competitors' : 'partners';
      await panel.bringToFront();
      await panel.getByRole('tab', { name: 'Business', exact: true }).click();
      await panel.getByLabel('Venture', { exact: true }).selectOption(ventureId);
      await panel.getByLabel('Directory view').selectOption(view);

      await request.post(`${FIXTURE}/mock-google/hold-next`, { data: { kind: 'project', applied } });
      await approveAndWrite(panel);
      await expect.poll(async () => (await writesNow(request)).held).toBe(1);
      const sent = (await writesNow(request)).cells;
      expect(Object.keys(sent)).toHaveLength(applied ? row.length : 0);
      await stopWorker(context, panel);

      // The open page offers the check and nothing else; nothing was sent again.
      const check = panel.getByRole('button', { name: 'Reconcile by readback' });
      await expect(check).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Preview worksheet changes' })).toHaveCount(0);
      await expect(panel.getByRole('button', { name: 'Unlink worksheet' })).toHaveCount(0);
      expect((await writesNow(request)).cells).toEqual(sent);
      await check.click();

      if (!applied) {
        // Google may still apply it, so for five minutes it stays open and blocks another write.
        await expect(panel.getByText('1 uncertain', { exact: true })).toBeVisible();
        await expect(check).toBeVisible();
        expect((await send({ type: 'businessPreviewDirectory', ventureId, view })).ok).toBe(false);
        expect((await writesNow(request)).cells).toEqual({});
        // Those minutes pass: the saved write is made older.
        await panel.evaluate(async ({ ventureId, view }) => {
          const { businessDirectories: store } = await chrome.storage.local.get('businessDirectories') as { businessDirectories: { ventures: Record<string, { targets: Record<string, { pending: { createdAt: number } }> }> } };
          store.ventures[ventureId]!.targets[view]!.pending.createdAt -= 5 * 60_000;
          await chrome.storage.local.set({ businessDirectories: store });
        }, { ventureId, view });
        await check.click();
        await expect(panel.getByText('1 not applied', { exact: true })).toBeVisible();
        expect((await writesNow(request)).cells).toEqual({});
        // Only a new preview and approval send it.
        await approveAndWrite(panel);
      }
      await expect(panel.getByText('1 verified', { exact: true })).toBeVisible();

      const expectExact = async () => {
        expect(await rowsNow(request)).toEqual({ [view]: [head, row], [other]: [VIEWS[other].header] });
        const { cells } = await writesNow(request);
        expect(Object.values(cells)).toEqual(row.map(() => 1));
      };
      await expectExact();
      await panel.getByRole('button', { name: 'Preview worksheet changes' }).click();
      await expect(panel.getByTestId('directory-preview')).toContainText('1 unchanged · 0 proposed rows');
      await expectExact();
    });
  }
}
