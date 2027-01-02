import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { detectChanges } from '../../src/business/sheets/changes';
import { BusinessWorkbench } from '../../src/business/workbench';
import { captureCompanyPage, type CompanyPageCapture } from '../../src/business/website/capture';

const ROOT = 'https://orbit-example.test/';
const LEGAL = `${ROOT}mentions-legales.html`;
const DATE = '2026-12-30';
const OPENED = new Date('2027-01-01T10:00:00Z').valueOf();
const CSV = readFileSync('tests/e2e/fixtures/business-synthetic/registry.csv', 'utf8');
const contents = (name: string) => readFileSync(`tests/e2e/fixtures/business-synthetic/${name}`, 'utf8');

function page(url: string, html: string): CompanyPageCapture {
  const doc = document.implementation.createHTMLDocument('Test');
  Object.defineProperties(doc, { URL: { value: url }, readyState: { value: 'complete' } });
  doc.documentElement.innerHTML = html;
  return captureCompanyPage(doc);
}

const registry = (text = CSV, date = DATE) => ({ authority: 'fr-sirene', jurisdiction: 'FR', publisherUrl: 'https://registry-example.test/', columns: { number: 'number', legalName: 'legalName', status: 'status', country: 'country' }, text, date, version: 'example-1', official: true });

function browser() {
  let snapshot: Record<string, unknown> = {};
  let sequence = 0;
  let now = OPENED;
  const capture = vi.fn(async (_id: number, url: string) => page(url, contents(`orbit-example.test/${new URL(url).pathname.slice(1)}`)));
  const ports = { now: () => now, newId: (prefix: string) => `${prefix}-${++sequence}`, capture, area: { async get() { return structuredClone(snapshot); }, async set(value: Record<string, unknown>) { snapshot = structuredClone(value); } } };
  return { workspace: new BusinessWorkbench(ports), capture, advance: (delta: number) => { now += delta; }, restart: () => new BusinessWorkbench(ports) };
}

async function open(workspace: BusinessWorkbench, label = 'Synthetic Venture', address = ROOT) {
  const venture = await workspace.createVenture(label);
  const company = await workspace.addCompany(venture, { name: 'Orbit Example Systems SAS', address, country: 'FR', approved: true });
  return { venture, company };
}

describe('local business workbench', () => {
  let fixture: ReturnType<typeof browser>;
  beforeEach(() => { fixture = browser(); });

  it('scopes consent and observations to one venture; rejects manual and look-alike addresses before browser reads', async () => {
    const { workspace, capture } = fixture;
    const { venture, company } = await open(workspace);
    const other = await workspace.createVenture('Other Venture');
    await expect(workspace.view(other, company)).rejects.toThrow('Choose a company');
    for (const url of ['https://orbit-examp1e.test/', 'https://tenant.orbit-example.test/', 'http://127.0.0.1/', `${ROOT}login`, `${LEGAL}?draft=true`])
      await expect(workspace.capture(venture, company, { tabId: 7, url })).rejects.toThrow('approved public company page');
    expect(capture).not.toHaveBeenCalled();
    await expect(workspace.addCompany(venture, { name: 'Same domain', address: 'https://www.orbit-example.test/', approved: true })).rejects.toThrow('already belongs');
  });

  it('captures public business claims, reuses fresh evidence, corroborates an exact registration and survives restart', async () => {
    const { workspace, capture, restart } = fixture;
    const { venture, company } = await open(workspace);
    await workspace.capture(venture, company, { tabId: 7, url: LEGAL });
    expect((await workspace.capture(venture, company, { tabId: 7, url: LEGAL })).reused).toBe(true);
    expect(capture).toHaveBeenCalledTimes(1);
    let summary = await workspace.view(venture, company);
    expect(summary.company.record.fields.industries?.map((o) => o.value)).toEqual(['Logiciels de planification']);
    expect(summary.company.record.fields.registration?.map(({ value }) => value.number)).toEqual(['552100554']);
    expect(summary.fields.find(({ field }) => field === 'registration')?.status).toBe('self_reported');
    await workspace.registry(venture, company, registry());
    summary = await restart().view(venture, company);
    expect(summary.fields.find(({ field }) => field === 'registration')?.status).toBe('registry_corroborated');
    expect(summary.company.ledger.checks[0]).toMatchObject({ sourceVersion: 'example-1', asOf: Date.parse(DATE), retrievedAt: OPENED });
    expect(summary.kyb.state).toBe('not_started');
    expect(summary.company.record.individualChecks).toEqual([]);
  });

  it('holds a misleading canonical, refuses a challenge and leaves an old similar-name registry record under review', async () => {
    const { workspace, capture } = fixture;
    const { venture, company } = await open(workspace, 'Synthetic Clone', 'https://orbit-branch-example.test/');
    const url = 'https://orbit-branch-example.test/mentions-legales.html';
    capture.mockResolvedValueOnce({ status: 'challenge' });
    await expect(workspace.capture(venture, company, { tabId: 11, url })).rejects.toThrow('human verification');
    expect((await workspace.get(venture)).companies[0]?.pages).toEqual([]);
    capture.mockResolvedValueOnce(page(url, contents('orbit-branch-example.test/mentions-legales.html')));
    await workspace.capture(venture, company, { tabId: 11, url });
    await workspace.registry(venture, company, registry(CSV, '2026-02-01'));
    const detail = await workspace.view(venture, company);
    expect(detail.company.identity.reasons).toContain('canonical_unapproved');
    expect(detail.company.record.fields.registration?.every((o) => o.confidence === 'low')).toBe(true);
    expect(detail.queue.open.some((item) => item.kind === 'possible_match')).toBe(true);
    expect(detail.fields.find(({ field }) => field === 'registration')?.status).not.toBe('registry_corroborated');
  });

  it('queues an individual review without a provider call or personal evidence', async () => {
    const { workspace, capture, restart } = fixture;
    const { venture, company } = await open(workspace);
    await workspace.individualReview(venture, company, true);
    await workspace.individualReview(venture, company, true);
    const reloaded = restart();
    const checks = (await reloaded.view(venture, company)).company.record.individualChecks;
    expect(checks).toEqual([{ id: expect.any(String), status: 'not_started' }]);
    expect(capture).not.toHaveBeenCalled();
    await reloaded.individualReview(venture, company, false);
    expect((await reloaded.view(venture, company)).company.record.individualChecks).toEqual([]);
  });

  it('retains a dated product replacement and ignores unavailable refreshes', async () => {
    const { workspace, capture, advance, restart } = fixture;
    const { venture, company } = await open(workspace);
    const products = `${ROOT}produits.html`;
    await workspace.capture(venture, company, { tabId: 7, url: LEGAL });
    await workspace.capture(venture, company, { tabId: 7, url: products });
    const before = (await workspace.view(venture, company)).company.record;
    advance(1000);
    capture.mockResolvedValueOnce({ status: 'incomplete' });
    await expect(workspace.capture(venture, company, { tabId: 7, url: products, refresh: true })).rejects.toThrow('incomplete');
    expect((await workspace.view(venture, company)).company.record).toEqual(before);
    const edition = contents('orbit-example.test/produits.html').replace('Warehouse Scheduling', 'Route Optimizer');
    capture.mockResolvedValueOnce(page(products, edition));
    await workspace.capture(venture, company, { tabId: 7, url: products, refresh: true });
    const after = await restart().view(venture, company);
    expect(after.company.record.fields.products).toContainEqual(expect.objectContaining({ value: 'Warehouse Scheduling', supersededAt: OPENED + 1000 }));
    expect(after.fields.find(({ field }) => field === 'businessModels')).toMatchObject({ status: 'self_reported', values: [expect.objectContaining({ value: 'subscription' })] });
    expect(detectChanges(before, after.company.record, OPENED, OPENED + 1000)).toContainEqual(expect.objectContaining({
      field: 'products', before: expect.objectContaining({ values: ['Warehouse Scheduling', 'Freight Visibility'] }),
      after: expect.objectContaining({ values: ['Route Optimizer', 'Freight Visibility'] }),
    }));
  });

  it('keeps an unapproved canonical under review even after a different page is read', async () => {
    const { workspace, capture } = fixture;
    const { venture, company } = await open(workspace);
    await workspace.capture(venture, company, { tabId: 7, url: LEGAL });
    const products = `${ROOT}produits.html`;
    const edited = contents('orbit-example.test/produits.html').replace('</head>', '<link rel="canonical" href="https://orbit-branch-example.test/produits.html"></head>');
    capture.mockResolvedValueOnce(page(products, edited));
    await workspace.capture(venture, company, { tabId: 7, url: products });
    await workspace.capture(venture, company, { tabId: 7, url: LEGAL, refresh: true });
    expect((await workspace.view(venture, company)).company.identity.reasons).toContain('canonical_unapproved');
    await workspace.capture(venture, company, { tabId: 7, url: products, refresh: true });
    expect((await workspace.view(venture, company)).company.identity.status).toBe('consistent');
  });

  it('keeps older registry editions in history and records when the new source was obtained', async () => {
    const { workspace, advance } = fixture;
    const { venture, company } = await open(workspace);
    await workspace.capture(venture, company, { tabId: 7, url: LEGAL });
    await workspace.registry(venture, company, registry(CSV.replace('active', 'in liquidation'), '2026-12-29'));
    advance(1000);
    await workspace.registry(venture, company, { ...registry(), version: 'example-later' });
    const detail = await workspace.view(venture, company);
    expect(detail.fields.find(({ field }) => field === 'registrationStatus')).toMatchObject({ status: 'registry_corroborated', values: [
      expect.objectContaining({ value: { state: 'active' }, status: 'registry_corroborated' }),
      expect.objectContaining({ value: { state: 'in_liquidation' }, status: 'stale' }),
    ] });
    expect(detectChanges(detail.company.record, detail.company.record, OPENED, OPENED + 1000)).toContainEqual(expect.objectContaining({ field: 'registrationStatus', kind: 'value' }));
    expect(detail.queue.open.some((item) => item.kind === 'registration_not_active')).toBe(false);
  });

  it('keeps contradictory editions from the same date and blocks false confirmations', async () => {
    const { workspace } = fixture;
    const { venture, company } = await open(workspace);
    await workspace.capture(venture, company, { tabId: 7, url: LEGAL });
    await workspace.registry(venture, company, registry());
    await workspace.registry(venture, company, { ...registry(CSV.replace('active', 'in liquidation')), version: 'example-corrected' });
    const detail = await workspace.view(venture, company);
    expect(detail.fields.find(({ field }) => field === 'registrationStatus')?.status).toBe('conflicting');
    expect(detail.queue.open.some((item) => item.kind === 'conflict' && item.field === 'registrationStatus')).toBe(true);
  });
});
