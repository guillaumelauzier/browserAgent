import { describe, expect, it } from 'vitest';
import { buildDiagnostics, overallStatus, redactedReport, scrubReport, type DiagnosticFacts } from '../../src/ui/components/diagnostics/diagnosticsModel';
import { guardSelfTest } from '../../src/ui/components/diagnostics/collectDiagnostics';

// Synthetic canaries: none of these may ever appear in the redacted report.
const CANARIES = {
  sheetTitle: 'CANARY-Sheet-Title-Ada-Lovelace-Prospects',
  spreadsheetId: 'SYNTHETICcanarySpreadsheet0000000000000001',
  email: 'canary.owner@example.test',
  url: 'https://docs.google.com/spreadsheets/d/SYNTHETICcanarySpreadsheet0000000000000001/edit',
  token: 'ya29.SyntheticCanaryTokenValue0000',
  clientId: 'Synthetic0000-canary.apps.googleusercontent.com',
  profile: 'https://www.linkedin.com/in/canary-example-person',
  phone: '+33 1 23 45 67 89',
  contact: 'Canary Contactperson',
  providerUrl: 'http://localhost:11434/v1',
  apiKey: 'sk-SyntheticCanaryApiKey000000000000',
};

const READY: DiagnosticFacts = {
  build: { version: '0.1.0', commit: '0123456789abcdef0123456789abcdef01234567', builtAt: '2026-12-19T10:00:00Z' },
  google: { method: 'webAuthFlow', configured: true, connected: true, grantedScopeCount: 1 },
  verification: { missingCount: 0, excessCount: 0, sheetsGranted: true },
  permissions: { google: true, siteCount: 2, allSites: false },
  crm: { sheetConfigured: true, sheetTitle: 'Contacts', mappingProblems: 0, jobs: ['completed'] },
  provider: { configured: true, hasApiKey: false, localOnly: true },
  storage: { localBytes: 2048, usageBytes: 1_000_000, quotaBytes: 100_000_000 },
  guards: { linkedinManualOnly: true, crmEndpointGuard: true, externalModelText: false, externalModelScreenshots: false },
};

const byId = (f: DiagnosticFacts) => Object.fromEntries(buildDiagnostics(f).map((i) => [i.id, i]));

describe('diagnostics model', () => {
  it('reports every check ready on a fully configured install', () => {
    const items = buildDiagnostics(READY);
    expect(items.map((i) => i.id)).toEqual(['build', 'google', 'scopes', 'permissions', 'crmSheet', 'crmSync', 'provider', 'storage', 'guards']);
    expect(items.every((i) => i.status === 'ready')).toBe(true);
    expect(overallStatus(items)).toBe('ready');
    expect(byId(READY).build!.detail).toContain('commit 0123456789ab');
  });

  it('shows the build-identity placeholder until build info is compiled in', () => {
    const b = byId({ ...READY, build: { version: '0.1.0', placeholder: true } }).build!;
    expect(b.status).toBe('needs_action');
    expect(b.report).toBe('version 0.1.0; commit and build date not available in this build');
  });

  it('distinguishes not configured, needs action and error with a one-line fix', () => {
    const notConfigured = byId({ ...READY, google: { method: null, configured: false, connected: false, grantedScopeCount: 0 }, crm: { sheetConfigured: false, mappingProblems: 0, jobs: [] }, provider: { configured: false, hasApiKey: false, localOnly: false } });
    expect(notConfigured.google!.status).toBe('not_configured');
    expect(notConfigured.scopes!.status).toBe('not_configured');
    expect(notConfigured.crmSheet!.status).toBe('not_configured');
    expect(notConfigured.provider!.status).toBe('not_configured');

    const needs = byId({ ...READY, verification: undefined, permissions: { google: false, siteCount: 0, allSites: false }, crm: { sheetConfigured: true, mappingProblems: 2, jobs: ['needs_reconciliation', 'paused', 'running'] } });
    expect(needs.scopes!.status).toBe('needs_action');
    expect(needs.permissions!.status).toBe('needs_action');
    expect(needs.crmSheet!.status).toBe('needs_action');
    expect(needs.crmSync!.status).toBe('needs_action');
    expect(needs.crmSync!.report).toBe('3 job(s): 1 running, 1 paused, 1 need reconciliation, 0 blocked, 0 awaiting approval');

    const missing = byId({ ...READY, verification: { missingCount: 1, excessCount: 0, sheetsGranted: false } });
    expect(missing.scopes!.status).toBe('needs_action');
    expect(missing.scopes!.fix).toMatch(/reconnect|connect again/i);

    const errs = byId({ ...READY, google: { error: true }, permissions: { error: true }, crm: { error: true }, provider: { error: true }, storage: {}, verification: { errorKind: 'api_disabled' } });
    for (const id of ['google', 'scopes', 'permissions', 'crmSheet', 'crmSync', 'provider', 'storage']) expect(errs[id]!.status, id).toBe('error');

    const broken = byId({ ...READY, guards: { ...READY.guards, linkedinManualOnly: false } });
    expect(broken.guards!.status).toBe('error');
    for (const i of buildDiagnostics(READY)) expect(i.fix.length).toBeGreaterThan(5);
  });

  it('the built-in guards pass their self-test', () => {
    expect(guardSelfTest()).toEqual({ linkedinManualOnly: true, crmEndpointGuard: true });
  });
});

describe('redacted report', () => {
  it('contains no canary from any input', () => {
    // Canaries pushed into every free-text input the model accepts.
    const facts: DiagnosticFacts = {
      ...READY,
      build: { version: CANARIES.url, commit: CANARIES.token, builtAt: CANARIES.email },
      crm: { sheetConfigured: true, sheetTitle: `${CANARIES.sheetTitle} ${CANARIES.spreadsheetId} ${CANARIES.contact} ${CANARIES.email}`, mappingProblems: 1, jobs: ['paused'] },
      verification: { errorKind: `${CANARIES.clientId} ${CANARIES.profile}` },
    };
    const items = buildDiagnostics(facts);
    // The on-screen detail may show the worksheet title (as the CRM tab does)...
    expect(items.find((i) => i.id === 'crmSheet')!.detail).toContain(CANARIES.sheetTitle);
    // ...the report never does.
    const report = redactedReport(items, new Date('2026-12-19T12:00:00Z'));
    for (const [name, canary] of Object.entries(CANARIES)) expect(report, name).not.toContain(canary);
    expect(report).not.toMatch(/Canary|canary|SYNTHETIC|ya29|apps\.googleusercontent|linkedin|@/);
    expect(report).toContain('Generated: 2026-12-19');
    expect(report).toContain('version unknown; commit and build date not available in this build');
    expect(report).toContain('verification failed: other');
  });

  it('the scrubber removes canaries even if one slipped into a report line', () => {
    const text = scrubReport(Object.values(CANARIES).join(' | '));
    for (const [name, canary] of Object.entries(CANARIES)) {
      if (name === 'contact' || name === 'sheetTitle') continue; // plain words: kept out by construction, not by pattern
      expect(text, name).not.toContain(canary);
    }
  });

  it('a ready install yields a stable, readable report', () => {
    const report = redactedReport(buildDiagnostics(READY), new Date('2026-12-19T12:00:00Z'));
    expect(report).toContain('Overall: Ready');
    expect(report).toContain('- Build identity: Ready (version 0.1.0; commit 0123456789ab; built 2026-12-19T10:00:00Z)');
    expect(report).toContain('- Google connection: Ready (method webAuthFlow; connected)');
    expect(report).toContain('- Optional permissions: Ready (Google sign-in and API hosts granted; site access: 2 site(s))');
    expect(report).toContain('- Model provider: Ready (configured yes; API key absent; local-only on)');
    expect(report).toContain('- Privacy guards: Ready (LinkedIn manual-only active; CRM endpoint guard active; page text to external models blocked; screenshots to external models blocked)');
  });
});
