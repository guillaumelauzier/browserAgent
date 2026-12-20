/**
 * Linked research loops x the Drive changes feed (#244) and one verification
 * pass per check (#174 Google perf PR-2). The feed is a HINT only: it chooses
 * which assignments to check now. An assignment it does not name is not
 * checked on that pass, and that is not counted as a check (no attempt, never
 * a publication timeout). The plan's token is kept only once the pass ran.
 * Real engine and hub over the pool harness; the plan itself is scripted.
 * Synthetic fixtures only.
 */
import { describe, expect, it } from 'vitest';
import { loopVerificationHook } from '../../src/background/verificationComposition';
import type { CheckAssignment, LoopVerificationHook } from '../../src/research/loop/hubGate';
import type { ChangeCheckPlan } from '../../src/research/verification/changeHints';
import { createVerificationHub } from '../../src/research/verification/projectScope';
import { pool } from './poolHarness';

type Mode = { mode: 'full'; reason?: string } | { mode: 'hint'; ids: (open: readonly CheckAssignment[]) => string[] } | { mode: 'throw' };

async function linked(tag: string) {
  const a = await pool({ tag, folderId: `fixtureHintFolder-${tag}`, registerRange: 'Register!A1:H' });
  const hub = createVerificationHub({
    entries: async () => (await a.shared.registry.list()).map((project) => ({ project })),
    portsFor: () => ({ drive: a.shared.drive, sheets: a.shared.sheet }),
    now: a.shared.clock.now,
  });
  const log = { plans: [] as { open: string[]; mode: string }[], commits: 0, passes: { begun: 0, ended: 0, open: 0, maxOpen: 0 } };
  let mode: Mode = { mode: 'hint', ids: () => [] };
  const base = loopVerificationHook({ hub });
  const hook: LoopVerificationHook = {
    ...base,
    beginPass: () => {
      log.passes.begun++;
      log.passes.maxOpen = Math.max(log.passes.maxOpen, ++log.passes.open);
      let ended = false;
      return {
        end: () => {
          if (ended) return;
          ended = true;
          log.passes.ended++;
          log.passes.open--;
        },
        stats: () => ({ hits: 2, misses: 1 }),
      };
    },
    planCheck: async (_projectId, open) => {
      log.plans.push({ open: open.map((o) => o.assignmentId), mode: mode.mode });
      if (mode.mode === 'throw') throw new Error('synthetic feed failure');
      const commit = async () => {
        log.commits++;
        return true;
      };
      const all = open.map((o) => o.assignmentId);
      const plan: ChangeCheckPlan =
        mode.mode === 'full'
          ? { mode: 'full', ...(mode.reason && { reason: mode.reason as NonNullable<ChangeCheckPlan['reason']> }), folderIds: [], assignmentIds: all, feedRequests: 1, changesRead: 0, changesMatched: 0, commit }
          : { mode: 'hint', folderIds: [], assignmentIds: mode.ids(open), feedRequests: 1, changesRead: 7, changesMatched: mode.ids(open).length, commit };
      return plan;
    },
  };
  a.deps.verification = hook;
  a.restart();
  await a.engine.linkRegistry(a.id, a.rp.id);
  const setMode = (m: Mode) => (mode = m);
  /** Steps until every assignment of the wave reported its delivery (the researchers publish at once); some may be verified already. */
  const toWaiting = async () => {
    await a.engine.start(a.id);
    for (let i = 0; i < 120; i++) {
      await a.step();
      const v = await a.engine.view(a.id);
      const past = new Set(['waiting_for_publication', 'publication_reported', 'publication_verified', 'completed']);
      if (v.assignments.length && v.assignments.every((x) => past.has(x.status))) return v;
    }
    throw new Error('the wave never reached the delivery check');
  };
  return { a, log, setMode, toWaiting };
}

describe('linked loop x Drive changes feed (hint only) and one verification pass per check', () => {
  it('a hint naming nothing checks nothing: no attempt, no Drive read, and never a publication timeout', async () => {
    const { a, log, setMode, toWaiting } = await linked('hint-none');
    setMode({ mode: 'hint', ids: () => [] });
    await toWaiting();
    const reads = a.drive.calls.length;
    // Far past the 30-minute publication timeout: unchecked assignments must not time out on a hint.
    for (let i = 0; i < 6; i++) {
      a.clock.tick(15 * 60_000);
      await a.step();
    }
    const v = await a.engine.view(a.id);
    expect(v.assignments.map((x) => x.status).filter((s) => s === 'timed_out')).toEqual([]);
    expect(v.assignments.every((x) => x.verification.attempts === 0 && !x.artifact)).toBe(true);
    expect(a.drive.calls.length).toBe(reads);
    expect(log.plans.length).toBeGreaterThan(0);
    // The token moves on after each pass that ran (the changes were read and matched nothing here).
    expect(log.commits).toBe(log.plans.length);
    const check = (await a.repo.getProject(a.id))!.orchestration!.driveCheck!;
    expect(check).toMatchObject({ mode: 'hint', checked: 0, changesRead: 7, changesMatched: 0, folderReads: { hits: 2, misses: 1 } });
    expect(check.skipped).toBe(v.assignments.length);
  });

  it('a hint naming one assignment checks exactly that one (verified); the others wait without an attempt', async () => {
    const { a, setMode, toWaiting } = await linked('hint-one');
    let first: string | undefined;
    setMode({ mode: 'hint', ids: (open) => [(first ??= open[0]!.assignmentId)] });
    await toWaiting();
    await a.step(3);
    const v = await a.engine.view(a.id);
    const named = v.assignments.find((x) => x.v2!.assignmentId === first)!;
    expect(named.artifact).toBeDefined();
    const others = v.assignments.filter((x) => x.v2!.assignmentId !== first);
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((x) => !x.artifact && x.verification.attempts === 0)).toBe(true);
  });

  it('a full plan checks every due assignment and the wave goes on to the register gate', async () => {
    const { a, log, setMode, toWaiting } = await linked('full');
    setMode({ mode: 'full', reason: 'every_nth' });
    await toWaiting();
    const p = await a.until((x) => x.phase === 'reconciling' || x.phase === 'ready' || x.status === 'awaiting_user');
    const v = await a.engine.view(a.id);
    expect(v.assignments.every((x) => !!x.artifact)).toBe(true);
    expect(p.orchestration?.driveCheck).toMatchObject({ mode: 'full', reason: 'every_nth' });
    expect(log.commits).toBeGreaterThan(0);
  });

  it('the owner\'s "check now" checks every open assignment without consulting or consuming the feed', async () => {
    const { a, log, setMode, toWaiting } = await linked('forced');
    setMode({ mode: 'hint', ids: () => [] });
    await toWaiting();
    await a.engine.pause(a.id);
    const plans = log.plans.length;
    const commits = log.commits;
    await a.engine.verifyNow(a.id);
    const v = await a.engine.view(a.id);
    expect(v.assignments.every((x) => !!x.artifact)).toBe(true);
    expect(log.plans.length).toBe(plans);
    expect(log.commits).toBe(commits);
    expect((await a.repo.getProject(a.id))!.orchestration!.driveCheck).toMatchObject({ mode: 'full', reason: 'forced' });
  });

  it('a failing feed falls back to a full check (never fewer checks), and the token is not committed', async () => {
    const { a, log, setMode, toWaiting } = await linked('feed-throws');
    setMode({ mode: 'throw' });
    await toWaiting();
    await a.step(2);
    const v = await a.engine.view(a.id);
    expect(v.assignments.every((x) => !!x.artifact)).toBe(true);
    expect(log.commits).toBe(0);
    expect((await a.repo.getProject(a.id))!.orchestration!.driveCheck).toMatchObject({ mode: 'full', reason: 'not_planned' });
  });

  it('a pass that stops early (Drive not authorised) keeps the old token: the same changes are read again', async () => {
    const { a, log, setMode, toWaiting } = await linked('auth-stop');
    setMode({ mode: 'full' });
    await toWaiting();
    a.drive.failures.set('*', 'auth');
    const commits = log.commits;
    await a.until((x) => x.status === 'awaiting_user' && /Google Drive/.test(x.blockedReason ?? ''));
    expect(log.commits).toBe(commits);
  });

  it('every pass that begins ends (delivery checks and register gates), and passes of one project never overlap', async () => {
    const { a, log, setMode, toWaiting } = await linked('passes');
    setMode({ mode: 'full' });
    await toWaiting();
    await a.until((x) => x.phase === 'ready' || x.status === 'awaiting_user', 200);
    expect(log.passes.begun).toBeGreaterThan(1);
    expect(log.passes.ended).toBe(log.passes.begun);
    expect(log.passes.maxOpen).toBe(1);
  });
});
