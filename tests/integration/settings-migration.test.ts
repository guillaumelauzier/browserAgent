/**
 * chrome.storage.local shape compatibility (#5, audit item 90; prep for 103
 * "update without config loss").
 *
 * Settings objects saved by every older settings shape (git history of
 * src/shared/types/settings.ts) load through SettingsStore with the new
 * fields defaulted (consent-sensitive ones off) and no stored value lost, and
 * survive the next save. Same for the CRM state (version 1), whose shape grew
 * `sheetIntents` after the first CRM release. IndexedDB upgrades are covered
 * in indexeddb-migration.test.ts.
 *
 * Synthetic data only; no browser and no network.
 */
import { describe, expect, it } from 'vitest';
import { CrmStore, DEFAULT_CRM_CONFIG, memoryArea } from '../../src/crm/store';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';
import { SettingsStore } from '../../src/storage/settings/SettingsStore';

const T0 = 1_700_000_000_000;

// ---------------------------------------------------------------------------
// chrome.storage.local: settings
// ---------------------------------------------------------------------------

/**
 * Settings objects as the builds of each era saved them (every save goes
 * through sanitize, so a stored object has every field of its era). Values
 * differ from today's defaults wherever possible, so a lost value shows.
 */
const HISTORICAL_SETTINGS: { commit: string; era: string; stored: Record<string, unknown> }[] = [
  {
    commit: '59fcecb',
    era: 'M0/M1: no agent limits',
    stored: {
      executionMode: 'assisted',
      domainPolicy: { mode: 'allowlist', allow: ['example.com', '*.example.org'], block: ['blocked.example'] },
      privacy: { allowExternalModelText: true, allowExternalModelScreenshots: false },
      approvalTimeoutMs: 120_000,
      defaultActionTimeoutMs: 20_000,
    },
  },
  {
    commit: '43ccb44',
    era: 'M2: two agent limits',
    stored: {
      executionMode: 'autonomous',
      domainPolicy: { mode: 'open', allow: [], block: ['blocked.example'] },
      privacy: { allowExternalModelText: true, allowExternalModelScreenshots: true },
      approvalTimeoutMs: 600_000,
      defaultActionTimeoutMs: 30_000,
      agent: { maxActionsPerTask: 40, maxDecisionsPerStep: 10 },
    },
  },
  {
    commit: '5f8b351',
    era: '#20: five agent limits',
    stored: {
      executionMode: 'supervised',
      domainPolicy: { mode: 'allowlist', allow: ['example.com'], block: [] },
      privacy: { allowExternalModelText: false, allowExternalModelScreenshots: false },
      approvalTimeoutMs: 60_000,
      defaultActionTimeoutMs: 5_000,
      agent: { maxActionsPerTask: 200, maxDecisionsPerStep: 50, maxModelCallsPerTask: 300, maxTabsPerTask: 3, maxTaskMinutes: 90 },
    },
  },
  {
    commit: '975f7bc',
    era: '#15: screenshot consent origin',
    stored: {
      executionMode: 'supervised',
      domainPolicy: { mode: 'open', allow: [], block: [] },
      privacy: { allowExternalModelText: true, allowExternalModelScreenshots: true, screenshotConsentOrigin: 'https://api.example.com' },
      approvalTimeoutMs: 300_000,
      defaultActionTimeoutMs: 15_000,
      agent: { maxActionsPerTask: 80, maxDecisionsPerStep: 25, maxModelCallsPerTask: 150, maxTabsPerTask: 5, maxTaskMinutes: 45 },
    },
  },
  {
    commit: 'a3ba865',
    era: '#10: project memory',
    stored: {
      executionMode: 'assisted',
      domainPolicy: { mode: 'open', allow: [], block: [] },
      privacy: { allowExternalModelText: true, allowExternalModelScreenshots: false },
      approvalTimeoutMs: 300_000,
      defaultActionTimeoutMs: 15_000,
      agent: { maxActionsPerTask: 80, maxDecisionsPerStep: 25, maxModelCallsPerTask: 150, maxTabsPerTask: 5, maxTaskMinutes: 30 },
      memory: { enabled: true },
    },
  },
  {
    commit: 'baafbdd',
    era: '#3: local OCR consent',
    stored: {
      executionMode: 'supervised',
      domainPolicy: { mode: 'open', allow: [], block: [] },
      privacy: { allowExternalModelText: false, allowExternalModelScreenshots: false, allowLocalOcr: true },
      approvalTimeoutMs: 300_000,
      defaultActionTimeoutMs: 15_000,
      agent: { maxActionsPerTask: 80, maxDecisionsPerStep: 25, maxModelCallsPerTask: 150, maxTabsPerTask: 5, maxTaskMinutes: 30 },
      memory: { enabled: false },
    },
  },
  {
    commit: 'c6c4e8d',
    era: '#11: delegation (before performance profiles)',
    stored: {
      executionMode: 'supervised',
      domainPolicy: { mode: 'open', allow: [], block: [] },
      privacy: { allowExternalModelText: true, allowExternalModelScreenshots: false, allowLocalOcr: false },
      approvalTimeoutMs: 300_000,
      defaultActionTimeoutMs: 15_000,
      agent: { maxActionsPerTask: 80, maxDecisionsPerStep: 25, maxModelCallsPerTask: 150, maxTabsPerTask: 5, maxTaskMinutes: 30, delegation: { enabled: true } },
      memory: { enabled: true },
    },
  },
];

/** Deep merge of `stored` over the current defaults: what a lossless load must return. */
function expectedLoad(stored: Record<string, unknown>): Record<string, unknown> {
  const d = structuredClone(DEFAULT_SETTINGS) as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(stored)) {
    d[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...(d[k] as object), ...(v as object) } : v;
  }
  return d;
}

describe('chrome.storage.local settings saved by older builds', () => {
  it.each(HISTORICAL_SETTINGS)('$commit ($era) loads with defaults filled and no stored value lost', async ({ stored }) => {
    const area = memoryArea();
    area.data.settings = structuredClone(stored);
    const store = new SettingsStore(area);

    const loaded = await store.get();
    expect(loaded).toEqual(expectedLoad(stored));

    // Fields added after this era get today's defaults; consent and opt-ins stay off unless stored on.
    const p = stored.privacy as Record<string, unknown>;
    expect(loaded.privacy.allowLocalOcr).toBe(p.allowLocalOcr === true);
    expect(loaded.memory.enabled).toBe((stored.memory as { enabled?: boolean } | undefined)?.enabled === true);
    expect(loaded.agent.delegation?.enabled === true).toBe((stored.agent as { delegation?: { enabled: boolean } } | undefined)?.delegation?.enabled === true);
    expect(loaded.performance).toEqual({ profile: 'balanced' });
    for (const k of ['maxActionsPerTask', 'maxDecisionsPerStep', 'maxModelCallsPerTask', 'maxTabsPerTask', 'maxTaskMinutes'] as const) {
      expect(Number.isFinite(loaded.agent[k])).toBe(true);
    }

    // The next save (any settings change) keeps every stored value and writes the full current shape.
    await store.update({});
    const saved = area.data.settings as Record<string, unknown>;
    expect(saved).toEqual(expectedLoad(stored));
    const reread = await new SettingsStore(area).get();
    expect(reread).toEqual(loaded);
  });

  it('nothing stored yet loads as the current defaults', async () => {
    expect(await new SettingsStore(memoryArea()).get()).toEqual(DEFAULT_SETTINGS);
  });
});

// ---------------------------------------------------------------------------
// chrome.storage.local: CRM state (version 1)
// ---------------------------------------------------------------------------

describe('chrome.storage.local CRM state saved by older builds', () => {
  /** The first CRM release (d7d0c3a) stored version 1 without `sheetIntents`. */
  const firstRelease = () => ({
    version: 1,
    config: {
      sheet: { spreadsheetId: 'Synthetic0000SpreadsheetId', sheetId: 0, sheetTitle: 'Example contacts', spreadsheetTitle: 'Synthetic CRM' },
      schema: { headerRow: 1, columns: { name: 'Name', company: 'Company', profileUrl: 'Profile' } },
      retention: { days: 30 },
      taxonomy: { segments: [{ id: 'seg-synthetic', label: 'Synthetic segment', rules: [] }] },
      batchRows: 10,
    },
    queue: [{ id: 'rq-synthetic-1', contactId: 'crm:synthetic-1', status: 'pending' }],
    captures: [{ id: 'cap-synthetic-1', contactId: 'crm:synthetic-1', fields: { name: 'Example Person' }, capturedAt: T0 }],
    inputs: { 'crm:synthetic-1': { role: 'Example role', company: 'Example Co' } },
    owned: [{ contactId: 'crm:synthetic-1', row: 2, column: 'Name', color: { red: 1 } }],
    jobs: [
      { id: 'sync-synthetic-1', status: 'completed', createdAt: T0, updatedAt: T0 + 1, intents: [], plans: [], cursor: 0, issues: [], approvals: [], results: [] },
      { id: 'sync-synthetic-2', status: 'running', createdAt: T0 + 2, updatedAt: T0 + 3, intents: [{ id: 'int-synthetic', status: 'pending', rows: [] }], plans: [], cursor: 0, issues: [], approvals: [], results: [] },
    ],
  });

  it('a version 1 state without sheetIntents loads with every record kept', async () => {
    const area = memoryArea();
    const stored = firstRelease();
    area.data.crm = structuredClone(stored);
    const s = await new CrmStore(area).load();

    expect(s.version).toBe(1);
    expect(s.sheetIntents).toEqual([]);
    expect(s.config).toEqual(stored.config);
    expect(s.queue).toEqual(stored.queue);
    expect(s.captures).toEqual(stored.captures);
    expect(s.inputs).toEqual(stored.inputs);
    expect(s.owned).toEqual(stored.owned);
    expect(s.jobs[0]).toEqual(stored.jobs[0]);
    // Existing startup behaviour: a sync left running is never resumed on its own.
    expect(s.jobs[1]).toEqual({ ...stored.jobs[1], status: 'needs_reconciliation' });
    // Loading does not write.
    expect(area.data.crm).toEqual(stored);
  });

  it('a version 1 config missing a field gets the default for it only', async () => {
    const area = memoryArea();
    const stored = firstRelease();
    const { batchRows: _dropped, ...config } = stored.config;
    area.data.crm = { ...structuredClone(stored), config };
    const s = await new CrmStore(area).load();
    expect(s.config).toEqual({ ...config, batchRows: DEFAULT_CRM_CONFIG.batchRows });
  });

  it('a state from an unknown version is not read (documented in docs/UPDATING.md) and not overwritten by loading', async () => {
    const area = memoryArea();
    const newer = { ...firstRelease(), version: 2, futureField: ['Synthetic'] };
    area.data.crm = structuredClone(newer);
    const s = await new CrmStore(area).load();
    expect(s.captures).toEqual([]);
    expect(area.data.crm).toEqual(newer);
  });
});
