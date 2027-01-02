import type { BrowserContext, Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IssueCheck, IssuePreview, IssueState, PreviewInput, PublishResult, ReconcileResult } from '../../src/qa/issues/IssuePublisher';
import { offers } from '../../src/qa/issues/matching';
import type { FindingView, ReportView } from '../../src/qa/report/view';
import type { RetestDetail, RetestPlan, RetestState } from '../../src/qa/retest/RetestService';
import type { RunSummary } from '../../src/qa/store/QaReportStore';
import { FIXTURE, expect, test } from './fixtures';
import { BASE } from './qa-certify/deployment.mjs';
import { ENVIRONMENT, MEMBER, answerAsOwner, journeysOf, must, openPortfolio, runCapability, runJourney, signIn, tabOf, watchOutside, type Member, type Send } from './qa-certify/portfolio';

/**
 * Second half of the certification (#371): from a finding to an issue, a fixed build and a regression, for five projects
 * in one installation, against tests/e2e/mockGitHub.mjs. No real GitHub, repository, token or site. This is evaluation
 * code: it takes from the answer key which build of a site has the problems, and tells the extension nothing about it.
 */
const { revisions } = JSON.parse(readFileSync(join(import.meta.dirname, 'qa-truth/answer-key.json'), 'utf8')) as { revisions: Record<string, { seeded: string; control: string }> };
const TOKEN = ['github', 'pat', 'SYNTHETICcertify000'].join('_');
const repoOf = (site: string) => `example-org/${site}-site`;

interface Sent { requests: { method: string; path: string }[]; created: { repo: string; kind: string; number: number; title?: string; body: string }[] }
const github = async (body?: unknown) => (await fetch(`${FIXTURE}/mock-github-control`, body ? { method: 'POST', body: JSON.stringify(body) } : {})).json() as Promise<Sent>;
const posts = async () => (await github()).requests.filter((r) => r.method !== 'GET').length;

/** The report that `work` saved. */
async function reportOf(send: Send, work: () => Promise<unknown>): Promise<ReportView> {
  const ids = async () => (await must<RunSummary[]>(send, { type: 'qaRunsList' })).map((r) => r.id);
  const before = await ids();
  await work();
  const added = (await ids()).filter((id) => !before.includes(id));
  expect(added).toHaveLength(1);
  return must<ReportView>(send, { type: 'qaReportView', runId: added[0], filter: {} });
}
async function stopWorker(context: BrowserContext, panel: Page) {
  const cdp = await context.newCDPSession(panel);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();
}
const setup = (send: Send, m: Member, runId: string) => must(send, {
  type: 'qaRetestSaveProject', runId,
  project: { name: `Synthetic ${m.id}`, environment: ENVIRONMENT, origin: m.deployment.origin, audienceId: 'visitors', audienceVersion: '1', testVersion: 'runtime-1', marker: 'build', checksPerRun: 10, runsPerDay: 20, everyHours: 0, onBuild: false },
});
const historyOf = async (send: Send, runId: string, fingerprint: string) => (await must<RetestDetail>(send, { type: 'qaRetestDetail', runId })).findings.find((f) => f.fingerprint === fingerprint)?.history ?? [];

async function retest(send: Send, m: Member, runId: string, fingerprint: string, build: string) {
  const input = { runId, build, fingerprint };
  const plan = await must<RetestPlan>(send, { type: 'qaRetestPlan', input });
  expect(plan.problem ?? plan.blocked).toBeUndefined();
  const before = (await historyOf(send, runId, fingerprint)).length;
  await must(send, { type: 'qaRetestStart', input, digest: plan.digest, confirmChanges: true });
  await expect.poll(async () => {
    await answerAsOwner(send, m);
    return (await must<RetestState>(send, { type: 'qaRetestState' })).running;
  }, { timeout: 60_000 }).toBeUndefined();
  const after = await historyOf(send, runId, fingerprint);
  expect(after).toHaveLength(before + 1);
  return after[0]!;
}

async function preview(send: Send, runId: string, f: Pick<FindingView, 'fingerprint'>, over: Partial<PreviewInput> = {}) {
  return must<IssuePreview>(send, { type: 'qaIssuePreview', input: { runId, fingerprint: f.fingerprint, action: 'create', evidence: [], notSame: [], ...over } });
}
const publish = (send: Send, p: IssuePreview) => send<PublishResult>({ type: 'qaIssuePublish', previewId: p.id, digest: p.digest });

async function portfolio(send: Send, context: BrowserContext, build: string) {
  const members = await openPortfolio(send);
  const outside = watchOutside(context, () => members, [`${FIXTURE}/mock-github/`]);
  for (const m of members) m.deployment.deploy(revisions[m.id]!.seeded, build);
  await github({ tokens: { [TOKEN]: { id: 7, login: 'synthetic-owner', canWrite: true } }, repos: members.map((m) => ({ name: repoOf(m.id) })) });
  await must(send, { type: 'qaIssueSetToken', token: TOKEN });
  return { members, outside, of: (id: string) => members.find((m) => m.id === id)! };
}

test('every project gets its own issues once, and a fixed build and a regression are told apart', async ({ context, panel, send }) => {
  test.setTimeout(300_000);
  const { members, outside } = await portfolio(send, context, 'build-1');
  try {
    const tab = await context.newPage();
    await tab.setViewportSize({ width: 390, height: 800 });
    const linked: { m: Member; runId: string; finding: FindingView; issue: number; replayable: boolean }[] = [];
    for (const m of members) {
      const main = journeysOf(m.id).find((j) => j.id === `${m.id}-main-en`)!;
      await signIn(tab, m, main.role === MEMBER);
      const first = await reportOf(send, () => runJourney(send, m, main));
      // With the setup, the second run knows its build and its conditions.
      await setup(send, m, first.runId);
      const journey = await reportOf(send, () => runJourney(send, m, main));
      const pages = m.deployment.site.pages.map((p) => `${m.deployment.origin}${BASE}/en/${p}`);
      const audit = await reportOf(send, async () => runCapability(send, m, await tabOf(panel, tab), 'ux_audit', pages, { watchSeconds: 1 }));
      for (const [report, replayable] of [[journey, true], [audit, false]] as const) {
        const finding = report.findings.find((f) => f.state === 'confirmed');
        if (!finding) continue;
        await must(send, { type: 'qaIssueSetRepository', runId: report.runId, fingerprint: finding.fingerprint, repository: repoOf(m.id), labels: [] });
        const text = await must<string>(send, { type: 'qaIssueMarkdown', runId: report.runId, fingerprint: finding.fingerprint, evidence: [] });
        const seen = await must<IssueCheck>(send, { type: 'qaIssueCheck', runId: report.runId, fingerprint: finding.fingerprint });
        expect([seen.repository.fullName, seen.confirmed]).toEqual([repoOf(m.id), []]);
        const p = await preview(send, report.runId, finding);
        const before = await posts();
        expect(text).toContain(finding.fingerprint);
        // A double click.
        const both = await Promise.all([publish(send, p), publish(send, p)]);
        const ok = both.filter((r) => r.ok);
        expect(ok).toHaveLength(1);
        expect(ok[0]).toMatchObject({ data: { status: 'posted', differs: [], link: { repository: repoOf(m.id) } } });
        expect(await posts()).toBe(before + 1);
        const { created } = await github();
        expect(created.at(-1)).toMatchObject({ repo: repoOf(m.id), kind: 'issue', title: p.title, body: p.body });
        // A random fixture port can occur inside the expected finding ID.
        const findingIdLine = `Finding ID: \`${finding.fingerprint}\``;
        const draftLines = p.body.split('\n');
        expect(draftLines.filter((line) => line === findingIdLine)).toHaveLength(1);
        const draftDetails = draftLines.filter((line) => line !== findingIdLine).join('\n');
        for (const other of members) if (other !== m) expect(draftDetails).not.toContain(new URL(other.deployment.origin).port);
        // Reported again: a comment is offered, a second issue is not.
        const again = await must<IssueCheck>(send, { type: 'qaIssueCheck', runId: report.runId, fingerprint: finding.fingerprint });
        expect(offers(again, []).map((o) => o.action)).toEqual(['comment']);
        expect((await send({ type: 'qaIssuePreview', input: { runId: report.runId, fingerprint: finding.fingerprint, action: 'create', evidence: [], notSame: [] } })).ok).toBe(false);
        linked.push({ m, runId: report.runId, finding, issue: created.at(-1)!.number, replayable });
      }
    }
    console.log(JSON.stringify({ issues: linked.map((l) => `${l.m.id}: ${l.finding.title}`), withoutFinding: members.filter((m) => !linked.some((l) => l.m === m)).map((m) => m.id) }));
    expect(new Set(linked.map((l) => l.m.id)).size).toBeGreaterThanOrEqual(2);

    const outcomes: string[] = [];
    for (const { m, runId, finding, issue, replayable } of linked) {
      await signIn(tab, m, m.deployment.site.role === 'member');
      if (!replayable) {
        // It says so, and nothing about it counts as fixed.
        const plan = await must<RetestPlan>(send, { type: 'qaRetestPlan', input: { runId, build: 'build-3', fingerprint: finding.fingerprint } });
        expect([plan.items, plan.leftOut.length > 0]).toEqual([[], true]);
        continue;
      }
      const { seeded, control } = revisions[m.id]!;
      const step = async (revision: string, says: string, asked: string, expected: string) => {
        m.deployment.deploy(revision, says);
        const h = await retest(send, m, runId, finding.fingerprint, asked);
        expect(`${m.id} ${asked}: ${h.outcome}`).toBe(`${m.id} ${asked}: ${expected}`);
        outcomes.push(h.outcome);
        return h;
      };
      await step(seeded, 'build-2', 'build-2', 'still-failing');
      // The old build is still served although a new one was announced.
      await step(control, 'build-2', 'build-3', 'not-verified');
      for (const [revision, build, expected] of [[control, 'build-3', 'fixed'], [seeded, 'build-4', 'regression']] as const) {
        const { id } = await step(revision, build, build, expected);
        const state = await must<IssueState>(send, { type: 'qaIssueState', runId, fingerprint: finding.fingerprint });
        expect(state.retest).toEqual({ id, outcome: expected });
        const p = await preview(send, runId, finding, { action: 'comment', issue, retest: id });
        expect(await publish(send, p)).toMatchObject({ ok: true, data: { status: 'posted', differs: [] } });
        expect((await github()).created.at(-1)).toMatchObject({ repo: repoOf(m.id), kind: 'comment', number: issue, body: p.body });
      }
    }

    // Asked of GitHub: nothing twice, nothing elsewhere, nothing closed or edited.
    const { created, requests } = await github();
    const issues = created.filter((c) => c.kind === 'issue');
    expect(issues.map((c) => `${c.repo} ${c.title}`).sort()).toEqual(linked.map((l) => `${repoOf(l.m.id)} ${l.finding.title}`).sort());
    expect(new Set(requests.map((r) => r.method))).toEqual(new Set(['GET', 'POST']));
    expect(requests.filter((r) => r.method === 'POST' && !/\/(?:issues|comments)$/.test(r.path))).toEqual([]);
    expect(outside).toEqual([]);
    console.log(JSON.stringify({ issues: issues.length, comments: created.length - issues.length, retests: outcomes }));
  } finally {
    for (const m of members) await m.deployment.close();
  }
});

test('an interrupted post is never repeated, and an interrupted retest never counts as fixed', async ({ context, panel, send }) => {
  test.setTimeout(240_000);
  const { members, outside, of } = await portfolio(send, context, 'build-1');
  try {
    const tab = await context.newPage();
    const findings: { m: Member; runId: string; f: FindingView }[] = [];
    for (const m of [of('ledger'), of('lumen')]) {
      const main = journeysOf(m.id).find((j) => j.id === `${m.id}-main-en`)!;
      await signIn(tab, m, main.role === MEMBER);
      await setup(send, m, (await reportOf(send, () => runJourney(send, m, main))).runId);
      const r = await reportOf(send, () => runJourney(send, m, main));
      const f = r.findings.find((x) => x.state === 'confirmed')!;
      await must(send, { type: 'qaIssueSetRepository', runId: r.runId, fingerprint: f.fingerprint, repository: repoOf(m.id), labels: [] });
      findings.push({ m, runId: r.runId, f });
    }
    const [arrived, lost] = [findings[0]!, findings[1]!];
    const reconcile = (x: typeof arrived) => must<ReconcileResult>(send, { type: 'qaIssueReconcile', fingerprint: x.f.fingerprint });

    // It arrived, the answer did not, and then the worker was stopped.
    await github({ fault: { match: '^POST ', after: 'drop' } });
    const p = await preview(send, arrived.runId, arrived.f);
    expect(await publish(send, p)).toMatchObject({ ok: true, data: { status: 'uncertain' } });
    await stopWorker(context, panel);
    expect((await publish(send, p)).ok).toBe(false);
    expect((await send({ type: 'qaIssuePreview', input: { runId: arrived.runId, fingerprint: arrived.f.fingerprint, action: 'create', evidence: [], notSame: [] } })).ok).toBe(false);
    expect((await must<IssueState>(send, { type: 'qaIssueState', runId: arrived.runId, fingerprint: arrived.f.fingerprint })).hold).toMatchObject({ repository: repoOf(arrived.m.id) });
    expect(await reconcile(arrived)).toMatchObject({ status: 'posted', link: { repository: repoOf(arrived.m.id), number: 1 } });

    // It never arrived. That is not known yet, so it is held and not sent again.
    await github({ fault: { match: '^POST ', before: 'drop' } });
    const q = await preview(send, lost.runId, lost.f);
    expect(await publish(send, q)).toMatchObject({ ok: true, data: { status: 'uncertain' } });
    expect((await reconcile(lost)).status).toBe('waiting');
    expect((await publish(send, q)).ok).toBe(false);
    expect((await github()).created.map((c) => [c.repo, c.kind])).toEqual([[repoOf(arrived.m.id), 'issue']]);
    expect(await posts()).toBe(2);

    // A retest on the fixed build is cut off in the middle.
    const { m, runId, f } = arrived;
    await signIn(tab, m, true);
    m.deployment.deploy(revisions[m.id]!.control, 'build-3');
    const input = { runId, build: 'build-3', fingerprint: f.fingerprint };
    const plan = await must<RetestPlan>(send, { type: 'qaRetestPlan', input });
    const from = m.deployment.requests.length;
    const saved = () => m.deployment.requests.slice(from).filter((r) => r.method === 'POST').length;
    await must(send, { type: 'qaRetestStart', input, digest: plan.digest, confirmChanges: true });
    await expect.poll(async () => {
      await answerAsOwner(send, m);
      return saved();
    }, { timeout: 30_000, intervals: [20] }).toBe(1);
    await stopWorker(context, panel);
    await expect.poll(async () => (await must<RetestState>(send, { type: 'qaRetestState' })).running, { timeout: 30_000 }).toBeUndefined();
    await expect.poll(async () => (await historyOf(send, runId, f.fingerprint)).map((h) => h.outcome)).toEqual(['not-verified']);
    expect(saved()).toBe(1);
    expect(outside).toEqual([]);
  } finally {
    for (const m of members) await m.deployment.close();
  }
});
