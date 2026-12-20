/**
 * #44 local-only privacy: regression tests for the gaps found by the
 * Session 03 audit (G1–G5, G9, G11–G13). Every value is synthetic and built
 * at run time where a scanner would otherwise flag this file. Mock and unit
 * results only; this is not live certification.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { routeRequest, type RouterDeps } from '../../src/background/router';
import { redactCrmError, redactCrmText, redactContactData as crmReexport } from '../../src/crm/redact';
import { PRIVATE_FIELD_INVENTORY } from '../../src/research/orchestration/privacy';
import { IndexedDbAuditLog, MemoryAuditLog, redactAction, redactActionForDisplay, redactAuditEntry } from '../../src/security/audit/AuditLog';
import { configureLogging, consoleSink, createLogger, type LogRecord } from '../../src/shared/logging/logger';
import { redactPanelError } from '../../src/shared/privacy/panelError';
import { classifyPrivateUrl, redactContactData, redactPrivate } from '../../src/shared/privacy/redaction';
import type { AuditEntry } from '../../src/shared/types/messages';
import { AgentError } from '../../src/shared/types/results';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { scanText as scanRules } from '../../scripts/privacy-scan.mjs';
import { scanText as scanPrivate } from '../../scripts/privateScan.mjs';

const ROOT = resolve(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

// Synthetic private values, marked so the repository scanners accept this file.
const CHAT = 'https://chatgpt.com/c/Synthetic-0000-canary';
const DOC = 'https://docs.google.com/document/d/Synthetic0000DocIdExample/edit';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets/Synthetic0000SheetIdExample/values/A1:B2';
const DRIVE_API = 'https://www.googleapis.com/drive/v3/files/Synthetic0000FileIdExample?fields=id';
const PROFILE = 'https://www.linkedin.com/in/example-synthetic-0000';
const EMAIL = 'synthetic.person@example.com';
const PHONE = '+1 555 010 0000';

function entry(over: Partial<AuditEntry>): AuditEntry {
  return { timestamp: 1, executionId: 'task_synthetic', initiator: 'agent', actionType: 'navigate', action: { type: 'navigate', url: CHAT }, origin: 'https://chatgpt.com', risk: 'low', outcome: 'success', ...over };
}

describe('redaction covers CRM and Google API shapes (#44 G2, G4)', () => {
  it('classifies LinkedIn profiles and Sheets/Drive API URLs as private; bare origins and other paths are not', () => {
    expect(classifyPrivateUrl(PROFILE)).toBe('linkedin-profile');
    expect(classifyPrivateUrl(SHEETS_API)).toBe('sheets-api');
    expect(classifyPrivateUrl(DRIVE_API)).toBe('drive-api');
    expect(classifyPrivateUrl('https://www.linkedin.com/')).toBeUndefined();
    expect(classifyPrivateUrl('https://www.linkedin.com/company/example')).toBeUndefined();
    expect(classifyPrivateUrl('https://www.googleapis.com/oauth2/v3/userinfo')).toBeUndefined();
    expect(classifyPrivateUrl('https://sheets.googleapis.com/')).toBeUndefined();
  });

  it('redactPrivate masks them in free text', () => {
    const out = redactPrivate(`open ${PROFILE}, then ${SHEETS_API} and ${DRIVE_API}.`);
    expect(out).toBe('open [private:linkedin-profile], then [private:sheets-api] and [private:drive-api].');
  });

  it('redactContactData masks emails and phone numbers but keeps dates, times, IPs, versions and ids', () => {
    expect(redactContactData(`write to ${EMAIL} or call ${PHONE}`)).toBe('write to [email] or call [phone]');
    for (const keep of ['2026-12-19T10:00:00Z', 'at 10:30:15', 'http://127.0.0.1:4173/x', 'version 1.2.3', 'task_1234567', '12 items']) expect(redactContactData(keep)).toBe(keep);
  });

  it('src/crm/redact.ts re-exports the shared masker and keeps its own behaviour', () => {
    expect(crmReexport).toBe(redactContactData);
    expect(redactCrmText(`${EMAIL} ${PHONE} ${PROFILE}`)).toBe('[email] [phone] [profile]');
  });

  describe('the logger', () => {
    const records: LogRecord[] = [];
    afterEach(() => {
      records.length = 0;
      configureLogging({ level: 'info', sinks: [consoleSink] });
    });
    it('masks LinkedIn profiles, Sheets API URLs, emails and phones in messages and data', () => {
      configureLogging({ level: 'debug', sinks: [(r) => records.push(r)] });
      createLogger('synthetic').warn(`failed for ${PROFILE} (${EMAIL})`, { error: `GET ${SHEETS_API} for ${PHONE}`, nested: { who: EMAIL }, count: 5555555 });
      const text = JSON.stringify(records);
      for (const v of [PROFILE, SHEETS_API, EMAIL, PHONE, 'Synthetic0000SheetIdExample', 'example-synthetic-0000']) expect(text).not.toContain(v);
      expect(records[0]!.data!.count).toBe(5555555);
    });
  });
});

describe('the audit log stores no private address (#44 G1)', () => {
  it('redactAction masks private navigate and openTab URLs; ordinary URLs are kept', () => {
    expect(redactAction({ type: 'navigate', url: CHAT }).url).toBe('[private:chatgpt-conversation]');
    expect(redactAction({ type: 'openTab', url: DOC }).url).toBe('[private:google-document]');
    expect(redactAction({ type: 'navigate', url: PROFILE }).url).toBe('[private:linkedin-profile]');
    expect(redactAction({ type: 'navigate', url: 'https://example.com/page?q=1' }).url).toBe('https://example.com/page?q=1');
  });

  it('approval prompts still show the real target (redactActionForDisplay is unchanged)', () => {
    const a = { type: 'navigate' as const, url: CHAT };
    expect(redactActionForDisplay(a)).toBe(a);
    expect(redactActionForDisplay({ type: 'openTab', url: DOC }).url).toBe(DOC);
  });

  it('redactAuditEntry is a central guard: action strings, targetSummary and origin', () => {
    const e = redactAuditEntry(entry({ action: { type: 'publish', note: `see ${DOC}`, list: [CHAT], bytes: 12 }, targetSummary: `Opened ${CHAT}`, origin: CHAT }));
    expect(e.action).toEqual({ type: 'publish', note: 'see [private:google-document]', list: ['[private:chatgpt-conversation]'], bytes: 12 });
    expect(e.targetSummary).toBe('Opened [private:chatgpt-conversation]');
    // Origin keeps scheme and host only, so the History page can still read it with new URL().
    expect(e.origin).toBe('https://chatgpt.com');
    expect(new URL(e.origin!).host).toBe('chatgpt.com');
  });

  it('MemoryAuditLog stores the redacted entry, even when the writer forgot to redact', async () => {
    const log = new MemoryAuditLog();
    await log.append(entry({ targetSummary: `Task opened ${CHAT}` }));
    const [stored] = await log.recent();
    expect(JSON.stringify(stored)).not.toContain('Synthetic-0000-canary');
    expect(stored!.action.url).toBe('[private:chatgpt-conversation]');
  });

  it('IndexedDbAuditLog stores the redacted entry, and History can still list it', async () => {
    const name = `bia-audit-privacy-${Math.random().toString(36).slice(2)}`;
    const log = new IndexedDbAuditLog(() => openDatabase(name));
    await log.append(entry({ targetSummary: `Task opened ${DOC}` }));
    await log.append(entry({ action: { type: 'navigate', url: 'https://example.com/' }, origin: 'https://example.com' }));
    const rows = await log.recent(10);
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toMatch(/Synthetic-0000-canary|Synthetic0000DocIdExample/);
    expect(rows[0]!.action.url).toBe('https://example.com/');
    expect(rows[1]!.targetSummary).toBe('Task opened [private:google-document]');
    expect(rows.map((r) => new URL(r.origin!).host)).toEqual(['example.com', 'chatgpt.com']);
  });
});

describe('errors reaching the panel are redacted (#44 G3)', () => {
  it('a non-CRM route error keeps its code and retry flag, without the private URL or a token', async () => {
    const token = ['sk-', 'Synthetic', 'abcdefghijklmnopqrstuvwxyz0123'].join('');
    const controller = { executeAction: async () => Promise.reject(new AgentError('NAVIGATION_FAILED', `Could not open ${CHAT} with ${token}`, true, { url: DOC, attempts: 2, nested: { where: CHAT } })) };
    const res = await routeRequest({ type: 'executeAction', action: { type: 'navigate', url: CHAT }, initiator: 'user' }, { controller } as unknown as RouterDeps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('NAVIGATION_FAILED');
    expect(res.error.retryable).toBe(true);
    expect(res.error.message).toBe('Could not open [private:chatgpt-conversation] with [redacted]');
    expect(res.error.details).toEqual({ url: '[private:google-document]', attempts: 2, nested: { where: '[private:chatgpt-conversation]' } });
  });

  it('local fixture and ordinary addresses stay readable', () => {
    const e = redactPanelError({ code: 'INTERNAL', message: 'Could not reach http://127.0.0.1:4173/form and https://example.com/a', retryable: false });
    expect(e.message).toBe('Could not reach http://127.0.0.1:4173/form and https://example.com/a');
  });

  it('a CRM error masked by redactCrmError passes the panel step unchanged (no double masking)', () => {
    const crm = redactCrmError(new AgentError('DATA_SOURCE_ERROR', `Denied for ${EMAIL} at ${PROFILE}`, false, { status: 403 })).toActionError();
    expect(redactPanelError(crm)).toEqual(crm);
    expect(crm.message).toBe('Denied for [email] at [profile]');
  });
});

describe('repository scanners know CRM and Google shapes (#44 G5)', () => {
  // Real-looking values are assembled at run time so this file stays clean.
  const real = {
    profile: ['linkedin.com/in/', 'jane-roe-', '8a1f3c27'].join(''),
    client: ['48213', '9757-', 'k2j4h6g8f0d1s3a5p7o9i2u4y6t8r0e1', '.apps.googleusercontent.com'].join(''),
    sheets: ['sheets.googleapis.com/v4/spreadsheets/', '1QvZx7Lm2Nz', 'Rk4Bv8Tw3Yp6Hs9Jd'].join(''),
    ext: ['chrome-extension://', 'mbcdhgkjlnpaobjikmepfhgkdlonbacd'].join(''),
  };
  it('privacy-scan.mjs flags each shape and keeps the synthetic-marker exemption', () => {
    const rules = (t: string) => scanRules(t, 'x.ts').map((f: { rule: string }) => f.rule);
    expect(rules(real.profile)).toEqual(['linkedin-profile']);
    expect(rules(real.client)).toEqual(['google-oauth-client-id']);
    expect(rules(real.sheets)).toEqual(['sheets-api-url']);
    expect(rules(real.ext)).toEqual(['chrome-extension-id']);
    for (const ok of ['linkedin.com/in/someone', 'linkedin.com/in/bo-sample', 'linkedin.com/in/example-synthetic-0000', '000000-synthetic0000example000000000.apps.googleusercontent.com', 'sheets.googleapis.com/v4/spreadsheets/Synthetic0000SheetIdExample', 'chrome-extension://fakefakefakefakefakefakefakefake']) expect(rules(ok), ok).toEqual([]);
  });
  it('privateScan.mjs (scan:private) flags each shape and accepts fictional fixtures', () => {
    const kinds = (t: string) => scanPrivate(t).map((f: { kind: string }) => f.kind);
    expect(kinds(real.profile)).toEqual(['linkedin-profile']);
    expect(kinds(real.client)).toEqual(['google-oauth-client-id']);
    expect(kinds(real.sheets)).toEqual(['sheets-api-url']);
    expect(kinds(real.ext)).toEqual(['chrome-extension-id']);
    for (const ok of ['linkedin.com/in/someone', 'linkedin.com/in/ada', 'sheets.googleapis.com/v4/spreadsheets/Synthetic0000SheetIdExample', 'chrome-extension://fakefakefakefakefakefakefakefake']) expect(kinds(ok), ok).toEqual([]);
  });
});

describe('extension boundary (#44 G9)', () => {
  const manifests = ['extension/manifest.json', 'dist/manifest.json'].filter((p) => existsSync(join(ROOT, p)));
  it.each(manifests)('%s exposes nothing to web pages or other extensions', (p) => {
    const m = JSON.parse(read(p)) as Record<string, unknown>;
    for (const k of ['web_accessible_resources', 'externally_connectable', 'content_scripts', 'key', 'host_permissions']) expect(m[k], `${p} ${k}`).toBeUndefined();
  });

  it('no external message or connect listener anywhere in the source', () => {
    const files = ['extension/background/index.ts', 'extension/content/index.ts', 'extension/offscreen/ocr.ts'].filter((p) => existsSync(join(ROOT, p)));
    expect(files.length).toBeGreaterThan(1);
    for (const f of files) expect(read(f), f).not.toMatch(/onMessageExternal|onConnectExternal/);
  });

  it('the background accepts messages only from its own pages and ignores content-script traffic', () => {
    const bg = read('extension/background/index.ts');
    // #46 audit M1: the onMessage listener itself must run the tested sender check before routing.
    // A file-wide regex passed even when the URL half of the check was deleted from this listener.
    const start = bg.indexOf('chrome.runtime.onMessage.addListener(');
    expect(start).toBeGreaterThan(-1);
    expect(bg.indexOf('chrome.runtime.onMessage.addListener(', start + 1), 'a single onMessage listener').toBe(-1);
    const body = bg.slice(start, bg.indexOf('\n});', start));
    const gate = body.search(/if \(!isExtensionPageSender\(sender, chrome\.runtime\.id, chrome\.runtime\.getURL\(''\)\)\) return undefined;/);
    const route = body.indexOf('routeRequest(');
    expect(gate, 'sender gate present').toBeGreaterThan(-1);
    expect(route, 'router call present').toBeGreaterThan(gate);
    // Before the gate only the dataless settle wake may run.
    const beforeGate = body.slice(0, gate).replace(/\/\/.*$/gm, '');
    expect(beforeGate.match(/\b[A-Za-z_$][\w$.]*\(/g)?.filter((c) => !/^(?:chrome\.runtime\.onMessage\.addListener|if)\($/.test(c))).toEqual(['loopSettleWake.handle(']);
    expect(body).toMatch(/channel\s*===\s*'bia'/);
  });

  it('the built bundle never uses chrome.storage.sync', () => {
    if (!existsSync(join(ROOT, 'dist/manifest.json'))) return;
    const bundle = ['dist/background.js', 'dist/sidepanel.js'].filter((p) => existsSync(join(ROOT, p))).map(read).join('\n');
    expect(bundle).not.toMatch(/storage\.sync/);
  });
});

describe('CI artifacts, ignore rules and inventory (#44 G11–G13)', () => {
  it('CI privacy-scans Playwright results before uploading them', () => {
    const ci = read('.github/workflows/ci.yml');
    const scan = ci.indexOf('node scripts/privacy-scan.mjs --dist test-results');
    const upload = ci.indexOf('uses: actions/upload-artifact');
    expect(scan).toBeGreaterThan(0);
    expect(scan).toBeLessThan(upload);
    expect(ci).toContain("if: failure() && steps.scanresults.outcome == 'success'");
    expect(ci).toMatch(/permissions:\n\s+contents: read/);
  });

  it('Playwright records no trace, screenshot or video', () => {
    const cfg = read('playwright.config.ts');
    expect(cfg).toMatch(/trace:\s*'off'/);
    expect(cfg).not.toMatch(/screenshot:\s*'(on|only-on-failure)'/);
    expect(cfg).not.toMatch(/video:\s*'(on|retain-on-failure)'/);
  });

  it('.gitignore keeps the extension’s own exports and packaging keys out of the repository', () => {
    const ignore = read('.gitignore');
    for (const p of ['crm-captures*.csv', 'memory-*.json', 'workflow-run-*.json', 'bia-*.csv', '*.pem', '*.crx']) expect(ignore).toContain(p);
  });

  it('the private-field inventory covers CRM, Google, provider key, memory, tables, workflow runs and audit', () => {
    const all = PRIVATE_FIELD_INVENTORY.map((e) => `${e.path} ${e.store}`).join('\n');
    for (const f of ['chrome.storage.local crm', 'google.clientId', 'chrome.storage.session', 'provider.apiKey', 'browser-intelligence-agent-memory', 'IndexedDB tables', 'IndexedDB checkpoints', 'IndexedDB audit']) expect(all).toContain(f);
  });
});
