/**
 * RUN-02 (#373): job sources and applications against a simulated employer.
 * The employer keeps its own record of what arrived; the expected results are
 * the hand-written tables in `fixtures/run02/jobs.ts`. Nothing is sent anywhere.
 */
import { describe, expect, it, vi } from 'vitest';
import { memoryArea } from '../../src/crm/store';
import { decideJobAction } from '../../src/integrations/jobs/decide';
import { JOB_PROVIDERS, JOB_SOURCES as REGISTRY, MARKET_LABEL, SOURCE_ACTIONS } from '../../src/integrations/jobs/registry';
import type { ApplicationTarget, ApprovedDocument, FormPage } from '../../src/jobsearch/application/draft';
import type { JobContext, SubmissionApproval, SubmitResult } from '../../src/jobsearch/application/submission';
import { groupListings, jobKeys } from '../../src/jobsearch/duplicates';
import { JOB_SOURCES } from '../../src/jobsearch/sources';
import { importListings } from '../../src/jobsearch/sources/importer';
import { APPLICATION, APPLICATION_CASES, SimulatedEmployer, SOURCE_PAIRS, type Application } from '../fixtures/run02/jobs';

const NOW = Date.parse('2026-12-25');
const EMPLOYER = 'Example Robotics GmbH';
const ORIGIN = 'https://careers.example.test';
const LISTING = `Title: Data Engineer\nEmployer: ${EMPLOYER}\nRequisition: ${APPLICATION.requisition}\nApply URL: ${ORIGIN}/jobs/1`;

describe('RUN-02 job sources', () => {
  it('are exactly the 20 expected pairs', () => {
    expect(REGISTRY.map((p) => `${MARKET_LABEL[p.market]}/${JOB_PROVIDERS[p.provider].name}`).sort()).toEqual(SOURCE_PAIRS.map(([m, s]) => `${m}/${s}`).sort());
  });

  it.each(SOURCE_PAIRS)('%s, %s: %s', (market, name, mode) => {
    const pair = REGISTRY.find((p) => MARKET_LABEL[p.market] === market && JOB_PROVIDERS[p.provider].name === name)!;
    for (const site of pair.sites) for (const action of SOURCE_ACTIONS) {
      const request = { market: pair.market, provider: pair.provider, locale: site.locale, action, url: site.origin + (site.pathPrefix ?? '/'), expectedEmployer: EMPLOYER, landedEmployer: EMPLOYER };
      const d = decideJobAction(request, NOW);
      expect(d).toMatchObject({ allowed: false, code: mode === 'blocked' ? 'blocked' : 'not_reviewed' });
      expect(!d.allowed && d.manualPath).toBeTruthy();
      // A review would open a manual source, but never a blocked one.
      const grant = { market: pair.market, provider: pair.provider, locale: site.locale, origin: site.origin, action, evidenceUrl: 'https://terms.example.test', reviewedOn: '2026-12-01', reviewer: 'owner' as const };
      expect(decideJobAction(request, NOW, [grant]).allowed).toBe(mode === 'manual');
    }
    // The manual path works: a listing the owner copied becomes one job.
    const source = JOB_SOURCES.find((s) => s.id === pair.provider)!;
    const { listings, rejected } = importListings({ source, market: pair.market, content: LISTING, retrievedAt: '2026-12-25' });
    expect(rejected).toEqual([]);
    expect(listings).toMatchObject([{ title: 'Data Engineer', employer: EMPLOYER, requisitionId: APPLICATION.requisition, provenance: { sourceId: pair.provider, market: pair.market } }]);
  });
});

/** The job as found on a board, with the keys the submission record uses. */
const keysOn = (sourceId: string) => {
  const { listings } = importListings({ source: JOB_SOURCES.find((s) => s.id === sourceId)!, market: 'europe', content: LISTING, retrievedAt: '2026-12-25' });
  return jobKeys(groupListings(listings).groups[0]!);
};
const doc = (name: string, kind: ApprovedDocument['kind'], sha: string): ApprovedDocument => ({ id: name, kind, name, version: /v(\d+)/.exec(name)![1]!, sha256: sha.repeat(64), approved: true });
const DOCUMENTS = [doc('cv-v3.pdf', 'cv', 'a'), doc('cv-v4.pdf', 'cv', 'b'), doc('cover-letter-v1.pdf', 'cover_letter', 'c')];
const context = (over: Partial<ApplicationTarget> = {}, board = 'stepstone'): JobContext => ({
  target: { employer: EMPLOYER, title: 'Data Engineer', requisitionId: APPLICATION.requisition, origins: [ORIGIN], applicantEmail: 'sam@example.test', mode: 'assisted', ...over },
  jobKeys: keysOn(board), documents: DOCUMENTS,
});

/** The employer's site: a form that sends what it holds when Submit is pressed, then a confirmation page. */
class EmployerSite {
  readonly employer = new SimulatedEmployer();
  form: Application = structuredClone(APPLICATION);
  account = 'sam@example.test';
  private receipt?: string;
  offline = false;
  /** What goes wrong with the next submission. */
  fault?: 'reply_lost' | 'request_lost' | 'worker_stopped';
  private died!: () => void;
  readonly death = new Promise<void>((resolve) => { this.died = resolve; });

  read = async (): Promise<FormPage> => {
    if (this.offline) throw new Error('offline');
    const base = { url: `${ORIGIN}/apply/1`, title: `Data Engineer | ${EMPLOYER}` };
    if (this.receipt) return { ...base, text: `Your application for Data Engineer at ${EMPLOYER} has been received.\nApplication number: ${this.receipt}`, fields: [], buttons: [] };
    const field = (kind: 'text' | 'file', label: string, value: string) => ({ ref: label, key: label, kind, label, value, required: true });
    return {
      ...base, text: `Apply to ${EMPLOYER}\nSigned in as ${this.account}`,
      fields: [...Object.entries(this.form.answers).map(([k, v]) => field('text', k, v)), ...this.form.attachments.map((name, i) => field('file', `File ${i + 1}`, `C:\\fakepath\\${name}`))],
      buttons: [{ ref: 'send', name: 'Submit application' }],
    };
  };

  click = async (ref: string): Promise<void> => {
    if (ref !== 'send') throw new Error(`unexpected click on ${ref}`);
    const { fault } = this;
    this.fault = undefined;
    if (fault === 'request_lost') throw new Error('connection lost');
    this.employer.loseNextReply = fault === 'reply_lost';
    try {
      this.receipt = this.employer.submit(this.form).reference;
    } catch (e) {
      this.receipt = `RECEIPT-${this.employer.received.length}`;
      this.offline = true;
      throw e;
    }
    if (fault !== 'worker_stopped') return;
    this.died();
    await new Promise<never>(() => undefined);
  };
}

/** A worker: fresh modules over storage that outlives it. */
async function boot(area: ReturnType<typeof memoryArea>, site: EmployerSite) {
  vi.resetModules();
  const m = await import('../../src/jobsearch/application/submission');
  const ledger = new m.ApplicationLedger(area, () => NOW);
  const deps = { ledger, port: { read: site.read, click: site.click }, today: '2026-12-25', wait: async () => undefined, reads: 2 };
  return { ...m, ledger, submit: (id: string, c: JobContext, a: SubmissionApproval) => m.submitApproved(id, c, a, deps), check: (id: string) => m.reconcile(id, deps) };
}

async function start(ctx = context()) {
  const area = memoryArea();
  const site = new EmployerSite();
  const app = await boot(area, site);
  const { id } = await app.ledger.open(ctx);
  const review = await app.reviewPayload(await site.read(), ctx);
  expect(review.problems).toEqual([]);
  await app.ledger.awaitApproval(id, review);
  const approval: SubmissionApproval = { id: 'approval-1', fingerprint: review.fingerprint, approvedAt: NOW };
  return { area, site, app, ctx, id, approval };
}
type Started = Awaited<ReturnType<typeof start>>;
const submit = (s: Started) => s.app.submit(s.id, s.ctx, s.approval);
const pausedFor = (r: SubmitResult, why: RegExp) => expect(r.outcome === 'paused' && r.reason).toMatch(why);

const RUN: Record<string, () => Promise<Started>> = {
  'approved and confirmed': async () => { const s = await start(); await submit(s); return s; },
  'never approved': async () => {
    const s = await start();
    pausedFor(await s.app.submit(s.id, s.ctx, { id: 'made-up', fingerprint: 'none', approvedAt: NOW }), /since you approved/);
    return s;
  },
  'answer edited after approval': async () => { const s = await start(); s.site.form.answers.notice = '1 week'; pausedFor(await submit(s), /changed/); return s; },
  'attachment replaced after approval': async () => { const s = await start(); s.site.form.attachments = ['cv-v4.pdf', 'cover-letter-v1.pdf']; pausedFor(await submit(s), /changed/); return s; },
  'account changed after approval': async () => { const s = await start(); s.site.account = 'other@example.test'; pausedFor(await submit(s), /another account/); return s; },
  'submit pressed twice': async () => {
    const s = await start();
    const results = await Promise.allSettled([submit(s), submit(s)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    return s;
  },
  'same requisition on two boards': async () => {
    const s = await start();
    await submit(s);
    await expect(s.app.ledger.open(context({}, 'indeed'))).rejects.toMatchObject({ details: { reason: 'duplicate' } });
    return s;
  },
  'reply lost, receipt not read yet': async () => { const s = await start(); s.site.fault = 'reply_lost'; await submit(s); return s; },
  'reply lost, then receipt read': async () => {
    const s = await start();
    s.site.fault = 'reply_lost';
    await submit(s);
    s.site.offline = false;
    await s.app.check(s.id);
    return s;
  },
  'request lost before the employer': async () => { const s = await start(); s.site.fault = 'request_lost'; await submit(s); return s; },
  'worker restarted during submit, then receipt read': async () => {
    const s = await start();
    s.site.fault = 'worker_stopped';
    void submit(s);
    await s.site.death;
    const app = await boot(s.area, s.site);
    expect((await app.ledger.list())[0]!.status).toBe('uncertain');
    await app.check(s.id);
    return { ...s, app };
  },
  'restricted source': async () => {
    const d = decideJobAction({ market: 'europe', provider: 'linkedin', locale: 'en', action: 'submit_application', url: 'https://www.linkedin.com/jobs/1', expectedEmployer: EMPLOYER, landedEmployer: EMPLOYER }, NOW);
    const s = await start(context({ mode: d.allowed ? 'assisted' : 'manual' }));
    pausedFor(await submit(s), /manual/);
    return s;
  },
};

describe('RUN-02 applications', () => {
  it('has a run for every expected case', () => expect(Object.keys(RUN)).toEqual(APPLICATION_CASES.map((c) => c.name)));

  it.each(APPLICATION_CASES)('$name: employer received $received, record says $state', async ({ name, received, state }) => {
    const s = await RUN[name]!();
    const { employer } = s.site;
    expect(employer.received).toHaveLength(received);
    expect(employer.duplicates()).toEqual([]);
    if (received) expect(employer.differences(APPLICATION)).toEqual([]);
    const [record, ...others] = await s.app.ledger.list();
    expect(others).toEqual([]);
    // A manual hand-over is not a state of the record: it stays unsent, and the target says manual.
    if (state === 'manual_handoff') expect([s.ctx.target.mode, record!.status]).toEqual(['manual', 'awaiting_approval']);
    else expect(record!.status).toBe(state);
    if (state === 'confirmed') expect(record).toMatchObject({ reference: 'RECEIPT-1', documents: [{ name: 'cv-v3.pdf', version: '3' }, { name: 'cover-letter-v1.pdf', version: '1' }] });

    // Replaying the same approval after another restart sends nothing more, once anything may have been sent.
    if (state !== 'confirmed' && state !== 'uncertain') return;
    const next = await boot(s.area, s.site);
    s.site.offline = false;
    await next.submit(s.id, s.ctx, s.approval).then((r) => expect(r.outcome).toBe('paused'), (e: unknown) => expect(e).toMatchObject({ details: { reason: 'duplicate' } }));
    expect(employer.received).toHaveLength(received);
  });
});
