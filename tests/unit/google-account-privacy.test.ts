/**
 * Privacy canary for the connected Google account (#5 items 2, 9; owner
 * decision: the e-mail is shown in Settings, kept on this device only and
 * never put in logs, diagnostics, exports, audit entries or error messages).
 * The canary address is synthetic.
 */
import { describe, expect, it } from 'vitest';
import { buildDiagnostics as buildDiagnosticsExport } from '../../src/background/diagnostics';
import type { FieldApproval } from '../../src/crm/plan';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import type { SyncJob } from '../../src/crm/sync';
import { GoogleAuth, SCOPES, type IdentityApi, type TokenGrant, type TokenStrategy } from '../../src/integrations/google-sheets/GoogleAuth';
import { accountIdOf, lookupGoogleAccount, parseIdentity } from '../../src/integrations/google-sheets/googleAccount';
import { configureLogging, consoleSink, createLogger, recentLogs, type LogRecord } from '../../src/shared/logging/logger';
import type { AuditEntry } from '../../src/shared/types/messages';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';
import { googleFacts } from '../../src/ui/components/diagnostics/collectDiagnostics';
import { buildDiagnostics, redactedReport } from '../../src/ui/components/diagnostics/diagnosticsModel';
import { syntheticCrm } from '../integration/crmFakes';

const CANARY = 'synthetic.owner@example.test';
const CANARY_RE = /synthetic\.owner@example\.test|synthetic\.owner/;

class Area {
  data: Record<string, unknown> = {};
  async get(k: string) {
    return k in this.data ? { [k]: structuredClone(this.data[k]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
  async remove(k: string) {
    delete this.data[k];
  }
}

const identityApi: IdentityApi = {
  getAuthToken: async () => undefined,
  removeCachedAuthToken: async () => undefined,
  launchWebAuthFlow: async () => undefined,
  getRedirectURL: () => 'https://extid.chromiumapp.org/',
};

const strategy: TokenStrategy = {
  method: 'test',
  acquire: async (scopes): Promise<TokenGrant> => ({ token: 'synthetic-token-0000', expiresAt: Date.now() + 3_600_000, scopes }),
  invalidate: async () => undefined,
};

function capture(): { records: LogRecord[]; restore: () => void } {
  const records: LogRecord[] = [];
  configureLogging({ sinks: [(r) => records.push(r)], level: 'debug' });
  return { records, restore: () => configureLogging({ sinks: [consoleSink], level: 'info' }) };
}

describe('the connected account e-mail never leaves Settings (privacy canary)', () => {
  it('sign-in, status, account lookup and disconnect write nothing about it to logs or local storage', async () => {
    const log = capture();
    try {
      const local = new Area();
      const auth = new GoogleAuth({
        identity: identityApi,
        session: new Area(),
        local,
        strategy,
        revoke: async () => Promise.reject(new Error(`revoke failed for ${CANARY}`)),
        identityLookup: (t) => lookupGoogleAccount(t, async () => new Response(JSON.stringify({ email: CANARY, sub: '000000000000000000001' }), { status: 200 }), 'https://oauth2.example.test/tokeninfo'),
      });
      await auth.getToken([SCOPES.sheets], true, true);
      expect((await auth.status()).account?.email).toBe(CANARY);
      await auth.currentAccountId();
      await auth.disconnect();
      expect(JSON.stringify(log.records)).not.toMatch(CANARY_RE);
      expect(JSON.stringify(local.data)).not.toMatch(CANARY_RE);
    } finally {
      log.restore();
    }
  });

  it('the logger masks it even if some code logs it by mistake; the diagnostics export never carries it', async () => {
    const log = capture();
    try {
      createLogger('google-auth').warn(`connected as ${CANARY}`, { email: CANARY, account: { accountEmail: CANARY } });
      expect(JSON.stringify(log.records)).not.toMatch(CANARY_RE);
      expect(JSON.stringify(recentLogs())).not.toMatch(CANARY_RE);
      const file = await buildDiagnosticsExport({
        build: { version: '0.1.0', commit: 'abc123def456', dirty: false, buildDate: '2026-12-19T00:00:00Z', dateSource: 'commit' },
        getSettings: async () => DEFAULT_SETTINGS,
        providerStatus: () => Promise.reject(new Error('none')),
        listTasks: async () => [],
        recentLogs,
      });
      expect(file.json).not.toMatch(CANARY_RE);
    } finally {
      log.restore();
    }
  });

  it('diagnostics facts keep only whether the account is known; the redacted report has no address', () => {
    const facts = googleFacts({ method: 'webAuthFlow', configured: true, connected: true, scopes: [SCOPES.sheets], account: { known: true, email: CANARY } });
    expect(facts).toEqual({ method: 'webAuthFlow', configured: true, connected: true, grantedScopeCount: 1, accountKnown: true });
    const items = buildDiagnostics({
      build: { version: '0.1.0', placeholder: true },
      google: facts,
      permissions: { google: true, siteCount: 0, allSites: false },
      crm: { sheetConfigured: true, mappingProblems: 0, jobs: ['paused'], accountBinding: 'mismatch' },
      provider: { configured: false, hasApiKey: false, localOnly: false },
      storage: {},
      guards: { linkedinManualOnly: true, crmEndpointGuard: true, externalModelText: false, externalModelScreenshots: false },
    });
    const text = JSON.stringify(items) + redactedReport(items, new Date('2026-12-19T00:00:00Z'));
    expect(text).not.toMatch(CANARY_RE);
    expect(items.find((i) => i.id === 'crmSync')).toMatchObject({ status: 'needs_action', report: expect.stringContaining('account mismatch') });
    const unknown = buildDiagnostics({ ...{ build: { version: '0.1.0', placeholder: true } }, google: googleFacts({ method: 'test', configured: true, connected: true, scopes: [], account: { known: false } }), permissions: { google: true, siteCount: 0, allSites: false }, crm: { sheetConfigured: false, mappingProblems: 0, jobs: [] }, provider: { configured: false, hasApiKey: false, localOnly: false }, storage: {}, guards: { linkedinManualOnly: true, crmEndpointGuard: true, externalModelText: false, externalModelScreenshots: false } });
    expect(unknown.find((i) => i.id === 'google')).toMatchObject({ status: 'ready', report: expect.stringContaining('account unknown') });
  });

  it('CRM audit entries, errors, local state (backup source) and the CSV export never hold it', async () => {
    const audit: AuditEntry[] = [];
    const sheet = syntheticCrm();
    const area = memoryArea();
    const ids = { A: (await parseIdentity({ email: CANARY, sub: '000000000000000000001' }))!.accountId!, B: await accountIdOf('000000000000000000002') };
    const current = { id: ids.A };
    let n = 0;
    const svc = new CrmService({ store: new CrmStore(area), transport: () => sheet, newId: () => `id${++n}`, audit: async (e) => void audit.push(e), account: async () => current.id });
    await svc.configure({ sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' }, schema: { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', email: 'Business email', reviewStatus: 'Review status' } } });
    await svc.importQueue();
    await svc.review('crm:c-001', 'no_contact_info');
    const job = await svc.preview();
    const approvals: FieldApproval[] = job.plans.flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true })));
    await svc.approve(job.id, approvals, false);
    await svc.run(job.id);
    current.id = ids.B;
    const err = await svc.preview().then(() => undefined, (e: unknown) => e as Error);
    await svc.bindAccount();
    const done: SyncJob[] = (await svc.view()).jobs;
    expect(audit.length).toBeGreaterThan(0);
    const everything = JSON.stringify({ audit, err: err && { message: err.message, details: (err as { details?: unknown }).details }, store: area.data, done, csv: await svc.exportCsv(), view: await svc.view() });
    expect(everything).not.toMatch(CANARY_RE);
  });
});
