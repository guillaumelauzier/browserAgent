/**
 * Sensitive-data leakage regressions for the CRM (#76, req 17; #44 CRM part).
 * Synthetic contacts run through import, capture, preview, approval, a
 * failing write and deletion; then logs, audit entries, local storage,
 * errors returned to the side panel and exports are scanned for any of
 * their values. Also: the runtime LinkedIn/API guard at the service
 * boundary (req 7). Fake worksheet only; no network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routeRequest, type RouterDeps } from '../../src/background/router';
import type { CrmDeps } from '../../src/background/crmRoutes';
import { redactCrmError } from '../../src/crm/redact';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import type { CrmSheetsTransport } from '../../src/crm/transport';
import { AgentError } from '../../src/shared/types/results';
import type { AuditEntry, UiRequest } from '../../src/shared/types/messages';
import { FakeSheet, HEADERS } from '../integration/crmFakes';

const NOW = Date.UTC(2026, 11, 1);
const SPREADSHEET_ID = 'SYNTHETICspreadsheetEXAMPLEid0000002';
const REF = { spreadsheetId: SPREADSHEET_ID, sheetId: 7, sheetTitle: 'Contacts' };
const SCHEMA = { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', company: 'Company', role: 'Role', email: 'Business email', phone: 'Business phone', reviewStatus: 'Review status' } };

/** Every synthetic value that must never leave local storage (and must leave it after deletion). */
const SECRETS = {
  email: 'zed.synthetic@example.test',
  phone: '+44 20 0000 0000',
  slug: 'zed-synthetic-example',
  crmId: 'C-SYN-0009',
  name: 'Zed Synthetic',
  company: 'Synthetic Example Ltd',
};
const LEAK = new RegExp([SECRETS.email, SECRETS.slug, SECRETS.crmId, SECRETS.name, SECRETS.company, SPREADSHEET_ID, '0000 0000'].map((s) => s.replace(/[.+]/g, '\\$&')).join('|'), 'i');

function sheet(): FakeSheet {
  return new FakeSheet([HEADERS, [SECRETS.crmId, SECRETS.name, `https://www.linkedin.com/in/${SECRETS.slug}`, SECRETS.company, 'Partner', '', '', '', '', '', '', '', '', '', '']]);
}

function setup(opts: { transport?: CrmSheetsTransport; sheetsEndpoint?: string; extraApiHosts?: string[] } = {}) {
  const fake = sheet();
  const area = memoryArea();
  const audit: AuditEntry[] = [];
  let n = 0;
  const service = new CrmService({
    store: new CrmStore(area),
    transport: () => opts.transport ?? fake,
    now: () => NOW,
    newId: () => `id${++n}`,
    audit: async (e) => void audit.push(e),
    ...(opts.sheetsEndpoint !== undefined && { sheetsEndpoint: opts.sheetsEndpoint }),
    ...(opts.extraApiHosts && { extraApiHosts: opts.extraApiHosts }),
  });
  const leakyGoogle = new AgentError('DATA_SOURCE_ERROR', `Google denied access: Unable to edit 'Contacts'!G2 of https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit (${SECRETS.email}, ${SECRETS.phone}, https://www.linkedin.com/in/${SECRETS.slug})`, false, { status: 403, reason: `range of ${SPREADSHEET_ID} for ${SECRETS.email}`, raw: { body: SECRETS.email } });
  const crm: CrmDeps = { service, sheets: { getSpreadsheet: async () => Promise.reject(leakyGoogle), getGridData: async () => Promise.reject(leakyGoogle) } };
  const send = (req: UiRequest) => routeRequest(req, { crm } as unknown as RouterDeps);
  return { fake, area, audit, service, send, leakyGoogle };
}

afterEach(() => vi.restoreAllMocks());

describe('errors returned to the panel are redacted (#76 req 17)', () => {
  it('a Google error naming the sheet, a contact and the spreadsheet ID reaches the panel masked', async () => {
    const s = setup();
    await s.service.configure({ sheet: REF, schema: SCHEMA });
    s.fake.denyReads = true;
    const original = s.fake.readRows.bind(s.fake);
    s.fake.readRows = async (...a) => original(...a).catch(() => Promise.reject(s.leakyGoogle));
    const env = await s.send({ type: 'crmImport' });
    expect(env.ok).toBe(false);
    const text = JSON.stringify(env);
    expect(text).not.toMatch(LEAK);
    expect(text).toContain('[email]');
    // Code, retry flag and status survive, so the panel and the sync still classify the failure.
    expect(env).toMatchObject({ ok: false, error: { code: 'DATA_SOURCE_ERROR', retryable: false, details: { status: 403 } } });
  });

  it('route-level errors (worksheet lookup) are masked too', async () => {
    const s = setup();
    const env = await s.send({ type: 'crmConfigure', sheet: { url: `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit`, sheetId: 7 } } as UiRequest);
    expect(env.ok).toBe(false);
    expect(JSON.stringify(env)).not.toMatch(LEAK);
  });

  it('redactCrmError keeps code and numbers, masks text and drops nested details; plain errors too', () => {
    const e = redactCrmError(new AgentError('DATA_SOURCE_ERROR', `x ${SECRETS.email}`, true, { status: 429, n: 1, s: `li:${SECRETS.slug}`, nested: { v: SECRETS.email } }));
    expect(e.code).toBe('DATA_SOURCE_ERROR');
    expect(e.retryable).toBe(true);
    expect(e.details).toEqual({ status: 429, n: 1, s: '[profile]' });
    expect(e.message).not.toContain(SECRETS.email);
    expect(redactCrmError(new TypeError(`bad ${SPREADSHEET_ID}`)).message).not.toContain(SPREADSHEET_ID);
    expect(redactCrmError({ code: 'NOT_FOUND', message: SECRETS.email, retryable: false }).message).toBe('[email]');
  });
});

describe('no contact data in logs, audit, storage after deletion or exports (#76 req 17)', () => {
  it('runs the whole flow with a failing write, then deletes the contact: nothing is left behind', async () => {
    const logged: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(JSON.stringify(a)));
    const s = setup();
    const ok = async (req: UiRequest) => {
      const env = await s.send(req);
      expect(env.ok, JSON.stringify(env)).toBe(true);
      return (env as unknown as { data: never }).data;
    };
    await s.service.configure({ sheet: REF, schema: SCHEMA, retentionDays: 30 });
    await ok({ type: 'crmImport' });
    const id = `crm:${SECRETS.crmId.toLowerCase()}`;
    await ok({ type: 'crmReview', contactId: id, action: 'contact_info_found' });
    await ok({ type: 'crmCapture', input: { contactId: id, source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: SECRETS.email, phone: SECRETS.phone } } });
    const job = (await ok({ type: 'crmPreview' })) as { id: string; plans: { contactId: string; changes: { key: string }[] }[] };
    s.fake.nextWriteFault = 'permission';
    const run = (await ok({ type: 'crmApprove', jobId: job.id, approvals: job.plans.flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true }))), formatting: true } as UiRequest)) as { status: string; blockedReason?: string };
    expect(run.status).toBe('blocked');
    // The panel shows the owner their own plan; the failure text itself names nothing.
    expect(run.blockedReason).not.toMatch(LEAK);

    // Before deletion the values are (only) in local storage and the owner's own export.
    expect(JSON.stringify(s.area.data)).toContain(SECRETS.email);
    const exported = (await ok({ type: 'crmExport' })) as { csv: string };
    expect(exported.csv).toContain(SECRETS.email);
    expect(exported.csv).not.toContain(SPREADSHEET_ID);

    await ok({ type: 'crmDeleteContact', contactId: id });
    expect(JSON.stringify(s.area.data)).not.toMatch(new RegExp(`${SECRETS.email}|0000 0000|${SECRETS.crmId}|${SECRETS.slug}`, 'i'));
    expect(((await ok({ type: 'crmExport' })) as { csv: string }).csv).not.toMatch(LEAK);
    expect(JSON.stringify(s.audit)).not.toMatch(LEAK);
    expect(s.audit.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toMatch(LEAK);
  });
});

describe('runtime LinkedIn and API guard at the service boundary (#76 req 7)', () => {
  it('a service pointed anywhere but the Sheets API refuses every network call', async () => {
    for (const endpoint of ['https://www.linkedin.com/voyager/api', 'https://enrich.example.test/v4', 'not a url']) {
      const reads: string[] = [];
      const fake = sheet();
      const spy: CrmSheetsTransport = { sheetId: 7, readRows: async (...a) => (reads.push('read'), fake.readRows(...a)), writeValues: (c) => fake.writeValues(c), format: (r) => fake.format(r) };
      const s = setup({ transport: spy, sheetsEndpoint: endpoint });
      await s.service.configure({ sheet: REF, schema: SCHEMA });
      await expect(s.service.importQueue()).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
      await expect(s.service.preview()).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
      expect(reads).toEqual([]);
    }
  });

  it('the Sheets API (and the local e2e mock only when allowed) passes', async () => {
    await expect(setup({ sheetsEndpoint: 'https://sheets.googleapis.com/v4' }).service.configure({ sheet: REF, schema: SCHEMA }).then((v) => v.config.sheet)).resolves.toBeDefined();
    const ok = setup({ sheetsEndpoint: 'https://sheets.googleapis.com/v4' });
    await ok.service.configure({ sheet: REF, schema: SCHEMA });
    await expect(ok.service.importQueue()).resolves.toMatchObject({ added: 1 });
    const mock = setup({ sheetsEndpoint: 'http://127.0.0.1:4173/mock-google/sheets/v4', extraApiHosts: ['127.0.0.1'] });
    await mock.service.configure({ sheet: REF, schema: SCHEMA });
    await expect(mock.service.importQueue()).resolves.toMatchObject({ added: 1 });
    const noMock = setup({ sheetsEndpoint: 'http://127.0.0.1:4173/mock-google/sheets/v4' });
    await noMock.service.configure({ sheet: REF, schema: SCHEMA });
    await expect(noMock.service.importQueue()).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
  });
});
