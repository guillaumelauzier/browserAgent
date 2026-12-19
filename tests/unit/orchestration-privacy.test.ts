/**
 * #44: private orchestration configuration stays local. Synthetic canaries
 * (every value contains "canary" and is fictional) must never reach logs,
 * diagnostics, refused exports, import errors or provider-unrelated sinks.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { configureLogging, consoleSink, createLogger, recentLogs, type LogRecord } from '../../src/shared/logging/logger';
import {
  BACKUP_WARNING,
  PRIVATE_FIELD_INVENTORY,
  PrivacyError,
  exportRegistryBackup,
  findPrivateLeaks,
  importRegistryBackup,
  redactPrivate,
  redactValue,
} from '../../src/research/orchestration/privacy';
import { createProject, resolveResearcher, validateRegistry, type CoordinatorGeneration, type RegistryProject } from '../../src/research/orchestration/registry';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { restrictStorageToTrustedContexts } from '../../src/shared/privacy/storageAccess';
import { compileAllowlist, scanText } from '../../scripts/privateScan.mjs';

const ROOT = resolve(import.meta.dirname, '../..');

const CANARY = {
  coord: 'https://chatgpt.com/c/fixture-canary-coord-SECRET1',
  coordArchived: 'https://chatgpt.com/c/fixture-canary-coord-OLDGEN0',
  coordNext: 'https://chatgpt.com/c/fixture-canary-coord-ROLLOVER2',
  perplexity: 'https://www.perplexity.ai/search/fixture-canary-px-SECRET3',
  gemini: 'https://gemini.google.com/u/1/app/fixture-canary-gm-SECRET4',
  folder: 'fixtureCanaryFolderSECRET05',
  sheet: 'fixtureCanarySheetSECRET0006',
  folderUrl: 'https://drive.google.com/drive/folders/fixtureCanaryFolderSECRET05',
  sheetUrl: 'https://docs.google.com/spreadsheets/d/fixtureCanarySheetSECRET0006/edit#gid=0',
  prompt: 'CANARY-MASTER-PROMPT: research the canary topic in depth',
};
const CANARIES = [
  'canary-coord-SECRET1',
  'canary-coord-OLDGEN0',
  'canary-coord-ROLLOVER2',
  'canary-px-SECRET3',
  'canary-gm-SECRET4',
  CANARY.folder,
  CANARY.sheet,
  'CANARY-MASTER-PROMPT',
];

const T0 = Date.UTC(2026, 11, 1);

function canaryProject(id = 'prj-canary', tag = ''): RegistryProject {
  return createProject(
    {
      id,
      name: `Canary project ${tag}`,
      coordinatorUrl: tag ? `https://chatgpt.com/c/fixture-canary-coord-${tag}` : CANARY.coord,
      researchers: [
        { provider: 'perplexity', conversationUrl: tag ? `https://www.perplexity.ai/search/fixture-canary-px-${tag}` : CANARY.perplexity, role: 'Market scan' },
        { provider: 'gemini', conversationUrl: tag ? `https://gemini.google.com/u/1/app/fixture-canary-gm-${tag}` : CANARY.gemini, role: 'Primary sources', account: { index: 1 } },
      ],
      drive: { folderId: CANARY.folder, registerSpreadsheetId: CANARY.sheet, registerRange: 'Register!A1:H' },
    },
    T0,
  );
}

const leaksIn = (text: string) => findPrivateLeaks(text, CANARIES);

afterEach(() => configureLogging({ sinks: [] }));

describe('redaction (#44)', () => {
  it('replaces every private URL kind with a placeholder and keeps other text', () => {
    const text = `coord ${CANARY.coord}, px ${CANARY.perplexity}; gm ${CANARY.gemini}. folder ${CANARY.folderUrl} sheet ${CANARY.sheetUrl} ok https://example.com/page`;
    const out = redactPrivate(text);
    expect(leaksIn(out)).toEqual([]);
    expect(out).toContain('[private:chatgpt-conversation],');
    expect(out).toContain('[private:perplexity-conversation];');
    expect(out).toContain('[private:gemini-conversation].');
    expect(out).toContain('[private:drive-folder]');
    expect(out).toContain('[private:google-spreadsheet]');
    expect(out).toContain('https://example.com/page');
  });

  it('redacts scheme-less URLs, project URLs and Drive ids next to a key, but not bare origins', () => {
    expect(redactPrivate('see chatgpt.com/g/g-p-canary0001/project')).toBe('see [private:chatgpt-project]');
    expect(redactPrivate('folderId=canaryFolderSECRET05 and "registerSpreadsheetId": "canarySheetSECRET0006"')).not.toMatch(/canary(Folder|Sheet)/);
    expect(redactPrivate('Open https://chatgpt.com/ or gemini.google.com to sign in.')).toBe('Open https://chatgpt.com/ or gemini.google.com to sign in.');
  });

  it('deep-redacts structured data: private keys, nested values, arrays, errors and cycles', () => {
    const p = canaryProject();
    const data: Record<string, unknown> = {
      project: p.id,
      coordinatorUrl: CANARY.coord,
      masterPrompt: CANARY.prompt,
      nested: { list: [CANARY.perplexity, { conversationUrl: CANARY.gemini }], folderId: CANARY.folder },
      error: new Error(`could not open ${CANARY.folderUrl}`),
      registry: p,
      count: 3,
      enabled: true,
    };
    data.self = data;
    const out = redactValue(data);
    const json = JSON.stringify(out);
    expect(leaksIn(json)).toEqual([]);
    expect(json).not.toContain('Market scan');
    expect((out as Record<string, unknown>).project).toBe('prj-canary');
    expect((out as Record<string, unknown>).count).toBe(3);
    expect((out as Record<string, unknown>).masterPrompt).toBe('[private]');
    expect((out as Record<string, unknown>).self).toBe('[circular]');
    // The input is not modified.
    expect(data.coordinatorUrl).toBe(CANARY.coord);
  });

  it('finds leaks with a preview that does not reveal the identifier', () => {
    const leaks = findPrivateLeaks(`x ${CANARY.coord} y`, ['SECRET1']);
    expect(leaks.map((l) => l.kind).sort()).toEqual(['canary', 'chatgpt-conversation']);
    expect(JSON.stringify(leaks)).not.toContain('SECRET1');
  });
});

describe('logger never outputs private configuration (#44)', () => {
  it('redacts messages and data on the console and in the ring buffer', () => {
    const spies = (['info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    configureLogging({ sinks: [consoleSink] });
    const log = createLogger('privacy-test');
    log.info(`opened ${CANARY.coord}`, { url: CANARY.perplexity, prompt: CANARY.prompt });
    log.warn('step failed', { error: `timeout at ${CANARY.gemini} writing ${CANARY.folderUrl}`, drive: { folderId: CANARY.folder } });
    log.error(`register ${CANARY.sheetUrl} unreachable`, { project: canaryProject() });
    const printed = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(printed.length).toBeGreaterThan(50);
    expect(leaksIn(printed)).toEqual([]);
    expect(leaksIn(JSON.stringify(recentLogs()))).toEqual([]);
  });

  it('redacts before custom sinks (diagnostics) see the record', () => {
    const records: LogRecord[] = [];
    configureLogging({ sinks: [(r) => records.push(r)] });
    createLogger('diag').warn(`diagnostic ${CANARY.coord}`, { config: { coordinatorUrl: CANARY.coord, researchers: [CANARY.perplexity] } });
    expect(records).toHaveLength(1);
    expect(leaksIn(JSON.stringify(records))).toEqual([]);
  });
});

describe('local backup export/import (#44)', () => {
  it('refuses to export without explicit owner confirmation', () => {
    expect(() => exportRegistryBackup([canaryProject()], { ownerConfirmed: false })).toThrow(PrivacyError);
    // A truthy non-boolean is not a confirmation either.
    expect(() => exportRegistryBackup([canaryProject()], { ownerConfirmed: 'yes' as unknown as boolean })).toThrow(/explicit confirmation/);
    try {
      exportRegistryBackup([canaryProject()], { ownerConfirmed: false });
    } catch (e) {
      expect(leaksIn(String((e as Error).message))).toEqual([]);
    }
  });

  it('exports with a prominent warning and a git-ignored file name, and round-trips', () => {
    const projects = [canaryProject(), canaryProject('prj-canary-b', 'B0002')];
    const out = exportRegistryBackup(projects, { ownerConfirmed: true, now: T0 });
    expect(out.warning).toBe(BACKUP_WARNING);
    expect(out.warning).toMatch(/Do not share it/);
    expect(out.warning).toMatch(/commit/);
    expect(out.fileName).toBe('bia-registry-backup-2026-12-01.json');
    expect(JSON.parse(out.json).warning).toBe(BACKUP_WARNING);
    // The backup is the private data, kept for the owner: it does contain the URLs.
    expect(out.json).toContain(CANARY.coord);
    const back = importRegistryBackup(out.json);
    expect(back).toEqual({ ok: true, projects });
  });

  it('rejects an invalid or conflicting backup atomically, without echoing private URLs', () => {
    const good = canaryProject();
    const bad = { ...canaryProject('prj-canary-c', 'C0003'), researchers: [] as RegistryProject['researchers'] };
    bad.coordinator = { ...bad.coordinator, active: { ...bad.coordinator.active, conversationUrl: CANARY.perplexity } };
    const backup = JSON.parse(exportRegistryBackup([good, bad], { ownerConfirmed: true, now: T0 }).json) as { projects: unknown[] };
    const res = importRegistryBackup(JSON.stringify(backup));
    expect(res.ok).toBe(false);
    expect('projects' in res).toBe(false);
    if (!res.ok) expect(leaksIn(res.errors.join('\n'))).toEqual([]);

    // Duplicate project IDs: refused as a whole.
    const dup = exportRegistryBackup([good, canaryProject('prj-canary', 'D0004')], { ownerConfirmed: true, now: T0 }).json;
    expect(importRegistryBackup(dup).ok).toBe(false);

    // A conversation already used by another existing project: refused as a whole.
    const other = canaryProject('prj-existing', 'E0005');
    const clash = { ...canaryProject('prj-new', 'F0006') };
    clash.coordinator = { ...clash.coordinator, active: { ...clash.coordinator.active, conversationUrl: other.coordinator.active.conversationUrl } };
    const clashJson = exportRegistryBackup([canaryProject('prj-fine', 'G0007'), clash], { ownerConfirmed: true, now: T0 }).json;
    const r = importRegistryBackup(clashJson, [other]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(' ')).toMatch(/same conversation/);

    // Malformed input never throws.
    expect(importRegistryBackup('{not json').ok).toBe(false);
    expect(importRegistryBackup(JSON.stringify({ format: 'other' })).ok).toBe(false);
    expect(importRegistryBackup(JSON.stringify({ format: 'bia-registry-backup', version: 1, projects: [{ id: 'x' }] })).ok).toBe(false);
  });
});

describe('rollover and cross-project isolation (#44)', () => {
  it('a coordinator rollover writes the new URL to the local store only, never to log lines', async () => {
    const records: LogRecord[] = [];
    configureLogging({ sinks: [(r) => records.push(r)] });
    const log = createLogger('rollover');
    const store = new MemoryRegistryStore();
    const p0 = await store.save(canaryProject(), null);

    // Simulated rollover (#31): archive the active generation, activate a new conversation.
    const archived: CoordinatorGeneration = { ...p0.coordinator.active, state: 'archived', archivedAt: T0 + 1, archiveReason: 'rollover' };
    const next: RegistryProject = {
      ...p0,
      coordinator: { active: { generation: 2, conversationUrl: CANARY.coordNext, state: 'active', activatedAt: T0 + 1 }, archived: [archived] },
      updatedAt: T0 + 1,
    };
    log.info(`coordinator rollover to ${CANARY.coordNext}`, { from: archived.conversationUrl, to: CANARY.coordNext, generation: 2 });
    const p1 = await store.save(next, p0.revision);

    expect(p1.coordinator.active.conversationUrl).toBe(CANARY.coordNext);
    expect(p1.coordinator.archived[0]!.conversationUrl).toBe(CANARY.coord);
    expect((await store.get(p1.id))!.coordinator.active.conversationUrl).toBe(CANARY.coordNext);
    expect(leaksIn(JSON.stringify(records))).toEqual([]);
    expect(records[0]!.data).toEqual({ from: '[private:chatgpt-conversation]', to: '[private:chatgpt-conversation]', generation: 2 });
  });

  it('another project can neither reuse nor resolve this project’s conversations', () => {
    const a = canaryProject();
    const b = canaryProject('prj-canary-b', 'B0002');
    expect(validateRegistry([a, b])).toEqual([]);
    const thief = { ...b, researchers: [{ ...b.researchers[0]!, conversationUrl: CANARY.perplexity }] };
    expect(validateRegistry([a, thief]).join(' ')).toMatch(/same conversation/);
    expect(() => resolveResearcher([a, b], b.id, a.researchers[0]!.id)).toThrow();
  });
});

describe('storage stays local and restricted (#44)', () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? sourceFiles(p) : /\.(ts|tsx|mts|js|mjs|json|html)$/.test(name) ? [p] : [];
    });
  }

  it('no extension source uses chrome.storage.sync', () => {
    const offenders = [...sourceFiles(join(ROOT, 'src')), ...sourceFiles(join(ROOT, 'extension'))].filter((f) => {
      // Code only: comments may name the prohibited API.
      const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
      return /storage\s*\.\s*sync\b|storage\[\s*['"]sync['"]\s*\]/.test(code);
    });
    expect(offenders).toEqual([]);
  });

  it('the manifest grants no permission that would sync or upload configuration', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'extension/manifest.json'), 'utf8')) as { permissions?: string[]; content_scripts?: unknown };
    expect(manifest.permissions ?? []).not.toContain('cookies');
    expect(manifest.permissions ?? []).not.toContain('unlimitedStorage');
  });

  it('restricts local and session storage to trusted contexts, tolerating refusal', async () => {
    const calls: string[] = [];
    const res = await restrictStorageToTrustedContexts({
      local: {
        setAccessLevel: async () => {
          calls.push('local');
          throw new Error('This StorageArea is not available for setting access level');
        },
      },
      session: { setAccessLevel: async (o) => void calls.push(`session:${o.accessLevel}`) },
    });
    expect(calls).toEqual(['local', 'session:TRUSTED_CONTEXTS']);
    expect(res).toEqual([
      { area: 'local', restricted: false, reason: 'This StorageArea is not available for setting access level' },
      { area: 'session', restricted: true },
    ]);
    expect(await restrictStorageToTrustedContexts({})).toEqual([
      { area: 'local', restricted: false, reason: 'setAccessLevel is not available' },
      { area: 'session', restricted: false, reason: 'setAccessLevel is not available' },
    ]);
  });

  it('the background worker applies the restriction at start-up', () => {
    expect(readFileSync(join(ROOT, 'extension/background/index.ts'), 'utf8')).toMatch(/restrictStorageToTrustedContexts\(\{ local: chrome\.storage\.local, session: chrome\.storage\.session \}\)/);
  });

  it('the inventory names every private registry field', () => {
    const paths = PRIVATE_FIELD_INVENTORY.map((e) => e.path).join('\n');
    for (const f of ['coordinator.active.conversationUrl', 'coordinator.archived[].conversationUrl', 'researchers[].conversationUrl', 'drive.folderId', 'drive.registerSpreadsheetId', 'drive.libraryFolderIds', 'config.coordinatorUrl', 'config.driveFolderId', 'orchestrationPrompts']) {
      expect(paths).toContain(f);
    }
  });
});

describe('repository scanner (#44)', () => {
  // Built at run time so this file itself never contains a real-looking private URL.
  const realLooking = {
    chatgpt: ['https://chatgpt.com/c/', '6f1d2a9b', 'Q7kLmZ3x'].join(''),
    gpt: ['https://chatgpt.com/g/', 'g-p-Zx81kq', '/c/', 'Hn38Wq2Lp'].join(''),
    perplexity: ['https://www.perplexity.ai/search/', 'qX7Lm2Nz', 'Rk4Bv'].join(''),
    gemini: ['https://gemini.google.com/u/2/app/', 'b7e1c94f', '02da'].join(''),
    folder: ['https://drive.google.com/drive/folders/', '1Qz8Lk', 'Wm4Np7Rt'].join(''),
    sheet: ['https://docs.google.com/spreadsheets/d/', '1Hb7Xq', 'Pz2Kd9Vw'].join(''),
    openai: ['sk-', 'Ab12Cd34Ef56Gh78Ij90Kl'].join(''),
    github: ['ghp_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join(''),
    googleKey: ['AIza', 'Sy0123456789abcdefghijklmnopqrstuvw'].join(''),
    privateKey: ['-----BEGIN ', 'PRIVATE KEY-----'].join(''),
  };

  it('flags every real-looking private URL and secret with a redacted preview', () => {
    const text = Object.values(realLooking).join('\n');
    const findings = scanText(text);
    expect(new Set(findings.map((f) => f.line)).size).toBe(Object.keys(realLooking).length);
    const out = JSON.stringify(findings);
    for (const v of Object.values(realLooking)) expect(out).not.toContain(v.slice(-8));
  });

  it('accepts fictional fixtures and exact allow-listed ids, and always reports canaries', () => {
    expect(scanText(`${CANARY.coord}\nhttps://chatgpt.com/c/fixture-p-coord-1\nhttps://docs.google.com/document/d/…`)).toEqual([]);
    const allow = compileAllowlist([{ literal: '6f1d2a9bQ7kLmZ3x', reason: 'synthetic' }]);
    expect(scanText(realLooking.chatgpt, { allow })).toEqual([]);
    // An allow-list entry is exact: a different id is still flagged.
    expect(scanText(`${realLooking.chatgpt}9`, { allow })).toHaveLength(1);
    expect(scanText(`x ${CANARY.coord}`, { canaries: ['canary-coord-SECRET1'] }).map((f) => f.kind)).toEqual(['canary']);
    expect(() => compileAllowlist([{ literal: 'x', reason: '' }])).toThrow(/reason/);
  });

  it('the committed allow-list has a reason for every entry and only exact literals', () => {
    const list = JSON.parse(readFileSync(join(ROOT, 'scripts/private-data-allowlist.json'), 'utf8')) as { entries: { literal?: string; pattern?: string; reason: string }[] };
    expect(() => compileAllowlist(list.entries)).not.toThrow();
    for (const e of list.entries) expect(typeof e.literal).toBe('string');
  });

  it('.gitignore keeps local configuration and backups out of the repository', () => {
    const ignore = readFileSync(join(ROOT, '.gitignore'), 'utf8');
    for (const p of ['*.local.json', 'local-config/', '*-registry-backup*.json', '.env*']) expect(ignore).toContain(p);
  });

  it('CI runs the private-data scan', () => {
    expect(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')).toContain('npm run scan:private');
  });
});
