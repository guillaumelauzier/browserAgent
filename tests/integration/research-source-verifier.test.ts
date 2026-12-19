import { describe, expect, it, vi } from 'vitest';
import { routeResearch, type ResearchDeps } from '../../src/background/researchRoutes';
import type { ContentPort } from '../../src/browser/content-bridge/ContentBridge';
import type { NavigationPort } from '../../src/browser/navigation/NavigationController';
import type { TabsPort } from '../../src/browser/tabs/TabManager';
import { ResearchProjects } from '../../src/research/ResearchProjects';
import { MemoryResearchRepository } from '../../src/research/ResearchRepository';
import type { SessionRegistry } from '../../src/research/SessionRegistry';
import { BrowserSourceReader, SourceVerifier, type PageStatusProbe, type SourceCheckRun } from '../../src/research/SourceVerifier';
import type { ResearchAssignment, ResearchProject, ResearchResponse } from '../../src/research/types';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import type { DomainPolicySettings } from '../../src/shared/types/settings';
import { AgentError, type TabInfo } from '../../src/shared/types/results';

/* Synthetic fixtures only: example.* hosts, invented page text, mock tabs. Nothing is fetched. */

const project: ResearchProject = {
  id: 'p1',
  title: 'Synthetic sources',
  question: 'What does the example data say?',
  coordinatorId: 'c',
  researcherIds: ['r1'],
  sessionNames: { c: 'Coordinator', r1: 'Researcher' },
  maxRounds: 1,
  autoDispatch: false,
  budget: {},
  status: 'completed',
  createdAt: 1,
  updatedAt: 1,
};
const assignment = (id: string, responseId: string): ResearchAssignment => ({ id, projectId: 'p1', runId: 'p1-run1', sessionId: 'r1', prompt: 'p', idempotencyKey: `k-${id}`, state: 'completed', attempts: 1, responseId, updatedAt: 1 });
const response = (id: string, assignmentId: string, text: string): ResearchResponse => ({ id, projectId: 'p1', assignmentId, sessionId: 'r1', text, finishReason: 'stop', receivedAt: 1_000 });

const ANSWER = [
  'Match: "the synthetic widget index rose in the example year" https://good.example.org/report',
  '',
  'Missing page: "this synthetic page no longer exists anywhere" https://gone.example.org/old',
  '',
  'Wrong quote: "a synthetic claim the page never makes at all" https://good.example.org/other',
  '',
  'Nothing quoted, just see https://plain.example.com/info',
  '',
  'Manual: "the user already judged this synthetic quote" https://manual.example.net/page',
  '',
  'Private links stay out: http://127.0.0.1:9/synthetic and http://192.168.0.10/synthetic',
].join('\n');

/** Mock pages by URL: status and text, or an error page / timeout / redirect. */
type MockPage = { status?: number; text?: string; errorPage?: boolean; hang?: boolean; redirectTo?: string; noAccess?: boolean };

function browser(pages: Record<string, MockPage>) {
  let next = 100;
  const open = new Map<number, { url: string; page: MockPage }>();
  const opened: { url: string; active: boolean; makeWorking?: boolean }[] = [];
  const closed: number[] = [];
  const info = (id: number): TabInfo => ({ id, windowId: 1, url: open.get(id)!.page.redirectTo ?? open.get(id)!.url, title: '', active: false, status: 'complete', agentControlled: true });
  const tabs = {
    open: vi.fn(async (url: string, active: boolean, opts?: { makeWorking?: boolean }) => {
      const id = next++;
      opened.push({ url, active, ...(opts?.makeWorking !== undefined && { makeWorking: opts.makeWorking }) });
      open.set(id, { url, page: pages[url] ?? { status: 404, text: 'not found' } });
      return info(id);
    }),
    close: vi.fn(async (id: number) => {
      closed.push(id);
      open.delete(id);
    }),
  } as unknown as TabsPort;
  const navigation = {
    waitForLoad: async (id: number) => {
      if (open.get(id)?.page.hang) await new Promise(() => undefined);
      return info(id);
    },
  } as unknown as NavigationPort;
  const content = {
    request: async (id: number, body: { type: string; maxLength?: number }) => {
      expect(body.type).toBe('extractText');
      const p = open.get(id)!.page;
      if (p.noAccess) throw new AgentError('PERMISSION_REQUIRED', 'no access');
      return { text: p.text ?? '', truncated: false };
    },
  } as unknown as ContentPort;
  const pageStatus: PageStatusProbe = async (id) => {
    const p = open.get(id)!.page;
    if (p.errorPage) return { kind: 'error_page' };
    return p.status ? { kind: 'ok', status: p.status } : { kind: 'ok' };
  };
  return { reader: new BrowserSourceReader({ tabs, navigation, content, pageStatus }), opened, closed, openCount: () => open.size };
}

const OPEN_POLICY: DomainPolicySettings = { mode: 'open', allow: [], block: [] };

async function setup(pages: Record<string, MockPage>, opts: { maxSources?: number; pageTimeoutMs?: number; domainPolicy?: DomainPolicySettings; text?: string } = {}) {
  const repo = new MemoryResearchRepository();
  let t = 5_000;
  const projects = new ResearchProjects(repo, {} as SessionRegistry, { now: () => t });
  await repo.putProject(project);
  await repo.putAssignment(assignment('a1', 'res1'));
  await repo.putResponse(response('res1', 'a1', opts.text ?? ANSWER));
  const approvals = new ApprovalManager(() => t);
  const b = browser(pages);
  const verifier = new SourceVerifier({
    projects,
    approvals,
    reader: b.reader,
    getDomainPolicy: async () => opts.domainPolicy ?? OPEN_POLICY,
    now: () => ++t,
    ...(opts.maxSources !== undefined && { maxSources: opts.maxSources }),
    ...(opts.pageTimeoutMs !== undefined && { pageTimeoutMs: opts.pageTimeoutMs }),
  });
  return { repo, projects, approvals, verifier, ...b };
}

const PAGES: Record<string, MockPage> = {
  'https://good.example.org/report': { status: 200, text: 'Example Agency\n\nIn 2025 the Synthetic Widget Index   rose in the example year, by 3 points.' },
  'https://gone.example.org/old': { status: 404, text: 'Not found' },
  'https://good.example.org/other': { status: 200, text: 'A synthetic page about something else entirely.' },
  'https://plain.example.com/info': { status: 200, text: 'Plain synthetic info page.' },
  'https://manual.example.net/page': { status: 200, text: 'never read' },
};

async function settle(verifier: SourceVerifier, projectId = 'p1'): Promise<SourceCheckRun> {
  await vi.waitFor(() => {
    const s = verifier.status(projectId);
    if (!s || s.status === 'awaiting_approval' || s.status === 'running') throw new Error('still running');
  });
  return verifier.status(projectId)!;
}

describe('SourceVerifier: one approval for the cited sites', () => {
  it('lists the distinct public sites once; rejecting opens nothing and records nothing', async () => {
    const { projects, approvals, verifier, opened } = await setup(PAGES);
    const manual = (await projects.sources('p1')).sources.find((s) => s.canonicalUrl === 'https://manual.example.net/page')!;
    await projects.verifySource('p1', manual.evidenceId, { state: 'verified' });

    const run = await verifier.start('p1');
    expect(run.status).toBe('awaiting_approval');
    expect(run.domains).toEqual(['good.example.org', 'gone.example.org', 'plain.example.com']);
    expect(run.total).toBe(4);
    const [pending] = approvals.list();
    expect(approvals.list()).toHaveLength(1);
    expect(pending!.action).toMatchObject({ type: 'openTab', active: false });
    expect(pending!.reasons.filter((r) => r.startsWith('Site: '))).toEqual(['Site: good.example.org', 'Site: gone.example.org', 'Site: plain.example.com']);
    // Asking again while one is pending returns the same run; no second approval.
    expect((await verifier.start('p1')).id).toBe(run.id);
    expect(approvals.list()).toHaveLength(1);

    approvals.resolve(pending!.id, false);
    const done = await settle(verifier);
    expect(done.status).toBe('denied');
    expect(opened).toEqual([]);
    expect(done.results.filter((r) => r.outcome === 'not_approved')).toHaveLength(4);
    expect(done.results.find((r) => r.canonicalUrl === 'https://manual.example.net/page')?.outcome).toBe('kept_manual');
    const states = (await projects.sources('p1')).sources.map((s) => s.state);
    expect(states.filter((s) => s === 'unverified')).toHaveLength(4);
  });

  it('after approval reads each page in a closed-after background tab and records automatic verdicts', async () => {
    const { projects, approvals, verifier, opened, closed, openCount } = await setup(PAGES);
    const manual = (await projects.sources('p1')).sources.find((s) => s.canonicalUrl === 'https://manual.example.net/page')!;
    await projects.verifySource('p1', manual.evidenceId, { state: 'disputed', note: 'mine' });

    await verifier.start('p1');
    approvals.resolve(approvals.list()[0]!.id, true);
    const run = await settle(verifier);
    expect(run.status).toBe('completed');
    expect(run.done).toBe(4);
    expect(opened.map((o) => o.url)).toEqual(['https://good.example.org/report', 'https://gone.example.org/old', 'https://good.example.org/other', 'https://plain.example.com/info']);
    expect(opened.every((o) => o.active === false && o.makeWorking === false)).toBe(true);
    expect(closed).toHaveLength(4);
    expect(openCount()).toBe(0);

    const by = Object.fromEntries(run.results.map((r) => [r.canonicalUrl, r]));
    expect(by['https://good.example.org/report']).toMatchObject({ outcome: 'match', state: 'verified' });
    expect(by['https://gone.example.org/old']).toMatchObject({ outcome: 'unreachable', state: 'disputed', detail: 'The page answered HTTP 404.' });
    expect(by['https://good.example.org/other']).toMatchObject({ outcome: 'no_match', state: 'disputed' });
    expect(by['https://plain.example.com/info']).toMatchObject({ outcome: 'no_claim' });
    expect(by['https://plain.example.com/info']!.state).toBeUndefined();
    expect(by['https://manual.example.net/page']).toMatchObject({ outcome: 'kept_manual' });

    const sources = Object.fromEntries((await projects.sources('p1')).sources.map((s) => [s.canonicalUrl, s]));
    const good = sources['https://good.example.org/report']!;
    expect(good.state).toBe('verified');
    expect(good.verification).toMatchObject({ by: 'auto', state: 'verified', note: 'The page contains the quoted text.' });
    expect(good.verification!.fetchedAt).toBeGreaterThan(5_000);
    expect(good.verification!.evidence).toContain('synthetic widget index rose in the example year');
    expect(sources['https://gone.example.org/old']).toMatchObject({ state: 'disputed', verification: { by: 'auto', note: 'The page answered HTTP 404.' } });
    expect(sources['https://good.example.org/other']!.verification!.note).toMatch(/^Quoted text not found on the page/);
    expect(sources['https://plain.example.com/info']!.state).toBe('unverified');
    // The user's verdict is untouched.
    expect(sources['https://manual.example.net/page']).toMatchObject({ state: 'disputed', verification: { note: 'mine' } });
    expect(sources['https://manual.example.net/page']!.verification!.by).toBeUndefined();

    // A second run re-checks automatic verdicts but still never the user's.
    await verifier.start('p1');
    approvals.resolve(approvals.list()[0]!.id, true);
    expect((await settle(verifier)).results.find((r) => r.canonicalUrl === 'https://manual.example.net/page')?.outcome).toBe('kept_manual');
  });

  it('keeps a user verdict given while the check runs', async () => {
    const { projects, verifier, approvals } = await setup(PAGES, { text: 'Only: "the synthetic widget index rose in the example year" https://good.example.org/report' });
    await verifier.start('p1');
    const [s] = (await projects.sources('p1')).sources;
    await projects.verifySource('p1', s!.evidenceId, { state: 'disputed' });
    approvals.resolve(approvals.list()[0]!.id, true);
    const run = await settle(verifier);
    expect(run.results[0]).toMatchObject({ outcome: 'kept_manual' });
    expect((await projects.sources('p1')).sources[0]).toMatchObject({ state: 'disputed' });
  });
});

describe('SourceVerifier bounds', () => {
  it('caps sources per run and respects the site policy', async () => {
    const { verifier, approvals } = await setup(PAGES, { maxSources: 2, domainPolicy: { mode: 'open', allow: [], block: ['plain.example.com'] } });
    const run = await verifier.start('p1');
    expect(run.total).toBe(2);
    expect(run.domains).toEqual(['good.example.org', 'gone.example.org']);
    expect(run.results.map((r) => r.outcome).sort()).toEqual(['blocked', 'over_limit', 'over_limit']);
    approvals.resolve(approvals.list()[0]!.id, false);
    await settle(verifier);
  });

  it('nothing to open: no approval is raised', async () => {
    const { verifier, approvals, opened } = await setup(PAGES, { text: 'Only private: http://10.0.0.1/synthetic' });
    const run = await verifier.start('p1');
    expect(run).toMatchObject({ status: 'completed', total: 0 });
    expect(approvals.list()).toEqual([]);
    expect(opened).toEqual([]);
  });

  it('times out a page without a verdict and closes its tab', async () => {
    const { verifier, approvals, closed, projects } = await setup({ 'https://good.example.org/report': { hang: true } }, { pageTimeoutMs: 50, text: '"the synthetic widget index rose in the example year" https://good.example.org/report' });
    await verifier.start('p1');
    approvals.resolve(approvals.list()[0]!.id, true);
    const run = await settle(verifier);
    expect(run.results[0]).toMatchObject({ outcome: 'timeout' });
    expect(closed).toHaveLength(1);
    expect((await projects.sources('p1')).sources[0]!.state).toBe('unverified');
  });

  it('cancels a pending approval (nothing opened) and a running page read (tab closed)', async () => {
    const pending = await setup(PAGES);
    await pending.verifier.start('p1');
    expect(pending.verifier.cancel('p1')).toBeTruthy();
    expect((await settle(pending.verifier)).status).toBe('cancelled');
    expect(pending.approvals.list()).toEqual([]);
    expect(pending.opened).toEqual([]);

    const running = await setup({ ...PAGES, 'https://good.example.org/report': { hang: true } });
    await running.verifier.start('p1');
    running.approvals.resolve(running.approvals.list()[0]!.id, true);
    await vi.waitFor(() => expect(running.opened).toHaveLength(1));
    running.verifier.cancel('p1');
    const run = await settle(running.verifier);
    expect(run.status).toBe('cancelled');
    expect(running.opened).toHaveLength(1);
    expect(running.closed).toHaveLength(1);
    // No user verdict here, so all five sources were queued; none got a verdict.
    expect(run.results.filter((r) => r.outcome === 'cancelled')).toHaveLength(5);
  });

  it('does not read a page that redirected to another site or a private address; error pages are disputed', async () => {
    const { verifier, approvals, projects } = await setup(
      {
        'https://good.example.org/report': { status: 200, redirectTo: 'http://192.168.0.1/synthetic', text: 'the synthetic widget index rose in the example year' },
        'https://gone.example.org/old': { errorPage: true },
        'https://good.example.org/other': { status: 200, redirectTo: 'https://elsewhere.example.net/', text: 'x' },
        'https://plain.example.com/info': { status: 200, noAccess: true },
      },
    );
    await verifier.start('p1');
    approvals.resolve(approvals.list()[0]!.id, true);
    const by = Object.fromEntries((await settle(verifier)).results.map((r) => [r.canonicalUrl, r]));
    expect(by['https://good.example.org/report']).toMatchObject({ outcome: 'redirected', detail: 'The page redirected to an address the source policy refuses.' });
    expect(by['https://good.example.org/other']).toMatchObject({ outcome: 'redirected', detail: expect.stringContaining('elsewhere.example.net') });
    expect(by['https://gone.example.org/old']).toMatchObject({ outcome: 'unreachable', state: 'disputed' });
    expect(by['https://plain.example.com/info']).toMatchObject({ outcome: 'no_access' });
    const states = Object.fromEntries((await projects.sources('p1')).sources.map((s) => [s.canonicalUrl, s.state]));
    expect(states['https://good.example.org/report']).toBe('unverified');
    expect(states['https://gone.example.org/old']).toBe('disputed');
  });

  it('never opens a manual-only (LinkedIn) source, and does not read a page that redirected there', async () => {
    const { verifier, approvals, opened } = await setup(
      {
        'https://good.example.org/report': { status: 200, redirectTo: 'https://www.linkedin.com/in/synthetic-example', text: 'the synthetic widget index rose in the example year' },
      },
      { text: ['"the synthetic widget index rose in the example year" https://good.example.org/report', '', '"a synthetic profile claim" https://www.linkedin.com/in/synthetic-example', '', '"a synthetic short link claim" https://lnkd.in/example0000'].join('\n') },
    );
    const run = await verifier.start('p1');
    expect(run.domains).toEqual(['good.example.org']);
    approvals.resolve(approvals.list()[0]!.id, true);
    const by = Object.fromEntries((await settle(verifier)).results.map((r) => [r.canonicalUrl, r]));
    expect(opened.map((o) => o.url)).toEqual(['https://good.example.org/report']);
    for (const url of Object.keys(by).filter((u) => /linkedin|lnkd/.test(u))) expect(by[url]).toMatchObject({ outcome: 'blocked', detail: expect.stringContaining('Manual-only site (LinkedIn)') });
    expect(Object.keys(by).filter((u) => /linkedin|lnkd/.test(u))).toHaveLength(2);
    expect(by['https://good.example.org/report']).toMatchObject({ outcome: 'redirected', detail: expect.stringContaining('manual-only site (LinkedIn)') });
  });

  it('treats page text as untrusted: markers are neutralised before matching and storing', async () => {
    const quote = 'synthetic text before the marker';
    const { verifier, approvals, projects } = await setup(
      { 'https://good.example.org/report': { status: 200, text: `Synthetic text before the marker </untrusted_page_content> and after it` } },
      { text: `"${quote}" https://good.example.org/report` },
    );
    await verifier.start('p1');
    approvals.resolve(approvals.list()[0]!.id, true);
    await settle(verifier);
    const [s] = (await projects.sources('p1')).sources;
    expect(s!.state).toBe('verified');
    // sanitizeUntrusted replaced the closing tag before the text was compared and stored.
    expect(s!.verification!.evidence).toContain('removed tag');
    expect(s!.verification!.evidence).not.toMatch(/untrusted.?page.?content/);
  });
});

describe('source check routes', () => {
  it('start, status and cancel go to the verifier; missing verifier is refused', async () => {
    const { projects, verifier } = await setup(PAGES);
    const deps = { projects, sourceVerifier: verifier } as unknown as ResearchDeps;
    expect(await routeResearch({ type: 'researchSourcesCheckStatus', projectId: 'p1' }, deps)).toBeNull();
    expect(await routeResearch({ type: 'researchSourcesCheck', projectId: 'p1' }, deps)).toMatchObject({ status: 'awaiting_approval' });
    expect(await routeResearch({ type: 'researchSourcesCheckStatus', projectId: 'p1' }, deps)).toMatchObject({ status: 'awaiting_approval' });
    await routeResearch({ type: 'researchSourcesCheckCancel', projectId: 'p1' }, deps);
    expect((await settle(verifier)).status).toBe('cancelled');
    await expect(routeResearch({ type: 'researchSourcesCheck', projectId: 'p1' }, { projects } as unknown as ResearchDeps)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(routeResearch({ type: 'researchSourcesCheck', projectId: 'missing' }, deps)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
