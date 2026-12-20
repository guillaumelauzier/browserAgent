/**
 * Emergency stop against in-flight sends (#265, QA-RB-02 / QA-RB-03).
 * Synthetic conversations only (see ./loopFakes.ts); nothing here is a live test.
 */
import { describe, expect, it } from 'vitest';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { mayTypeWithoutConfirmation } from '../../src/research/loop/dispatch';
import type { PublicationVerifier } from '../../src/research/loop/DriveVerifier';
import type { ChatTurn } from '../../src/research/loop/types';
import { setup, until } from './loopHarness';
import { COORD } from './loopFakes';

type S = ReturnType<typeof setup>;
const turns = (s: S) => [...(s.repo as MemoryLoopRepository).turns.values()];
const setupTurn = (s: S) => turns(s).find((t) => t.kind === 'init')!;
const submits = (s: S) => s.world.calls.filter((c) => c.op === 'submit').length;
const inserts = (s: S) => s.world.calls.filter((c) => c.op === 'insert').length;
const flush = () => new Promise((r) => setTimeout(r, 0));
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p.then((v) => ({ done: true as const, v })), new Promise<{ done: false }>((r) => setTimeout(() => r({ done: false }), ms))]);

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  return { wait, release };
}

/** Holds the world's next `op` call: `before` holds it before it acts on the page, `after` once it has. */
function hold(s: S, op: 'insert' | 'submit', when: 'before' | 'after', onHit?: () => void | Promise<void>) {
  const g = gate();
  const state = { hit: false };
  const world = s.world as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const real = world[op]!.bind(s.world);
  world[op] = async (...args: unknown[]) => {
    if (state.hit) return real(...args);
    state.hit = true;
    if (when === 'before') {
      await onHit?.();
      await g.wait;
      return real(...args);
    }
    const out = await real(...args);
    await onHit?.();
    await g.wait;
    return out;
  };
  return { ...g, state };
}

async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

describe('emergency stop: cancellation checkpoints (#265)', () => {
  it('during typing: the stop is acknowledged at once, nothing is submitted, the turn is recorded as cancelled', async () => {
    const s = setup();
    const p0 = await s.create();
    const h = hold(s, 'insert', 'before');
    const init = s.engine.initialize(p0.id).catch(() => undefined);
    await waitFor(() => h.state.hit);
    // The page is still typing: the stop must not wait for it.
    const ack = await within(s.engine.stop(p0.id), 1_000);
    expect(ack.done).toBe(true);
    h.release();
    await init;
    for (let i = 0; i < 10; i++) {
      s.clock.tick(1_000);
      await s.engine.tick();
    }
    expect(submits(s)).toBe(0);
    expect((await s.repo.getProject(p0.id))!.status).toBe('stopped');
    const t = setupTurn(s);
    expect(t.state).toBe('pending');
    expect(t.attemptLog?.map((a) => a.outcome)).toEqual(['cancelled']);
    expect(t.error).toMatch(/Nothing was sent/);
  });

  it('between typing and Send: the last checkpoint refuses the Send', async () => {
    const s = setup();
    const p0 = await s.create();
    let stopping: Promise<unknown> = Promise.resolve();
    // The text is typed completely; the owner presses Stop just before Send would be pressed.
    const h = hold(s, 'insert', 'after', async () => {
      stopping = s.engine.stop(p0.id);
      await flush();
    });
    h.release();
    await s.engine.initialize(p0.id);
    await stopping;
    expect(inserts(s)).toBe(1);
    expect(submits(s)).toBe(0);
    const t = setupTurn(s);
    expect(t.attemptLog?.map((a) => a.outcome)).toEqual(['cancelled']);
    expect((await s.repo.getProject(p0.id))!.status).toBe('stopped');
  });

  it('during Send: the outcome is uncertain, never "not sent", and is not retyped without reconciliation', async () => {
    const s = setup();
    const p0 = await s.create();
    // Send was pressed on the page; the confirmation has not come back when the owner stops.
    const h = hold(s, 'submit', 'after');
    const init = s.engine.initialize(p0.id).catch(() => undefined);
    await waitFor(() => h.state.hit);
    const ack = await within(s.engine.stop(p0.id), 1_000);
    expect(ack.done).toBe(true);
    h.release();
    await init;
    const t = setupTurn(s);
    expect(t.state).toBe('uncertain');
    expect(t.attemptLog?.at(-1)?.outcome).toBe('unclear');
    expect(mayTypeWithoutConfirmation(t)).toBe(false);
    expect(t.error).toMatch(/may or may not have been sent/);
    // The message went out exactly once; nothing more is typed afterwards, also after a restart.
    const engine2 = new ResearchLoopEngine({ repo: s.repo, chat: s.world, verifier: s.drive.verifier(), now: s.clock.now });
    await engine2.recover();
    for (let i = 0; i < 10; i++) {
      s.clock.tick(1_000);
      await engine2.tick();
    }
    expect(submits(s)).toBe(1);
    expect(s.world.userTexts(COORD)).toHaveLength(1);
  });

  it('after Send completed: the turn stays submitted (completed), the loop is stopped and nothing more is sent', async () => {
    const s = setup();
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    expect(setupTurn(s).state).toBe('submitted');
    await s.engine.stop(p0.id);
    for (let i = 0; i < 10; i++) {
      s.clock.tick(1_000);
      await s.engine.tick();
    }
    expect(submits(s)).toBe(1);
    expect(setupTurn(s).attemptLog?.map((a) => a.outcome)).toEqual(['sent']);
  });

  it('a stop stored by another worker is honoured at the checkpoint before Send', async () => {
    const s = setup();
    const p0 = await s.create();
    let other: Promise<unknown> = Promise.resolve();
    // A second worker instance (its own in-memory state) stops the loop while this one is typing.
    const h = hold(s, 'insert', 'after', async () => {
      const second = new ResearchLoopEngine({ repo: s.repo, chat: s.world, verifier: s.drive.verifier(), now: s.clock.now });
      other = second.stop(p0.id);
      await other;
    });
    h.release();
    await s.engine.initialize(p0.id);
    await other;
    for (let i = 0; i < 5; i++) {
      s.clock.tick(1_000);
      await s.engine.tick();
    }
    expect(submits(s)).toBe(0);
    expect(setupTurn(s).attemptLog?.map((a) => a.outcome)).toEqual(['cancelled']);
    expect((await s.repo.getProject(p0.id))!.status).toBe('stopped');
  });

  it('a stop requested before a restart is finished after it, and nothing is typed', async () => {
    const s = setup();
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase !== 'initializing');
    // The worker died after the stop was recorded with a save, before the stop itself was stored.
    const p = (await s.repo.getProject(p0.id))!;
    await s.repo.putProject({ ...p, status: 'running', stopRequestedAt: s.clock.now() });
    const before = { i: inserts(s), s: submits(s) };
    const engine2 = new ResearchLoopEngine({ repo: s.repo, chat: s.world, verifier: s.drive.verifier(), now: s.clock.now });
    await engine2.recover();
    for (let i = 0; i < 10; i++) {
      s.clock.tick(1_000);
      await engine2.tick();
    }
    expect((await s.repo.getProject(p0.id))!.status).toBe('stopped');
    expect({ i: inserts(s), s: submits(s) }).toEqual(before);
  });
});

describe('emergency stop: bounded acknowledgment (#265, QA-RB-03)', () => {
  it('a step busy on a non-browser wait is acknowledged as stopping within stopAckMs, then stops and sends nothing', async () => {
    const g = gate();
    let hang = false;
    let entered = false;
    const v: PublicationVerifier & { real?: PublicationVerifier } = {
      verify: async (x) => {
        if (hang) {
          entered = true;
          await g.wait;
        }
        return v.real!.verify(x);
      },
      checkFolder: async (id) => v.real!.checkFolder(id),
    };
    const s = setup({ userUrls: true, slow: { perplexity: 1, gemini: 1 }, deps: { verifier: v, timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000, stopAckMs: 100 } } });
    v.real = s.drive.verifier();
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    // Wait until the step is about to verify a published document, then make that check hang.
    hang = true;
    let stepping: Promise<unknown> = Promise.resolve();
    for (let i = 0; i < 60 && !entered; i++) {
      s.clock.tick(5_000);
      stepping = s.engine.advance(p0.id).catch(() => undefined);
      await Promise.race([stepping, new Promise((r) => setTimeout(r, 10))]);
    }
    expect(entered).toBe(true);
    const before = submits(s);
    const t0 = Date.now();
    const res = await s.engine.emergencyStopAll();
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(res).toEqual({ stopped: [], stopping: [p0.id], failed: [] });
    g.release();
    await stepping;
    for (let i = 0; i < 20 && (await s.repo.getProject(p0.id))!.status !== 'stopped'; i++) await flush();
    for (let i = 0; i < 10; i++) {
      s.clock.tick(5_000);
      await s.engine.tick();
    }
    expect((await s.repo.getProject(p0.id))!.status).toBe('stopped');
    expect(submits(s)).toBe(before);
  });
});

describe('stop does not change the existing duplicate-send guarantees', () => {
  it('a cancelled attempt does not count as "may have gone out"', () => {
    const t: Pick<ChatTurn, 'attemptLog'> = { attemptLog: [{ at: 1, outcome: 'cancelled' }] };
    expect(mayTypeWithoutConfirmation(t)).toBe(true);
    expect(mayTypeWithoutConfirmation({ attemptLog: [{ at: 1, outcome: 'cancelled' }, { at: 2, outcome: 'unclear' }] })).toBe(false);
  });
});
