/**
 * Privacy and compliance regressions for the CRM module (#75).
 * Synthetic data only.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertCrmApiUrl, assertNotAutomatedOnManualOnly, profileLink } from '../../src/crm/guard';
import { contactRef, redactCrmText } from '../../src/crm/redact';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { classifyAction } from '../../src/security/policy/SecurityPolicy';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';
import type { AuditEntry } from '../../src/shared/types/messages';
import { syntheticCrm } from '../integration/crmFakes';

const ROOT = resolve(import.meta.dirname, '../..');
const NOW = Date.UTC(2026, 11, 1);
const DAY = 86_400_000;
const SPREADSHEET_ID = 'SYNTHETICspreadsheetEXAMPLEid0000001';

describe('LinkedIn manual-only guard (#75)', () => {
  it.each(['navigate', 'read', 'extract', 'click', 'fetch'] as const)('refuses automated %s on LinkedIn', (op) => {
    expect(() => assertNotAutomatedOnManualOnly(op, 'https://www.linkedin.com/in/ada-example/overlay/contact-info/')).toThrow(/manual-only/);
    expect(() => assertNotAutomatedOnManualOnly(op, 'https://fr.linkedin.com/in/x')).toThrow(/manual-only/);
    expect(() => assertNotAutomatedOnManualOnly(op, 'https://example.test/')).not.toThrow();
  });

  it('the CRM only talks to the Sheets API', () => {
    expect(() => assertCrmApiUrl('https://sheets.googleapis.com/v4/spreadsheets/x')).not.toThrow();
    expect(() => assertCrmApiUrl('https://www.linkedin.com/voyager/api/x')).toThrow(/manual-only/);
    expect(() => assertCrmApiUrl('https://api.example.test/enrich')).toThrow(/only talks to the Google Sheets API/);
  });

  it('"Open profile" is a plain owner-clicked link to the normalized profile', () => {
    expect(profileLink('linkedin.com/in/Ada-Example?trk=x')).toEqual({ href: 'https://www.linkedin.com/in/ada-example', target: '_blank', rel: 'noopener noreferrer' });
    expect(profileLink('javascript:alert(1)')).toBeUndefined();
    expect(profileLink('https://www.linkedin.com/company/x')).toBeUndefined();
  });

  it('the shared policy still blocks agent reading and clicking on LinkedIn (Contact info included)', () => {
    const ctx = { url: 'https://www.linkedin.com/in/ada-example', initiator: 'agent' as const, mode: DEFAULT_SETTINGS.executionMode, domainPolicy: DEFAULT_SETTINGS.domainPolicy };
    expect(classifyAction({ type: 'extractText' }, ctx).level).toBe('blocked');
    expect(classifyAction({ type: 'snapshot' }, ctx).level).toBe('blocked');
    expect(classifyAction({ type: 'click', target: { name: 'Contact info' } }, ctx).level).toBe('blocked');
  });

  it('CRM code has no browser automation, page access, tab opening or non-Sheets network path', () => {
    const files = [...readdirSync(join(ROOT, 'src/crm')).map((f) => join(ROOT, 'src/crm', f)), join(ROOT, 'src/ui/pages/CrmPage.tsx'), join(ROOT, 'src/background/crmRoutes.ts')];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/from '\.\.\/(\.\.\/)?browser\//);
      expect(src, f).not.toMatch(/chrome\.(tabs|scripting|windows|debugger|webNavigation)/);
      expect(src, f).not.toMatch(/\bfetch\(|XMLHttpRequest|executeAction|querySelector|innerText|\.navigate\(/);
      // Opening or redirecting tabs from code (one owner click on a plain link is the only way to a profile).
      expect(src, f).not.toMatch(/\bwindow\.open\s*\(|\bopen\s*\(\s*['"`]?https?:|\blocation\s*\.\s*(href\s*=(?!=)|assign\s*\(|replace\s*\()|\blocation\s*=(?!=)|\btabs\s*\.\s*(create|update|duplicate)\s*\(/);
    }
    // The CRM's part of the background entry point: built from SheetsClient only, behind the endpoint guard.
    const bg = readFileSync(join(ROOT, 'extension/background/index.ts'), 'utf8');
    const crmSection = bg.split('\n').filter((l) => /\bcrm/i.test(l)).join('\n');
    expect(crmSection).toMatch(/new CrmService\(\{[^\n]*sheetsEndpoint:/);
    expect(crmSection).not.toMatch(/chrome\.(tabs|scripting|windows)|window\.open|\bfetch\(|tabs\.(create|update)/);
  });

  it('nothing in the extension opens or redirects a tab to LinkedIn from code', () => {
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [join(dir, e.name)] : []));
    // A call that opens, updates or redirects a tab, followed (within the call) by a LinkedIn host.
    const OPENS_LINKEDIN = /(?:window\.open|\btabs\s*\.\s*(?:create|update|duplicate)|\blocation\s*\.\s*(?:assign|replace)|\blocation(?:\.href)?\s*=(?!=))\s*\(?[^;]{0,200}linkedin\.com/i;
    const offenders = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'extension'))].filter((f) => OPENS_LINKEDIN.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
    // The scan itself catches the patterns it is meant to.
    for (const bad of ["window.open('https://www.linkedin.com/in/x')", 'chrome.tabs.create({ url: `https://www.linkedin.com/in/${slug}` })', "tabs.update(id, { url: 'https://fr.linkedin.com/in/x' })", "location.href = 'https://linkedin.com/in/x'"]) expect(bad).toMatch(OPENS_LINKEDIN);
  });
});

describe('redaction (#75)', () => {
  it('masks emails, phones, profile links and spreadsheet IDs', () => {
    const s = redactCrmText(`ada@example.test +33 1 23 45 67 89 https://www.linkedin.com/in/ada-example li:ada-example https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit#gid=0 /spreadsheets/${SPREADSHEET_ID}/values ${SPREADSHEET_ID} Bearer ya29.secret-token-value`);
    expect(s).not.toMatch(/ada@|23 45|linkedin|ada-example|SYNTHETICspreadsheet|ya29/);
    expect(s).toContain('[email]');
    expect(s).toContain('[phone]');
    expect(s).toContain('[profile]');
    expect(s).toContain('[spreadsheet]');
  });

  it('contact references are one-way and stable', () => {
    expect(contactRef('li:ada-example')).toBe(contactRef('li:ada-example'));
    expect(contactRef('li:ada-example')).not.toContain('ada');
  });
});

describe('local data: access, minimization, deletion and retention (#75)', () => {
  async function setup() {
    const sheet = syntheticCrm();
    const area = memoryArea();
    const audit: AuditEntry[] = [];
    let now = NOW;
    const svc = new CrmService({ store: new CrmStore(area), transport: () => sheet, now: () => now, newId: () => `id${now++}`, audit: async (e) => void audit.push(e) });
    await svc.configure({ sheet: { spreadsheetId: SPREADSHEET_ID, sheetId: 7, sheetTitle: 'Contacts', spreadsheetTitle: 'Synthetic CRM' }, retentionDays: 10 });
    await svc.configure({ schema: { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', email: 'Business email', reviewStatus: 'Review status' } } });
    await svc.importQueue();
    const cap = await svc.capture({ contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: 'ada@example.test', name: '=HYPERLINK("http://evil.test")' } });
    expect(cap.ok).toBe(true);
    return { svc, area, audit, sheet, advance: (ms: number) => (now += ms) };
  }

  it('the panel view never carries the spreadsheet ID', async () => {
    const { svc } = await setup();
    const view = await svc.view();
    expect(JSON.stringify(view)).not.toContain(SPREADSHEET_ID);
    expect(view.config.sheet).toEqual({ sheetTitle: 'Contacts', spreadsheetTitle: 'Synthetic CRM' });
  });

  it('audit entries carry no spreadsheet ID or contact data, also on failure', async () => {
    const { svc, audit, sheet } = await setup();
    await svc.review('crm:c-001', 'contact_info_found');
    const job = await svc.preview();
    await svc.approve(job.id, job.plans.flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true }))), true);
    sheet.nextWriteFault = 'permission';
    await svc.run(job.id);
    expect(audit.length).toBeGreaterThan(0);
    const text = JSON.stringify(audit);
    expect(text).not.toContain(SPREADSHEET_ID);
    expect(text).not.toMatch(/ada|example\.test|linkedin|c-001|HYPERLINK/i);
  });

  it('owner deletion removes everything kept about a contact (sync jobs included); wipe removes everything', async () => {
    const { svc, area } = await setup();
    await svc.review('crm:c-001', 'contact_info_found');
    const job = await svc.preview();
    await svc.approve(job.id, job.plans.flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true }))), true);
    expect(JSON.stringify(area.data)).toContain('ada@example.test');
    await svc.deleteContact('crm:c-001');
    const view = await svc.view();
    expect(view.queue.some((q) => q.id === 'crm:c-001')).toBe(false);
    expect(view.captures).toEqual([]);
    expect(JSON.stringify(area.data)).not.toContain('ada@example.test');
    await svc.wipe();
    expect(JSON.stringify(area.data)).not.toContain(SPREADSHEET_ID);
    expect((await svc.view()).queue).toEqual([]);
  });

  it('captures are purged after the retention period', async () => {
    const { svc, area, advance } = await setup();
    advance(9 * DAY);
    expect((await svc.view()).captures).toHaveLength(1);
    advance(2 * DAY);
    expect((await svc.view()).captures).toEqual([]);
    expect(JSON.stringify(area.data)).not.toContain('ada@example.test');
  });

  it('exports are formula-guarded', async () => {
    const { svc } = await setup();
    const csv = await svc.exportCsv();
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.test"")"`);
    expect(csv.split('\r\n')[0]).toBe('contact,name,company,role,location,email,phone,website,source,captured_on,lawful_basis');
  });

  it('refuses captures for contacts outside the queue and fields outside the allowed list', async () => {
    const { svc } = await setup();
    await expect(svc.capture({ contactId: 'li:someone-else', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: {} })).rejects.toThrow(/not in the review queue/);
    const r = await svc.capture({ contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { religion: 'x' } });
    expect(r.ok).toBe(false);
  });

  it('refuses taxonomies with sensitive-trait criteria', async () => {
    const { svc } = await setup();
    await expect(svc.configure({ taxonomy: { segments: [{ id: 'x', label: 'Female founders', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['founder'] } }] }] } })).rejects.toThrow(/sensitive traits/);
  });
});
