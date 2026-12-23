/** The issue publisher of #356 on a mock GitHub, with real stores on fake-indexeddb. Synthetic; nothing reaches GitHub. */
import { GITHUB_API } from '../../../src/integrations/github/GitHubClient';
import { GitHubTokenStore } from '../../../src/integrations/github/GitHubTokenStore';
import type { RawObservation } from '../../../src/qa/findings/contract';
import { IssuePublisher, type PreviewInput } from '../../../src/qa/issues/IssuePublisher';
import { IssueStore, openQaIssuesDatabase } from '../../../src/qa/issues/IssueStore';
import { LocalProjectRepositories } from '../../../src/qa/issues/projectRepository';
import { RetestService } from '../../../src/qa/retest/RetestService';
import { RetestStore, openQaRetestsDatabase } from '../../../src/qa/retest/RetestStore';
import { QaReportStore, openQaDatabase } from '../../../src/qa/store/QaReportStore';
import { MemoryAuditLog } from '../../../src/security/audit/AuditLog';
import type { KeyValueArea } from '../../../src/storage/settings/SettingsStore';
import { createMockGitHub } from '../../e2e/mockGitHub.mjs';
import { PROJECT, kept } from './observations';
import { makeRun, mixedObservations } from './reportRun';

export const REPO = 'example-org/shop-site';
export const OTHER_REPO = 'example-org/blog-site';
export const OTHER_PROJECT = 'qp_00000000000000000000000000000356';
/** Built here so that no scanner takes it for a real token. */
export const token = (name: string) => ['github', 'pat', `SYNTHETIC${name}`].join('_');

export const START = Date.UTC(2026, 0, 10, 12, 0, 0);

export function memoryArea(): KeyValueArea & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return { data, get: async (k) => (k in data ? { [k]: structuredClone(data[k]) } : {}), set: async (items) => void Object.assign(data, structuredClone(items)) };
}

let databases = 0;

export async function issueHarness(over: Partial<RawObservation> = {}) {
  const clock = { now: START };
  const now = () => clock.now;
  const github = createMockGitHub(GITHUB_API);
  github.state.now = now;
  github.state.tokens[token('owner')] = { id: 7, login: 'synthetic-owner', canWrite: true };
  github.state.tokens[token('second')] = { id: 8, login: 'synthetic-second', canWrite: true };
  github.state.tokens[token('reader')] = { id: 7, login: 'synthetic-owner', canWrite: false };
  github.addRepo(REPO, { labels: ['Bug', 'qa'] });
  github.addRepo(OTHER_REPO);

  const n = ++databases;
  const qaDb = openQaDatabase(`issues-qa-${n}`);
  const issuesDb = openQaIssuesDatabase(`issues-${n}`);
  const runs = new QaReportStore({ getDb: () => qaDb, now });
  const run = await makeRun({}, mixedObservations(over));
  await runs.saveRun(run);
  await runs.saveRun(await makeRun({ id: 'run-2' }, [kept({ ...over, id: 'obs-1', runId: 'run-2', projectKey: OTHER_PROJECT })]));

  const retestsDb = openQaRetestsDatabase(`issues-retests-${n}`);
  const retestStore = new RetestStore(() => retestsDb);
  const retests = new RetestService({ runs, store: retestStore, loadPrivateAddresses: async () => undefined, now });
  const area = memoryArea();
  const tokens = new GitHubTokenStore(area, GITHUB_API);
  const targets = new LocalProjectRepositories(area);
  await tokens.set(token('owner'));
  await targets.set(PROJECT, REPO, ['bug', 'missing-label']);
  await targets.set(OTHER_PROJECT, OTHER_REPO, []);
  const audit = new MemoryAuditLog();
  const store = new IssueStore(() => issuesDb);
  const access = { granted: true };
  const headers: Headers[] = [];
  const fetchMock = async (url: string, init: RequestInit): Promise<Response> => {
    const sent = new Headers(init.headers);
    headers.push(sent);
    const r = github.handle(init.method ?? 'GET', url, sent.get('authorization') ?? undefined, init.body ? await new Response(init.body).json() : undefined);
    if (!r) throw new TypeError('Synthetic connection failure');
    return new Response(JSON.stringify(r.json), { status: r.status, headers: r.headers });
  };
  /** A new publisher on the same storage is what a restarted worker has. */
  const start = (fetch = fetchMock) => new IssuePublisher({ runs, retests, store, targets, tokens, audit, hasAccess: async () => access.granted, loadPrivateAddresses: async () => undefined, now, github: { fetch, timeoutMs: 50 } });
  const find = (component: string) => [...run.snapshot.defects, ...run.snapshot.hypotheses, ...run.snapshot.untested].find((f) => f.component === component)!.fingerprint;
  const fingerprints = { checkout: find('checkout-form'), menu: find('menu'), hero: find('hero'), refund: find('refund-form'), second: (await runs.getRun('run-2')).run.snapshot.defects[0]!.fingerprint };
  const input = (more: Partial<PreviewInput> = {}): PreviewInput => ({ runId: 'run-1', fingerprint: fingerprints.checkout, action: 'create', evidence: [], notSame: [], ...more });
  return { clock, retests, retestStore, github, runs, run, tokens, targets, audit, store, area, access, headers, fetchMock, start, publisher: start(), fingerprints, input };
}
export type IssueHarness = Awaited<ReturnType<typeof issueHarness>>;

export const created = (h: IssueHarness) => h.github.record.created;
export const posts = (h: IssueHarness) => h.github.record.requests.filter((r) => r.method !== 'GET');
