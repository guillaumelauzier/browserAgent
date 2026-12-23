// @vitest-environment node
/** #357: a retest result as a comment on the linked issue, on the mock GitHub. Nothing reaches the real one. */
import { describe, expect, it } from 'vitest';
import { draftRetest, issueSource } from '../../src/qa/issues/draft';
import type { HistoryEntry } from '../../src/qa/retest/history';
import { OUTCOME_LABELS, type RetestOutcome } from '../../src/qa/retest/outcome';
import { REPO, OTHER_REPO, created, issueHarness, posts, type IssueHarness } from '../fixtures/qa/issueHarness';
import { PROJECT } from '../fixtures/qa/observations';
import { ORIGIN } from '../fixtures/qa/retestHarness';

const pins = { build: 'build-41', environment: 'staging', origin: ORIGIN, locale: 'en-GB', viewport: '390x844', audience: '["secret-segment","2","buyers"]', userState: 'signed in as synthetic buyer', testVersion: 't1' };
const entry = (h: IssueHarness, outcome: RetestOutcome, over: Partial<HistoryEntry> = {}, build = 'build-42'): HistoryEntry => ({
  id: `synthetic-${outcome}-${build}`,
  projectKey: PROJECT,
  fingerprint: h.fingerprints.checkout,
  title: 'Order is lost after saving',
  source: 'replay',
  runId: 'run-1',
  outcome,
  reason: 'A sentence of our own.',
  conditions: [{ outcome, reason: '', route: '/checkout', before: pins, after: { ...pins, build }, passes: 2, failures: 0, needed: 2, confirmed: true, evidence: [] }],
  testedAt: h.clock.now,
  at: h.clock.now,
  ...over,
});
/** Links issue 1 and saves a result. */
async function ready(outcome: RetestOutcome = 'fixed', state: 'open' | 'closed' = 'open') {
  const h = await issueHarness();
  h.github.addIssue(REPO, { title: 'Order is lost', state });
  await h.publisher.link('run-1', h.fingerprints.checkout, 1);
  const e = entry(h, outcome);
  await h.retestStore.addHistory([e]);
  return { h, e, input: h.input({ action: 'comment', issue: 1, retest: e.id }) };
}
const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[\s:*]*(?:\S+\/\S+)?(?:\\?#\d|GH-\d|https?:\/\/)/i;

describe('text', () => {
  it.each(Object.keys(OUTCOME_LABELS) as RetestOutcome[])('%s', async (outcome) => {
    const { h, input } = await ready(outcome);
    const { body } = await h.publisher.preview(input);
    const plain = body.replaceAll('\u2060', '');
    expect(plain).toContain(`Retested on build build-42: ${OUTCOME_LABELS[outcome].toLowerCase()}.`);
    expect(plain).toContain(`Finding ID: \`${h.fingerprints.checkout}\``);
    expect(/fixed/i.test(plain)).toBe(outcome === 'fixed');
    expect(body).not.toMatch(CLOSING);
    for (const hidden of [ORIGIN, 'staging', 'secret-segment', 'run-1', 'seen again']) expect(plain).not.toContain(hidden);
  });

  it('has no closing keyword, mention or link, whatever the build and page are called', async () => {
    const h = await issueHarness();
    const { run, annotations } = await h.runs.getRun('run-1');
    const source = issueSource(run, annotations, h.fingerprints.checkout)!;
    for (const hostile of ['fixes #1', 'closes example-org/shop-site#1', 'Resolves: GH-1', 'fixed https://github.com/example-org/shop-site/issues/1', '@synthetic-team <img src=x>']) {
      const e = entry(h, 'still-failing', {}, hostile);
      const body = draftRetest(source, { ...e, reason: hostile, conditions: [{ ...e.conditions[0]!, route: hostile }] });
      expect(body).not.toMatch(CLOSING);
      expect(body).not.toMatch(/#\d|GH-\d|https?:\/\/|@[a-z]|(?<!\\)</i);
    }
    // The pattern does find one.
    for (const t of ['Fixes #1', 'closed: a/b#1', 'resolves https://github.com/a/b/issues/1']) expect(t).toMatch(CLOSING);
  });
});

describe('posting', () => {
  it.each(['open', 'closed'] as const)('comments once on the linked %s issue and leaves its state alone', async (state) => {
    const { h, input } = await ready('regression', state);
    const p = await h.publisher.preview(input);
    expect(p).toMatchObject({ action: 'comment', issue: { number: 1, state } });
    const both = await Promise.allSettled([h.publisher.publish(p.id, p.digest), h.publisher.publish(p.id, p.digest)]);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(created(h)).toMatchObject([{ repo: REPO, kind: 'comment', number: 1, body: p.body }]);
    expect(posts(h).map((r) => r.method)).toEqual(['POST']);
    // The same result is not posted a second time.
    await expect(h.publisher.preview(input)).rejects.toThrow('already there');
  });

  it('goes to the linked issue only, as a comment, without evidence', async () => {
    const { h, input } = await ready();
    h.github.addIssue(REPO, { title: 'Another', body: h.fingerprints.checkout, user: { id: 7, login: 'synthetic-owner' } });
    await expect(h.publisher.preview({ ...input, issue: 2 })).rejects.toThrow();
    await expect(h.publisher.preview({ ...input, action: 'create' })).rejects.toThrow('only be a comment');
    await expect(h.publisher.preview({ ...input, evidence: ['run-1/obs-1/log-1'] })).rejects.toThrow('not sent');
    await h.publisher.unlink(h.fingerprints.checkout);
    expect((await h.publisher.state('run-1', h.fingerprints.checkout)).retest).toBeUndefined();
    await expect(h.publisher.preview(input)).rejects.toThrow();
    expect(posts(h)).toHaveLength(0);
  });

  it('posts only the last result, also when a new one comes after the preview', async () => {
    const { h, e, input } = await ready();
    expect((await h.publisher.state('run-1', h.fingerprints.checkout)).retest).toEqual({ id: e.id, outcome: 'fixed' });
    const p = await h.publisher.preview(input);
    h.clock.now += 1000;
    await h.retestStore.addHistory([entry(h, 'regression', {}, 'build-43')]);
    await expect(h.publisher.publish(p.id, p.digest)).rejects.toThrow('not the last result');
    await expect(h.publisher.preview({ ...input, retest: 'made-up' })).rejects.toThrow('not the last result');
    expect(posts(h)).toHaveLength(0);
  });

  it('keeps the other guards: repository, expiry and a lost answer', async () => {
    const { h, input } = await ready();
    const p = await h.publisher.preview(input);
    await h.targets.set(PROJECT, OTHER_REPO, []);
    await expect(h.publisher.publish(p.id, p.digest)).rejects.toThrow();
    await h.targets.set(PROJECT, REPO, []);
    const late = await h.publisher.preview(input);
    h.clock.now += 11 * 60_000;
    await expect(h.publisher.publish(late.id, late.digest)).rejects.toThrow('expired');
    expect(posts(h)).toHaveLength(0);
    const lossy = h.start(async (url, init) => {
      const r = await h.fetchMock(url, init);
      if (init.method === 'POST') throw new TypeError('Synthetic lost answer');
      return r;
    });
    const q = await lossy.preview(input);
    expect(await lossy.publish(q.id, q.digest)).toMatchObject({ status: 'uncertain' });
    await expect(h.publisher.preview(input)).rejects.toThrow('not known yet');
    expect(await h.publisher.reconcile(h.fingerprints.checkout)).toMatchObject({ status: 'posted', link: { number: 1 } });
    expect(created(h)).toHaveLength(1);
  });
});

it('may go to the linked issue when that is closed and another one is open', async () => {
  const { h, input } = await ready('regression', 'closed');
  h.github.addIssue(REPO, { title: 'Another', body: h.fingerprints.checkout, user: { id: 7, login: 'synthetic-owner' } });
  expect(await h.publisher.preview(input)).toMatchObject({ issue: { number: 1, state: 'closed' } });
  // An ordinary comment still goes to the open one only.
  await expect(h.publisher.preview(h.input({ action: 'comment', issue: 1 }))).rejects.toThrow('not possible now');
});
