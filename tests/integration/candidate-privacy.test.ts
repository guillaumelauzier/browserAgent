/**
 * No candidate content leaves the candidate database (#342). Every candidate
 * request, refusals and storage failures included, runs through the real
 * router next to the real logger, audit log, CRM store, task repository and
 * diagnostics. Then every place that could hold or show a copy is read back
 * and searched for marker strings. Synthetic markers only.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from '../../src/agent/types';
import { IndexedDbTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { summarizePerformance } from '../../src/agent/perf/performanceSummary';
import { buildDiagnostics } from '../../src/background/diagnostics';
import { routeRequest, type RouterDeps } from '../../src/background/router';
import { CandidateService } from '../../src/candidate/service';
import { CANDIDATE_DB_NAME, CandidateStore, openCandidateDatabase } from '../../src/candidate/store';
import { CrmService } from '../../src/crm/service';
import { CrmStore } from '../../src/crm/store';
import { IndexedDbAuditLog } from '../../src/security/audit/AuditLog';
import { configureLogging, consoleSink, createLogger, recentLogs } from '../../src/shared/logging/logger';
import type { CandidateRequest } from '../../src/shared/types/candidateMessages';
import type { Envelope, UiRequest } from '../../src/shared/types/messages';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { SettingsStore } from '../../src/storage/settings/SettingsStore';
import { performanceReport } from '../../src/ui/components/agent/performanceReport';
import { collectDiagnostics } from '../../src/ui/components/diagnostics/collectDiagnostics';
import { buildDiagnostics as panelDiagnostics, redactedReport } from '../../src/ui/components/diagnostics/diagnosticsModel';
import { FakeSheet, HEADERS } from './crmFakes';

const MARK = 'zqxmarker';
const m = (what: string) => `${MARK} ${what}`;
const HASH = 'ab'.repeat(32);

/** Every record of every IndexedDB database, by database. */
async function dumpDatabases(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const { name } of await indexedDB.databases()) {
    const db = await new Promise<IDBDatabase>((ok, no) => {
      const r = indexedDB.open(name!);
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const all: unknown[] = [];
    for (const s of Array.from(db.objectStoreNames)) all.push(await new Promise((ok) => (db.transaction(s).objectStore(s).getAll().onsuccess = (e) => ok((e.target as IDBRequest).result))));
    out[name!] = JSON.stringify(all);
    db.close();
  }
  return out;
}

const TASK: TaskRecord = { id: 'task_synthetic', instruction: 'Read the synthetic page', status: 'completed', mode: 'supervised', variables: {}, completed: [], log: [{ at: 1, kind: 'result', text: 'done' }], stats: { actions: 1, verified: 1, unverified: 0, failed: 0, modelCalls: 0 }, createdAt: 1, updatedAt: 2 };

afterEach(() => {
  configureLogging({ level: 'info', sinks: [consoleSink] });
  vi.unstubAllGlobals();
});

describe('candidate content stays in the candidate database', () => {
  it('no log, audit entry, CRM record, task, report, diagnostics file, storage area or network call carries it', async () => {
    const consoleText: string[] = [];
    for (const k of ['debug', 'info', 'log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation((...a) => void consoleText.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : JSON.stringify(x))).join(' ')));
    configureLogging({ level: 'debug', sinks: [consoleSink] });
    const network = vi.fn(async () => Promise.reject(new Error('no network in this test')));
    vi.stubGlobal('fetch', network);

    const local: Record<string, unknown> = {};
    const area = { get: async (k: string) => (k in local ? { [k]: structuredClone(local[k]) } : {}), set: async (v: Record<string, unknown>) => void Object.assign(local, structuredClone(v)), remove: async (k: string) => void delete local[k] };
    let main: Promise<IDBDatabase> | undefined;
    const getMain = () => (main ??= openDatabase());
    const audit = new IndexedDbAuditLog(getMain);
    const tasks = new IndexedDbTaskRepository(getMain);
    await tasks.put(TASK);
    const settings = new SettingsStore(area);
    const crm = new CrmService({ store: new CrmStore(area), transport: () => new FakeSheet([HEADERS]), newId: () => 'synthetic-job', audit: (e) => audit.append(e) });
    const hub = { events: [] as unknown[], emit(e: unknown) { this.events.push(e); } };
    let candidateDb = openCandidateDatabase();
    const service = new CandidateService({ store: new CandidateStore(() => candidateDb) });
    const providerStatus = async () => ({ configured: false, status: 'not_configured', localOnly: false }) as never;
    const exportDiagnostics = () => buildDiagnostics({ build: { version: '0', commit: 'synthetic', date: 'synthetic' } as never, getSettings: () => settings.get(), providerStatus, listTasks: (n) => tasks.list(n), recentLogs });
    const deps = { audit, settings, hub, crm: { service: crm }, candidate: { service }, diagnostics: { export: exportDiagnostics } } as unknown as RouterDeps;

    const replies: Envelope<unknown>[] = [];
    const send = async <T,>(req: CandidateRequest | Record<string, unknown>): Promise<T> => {
      const r = await routeRequest(req as UiRequest, deps);
      replies.push(r);
      return (r.ok ? r.data : undefined) as T;
    };
    const source = { kind: 'owner', note: m('source') } as const;
    const fact = { kind: 'employment', texts: { en: m('employer'), fr: m('employeur') }, effectiveDate: '2020-01-01', uses: ['cv', 'cover_letter'], source } as const;

    // Every request type once, working.
    const { id: profileId } = await send<{ id: string }>({ type: 'candidateProfileCreate', name: m('person') });
    const saved = await send<{ id: string }>({ type: 'candidateFactSave', profileId, fact: { ...fact, uses: [...fact.uses] } });
    await send({ type: 'candidateFactVerify', profileId, id: saved.id, revision: 1 });
    const file = await send<{ id: string }>({ type: 'candidateAttachmentSave', profileId, kind: 'cv', file: { name: `${MARK}.pdf`, size: 3, sha256: HASH } });
    await send({ type: 'candidateAttachmentCheck', profileId, id: file.id, sha256: HASH });
    const imported = { fileName: `${MARK}.txt`, text: `skill: ${m('skill')}\npassword: ${MARK}secret`, language: 'en' };
    const plan = await send<{ digest: string }>({ type: 'candidateImportPreview', profileId, file: imported });
    await send({ type: 'candidateImportApply', profileId, file: imported, digest: plan.digest });
    const input = { kind: 'cover_letter', language: 'en', role: m('role'), employer: m('target'), listing: `- ${MARK}listing wanted`, exclude: [], attachmentIds: [file.id] };
    const preview = await send<{ digest: string }>({ type: 'candidateDraftPreview', profileId, input });
    const draft = await send<{ id: string }>({ type: 'candidateDraftSave', profileId, input, digest: preview.digest });
    await send({ type: 'candidateDraftExport', profileId, id: draft.id });
    await send({ type: 'candidateExport', profileId });
    await send({ type: 'candidateProfiles' });
    await send({ type: 'candidateProfileGet', profileId });
    expect(replies.map((r) => r.ok)).toEqual(replies.map(() => true));

    // Refusals and failures: the error the panel gets names no content.
    const from = replies.length;
    await send({ type: 'candidateFactSave', profileId, fact: { ...fact, texts: { en: `Password: ${MARK}secret` } } });
    await send({ type: 'candidateFactVerify', profileId, id: m('id'), revision: 1 });
    await send({ type: 'candidateDraftSave', profileId, input, digest: m('digest') });
    await send({ type: 'candidateAttachmentSave', profileId, kind: 'cv', file: { name: `${MARK} passport.pdf`, size: 3, sha256: HASH } });
    await send({ type: `candidate${MARK}` });
    const working = candidateDb;
    candidateDb = Promise.reject(new Error(`disk failure near ${m('record')}`));
    candidateDb.catch(() => undefined);
    await send({ type: 'candidateProfileGet', profileId });
    candidateDb = working;
    const errors = replies.slice(from);
    expect(errors.map((r) => r.ok)).toEqual(errors.map(() => false));
    expect(JSON.stringify(errors)).not.toContain(MARK);

    // Work in the other areas afterwards, so each of them has something to hold.
    createLogger('synthetic').info('after candidate work');
    await send({ type: 'updateSettings', patch: { executionMode: 'supervised' } });
    await send({ type: 'crmConfigure', retentionDays: 30 });
    await audit.append({ timestamp: 1, executionId: 'synthetic', initiator: 'user', actionType: 'listTabs', action: { type: 'listTabs' }, risk: 'low', outcome: 'success' });

    vi.stubGlobal('chrome', {
      runtime: { sendMessage: (r: UiRequest) => routeRequest(r, deps), getManifest: () => ({ version: '0.0.0' }) },
      storage: { local: { getBytesInUse: async () => 1 } },
      permissions: { getAll: async () => ({ origins: [] }), contains: async () => false },
    });
    vi.stubGlobal('navigator', { ...navigator, storage: { estimate: async () => ({ usage: 1, quota: 2 }) } });
    const databases = await dumpDatabases();
    const outside: Record<string, string> = {
      'log ring': JSON.stringify(recentLogs()),
      console: consoleText.join('\n'),
      'audit log': JSON.stringify(await audit.recent()),
      'CRM view': JSON.stringify(await crm.view()),
      'local storage (CRM, settings)': JSON.stringify(local),
      'panel events': JSON.stringify(hub.events),
      tasks: JSON.stringify(await tasks.list(10)),
      'diagnostics export': (await exportDiagnostics()).json,
      'diagnostics report': redactedReport(panelDiagnostics(await collectDiagnostics(false)), new Date(0)),
      'task report': performanceReport(summarizePerformance(TASK, 3), new Date(0)),
      ...Object.fromEntries(Object.entries(databases).filter(([name]) => name !== CANDIDATE_DB_NAME).map(([name, v]) => [`database ${name}`, v])),
    };
    for (const [where, text] of Object.entries(outside)) {
      expect(text.length, `${where} was read`).toBeGreaterThan(2);
      expect(text, where).not.toContain(MARK);
    }
    expect(network).not.toHaveBeenCalled();

    // The search does find markers where they belong, minus what must not be kept even there.
    expect(databases[CANDIDATE_DB_NAME]).toContain(m('employer'));
    expect(databases[CANDIDATE_DB_NAME]).not.toMatch(new RegExp(`${MARK}(secret|listing)`));

    await send({ type: 'candidateProfileDelete', profileId });
    expect(JSON.stringify(await dumpDatabases())).not.toContain(MARK);
  });
});

describe('module boundary: nothing else can read candidate data', () => {
  const ROOT = resolve(__dirname, '../..');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : /\.tsx?$/.test(n) ? [join(dir, n)] : []));
  const imports = (f: string) => [...readFileSync(f, 'utf8').matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.[^'"]+)['"]/g)].map((x) => relative(ROOT, resolve(f, '..', x[1]!)));
  const all = [...files(join(ROOT, 'src')), ...files(join(ROOT, 'extension'))].map((f) => ({ file: relative(ROOT, f), imports: imports(f) }));

  it('only the candidate routes, their message types, the Applications page and the composition root import it', () => {
    const users = all.filter((x) => !x.file.startsWith('src/candidate/') && !x.file.startsWith('src/ui/components/candidate/') && x.imports.some((i) => i.startsWith('src/candidate/'))).map((x) => x.file);
    expect(users.sort()).toEqual(['extension/background/index.ts', 'src/background/candidateRoutes.ts', 'src/shared/types/candidateMessages.ts', 'src/ui/pages/ApplicationsPage.tsx']);
  });

  it('it imports no model, network, CRM, page, log or audit code', () => {
    const used = new Set(all.filter((x) => x.file.startsWith('src/candidate/')).flatMap((x) => x.imports).filter((i) => !i.startsWith('src/candidate/')));
    expect([...used].sort()).toEqual(['src/security/credentials', 'src/shared/types/results', 'src/storage/indexeddb/db', 'src/storage/memory/importFile']);
  });
});
