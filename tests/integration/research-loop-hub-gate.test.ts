/**
 * Project-scoped verification gates for linked research loops (#201, #42):
 * the engine's delivery and register gates go through Session 03's
 * verification hub for loops linked to a registry project, the hub's ledger
 * holds exactly the accepted receipts, and the hub only ever ADDS holds. Unlinked
 * loops keep the direct path; without a hub the engine is unchanged.
 *
 * Synthetic only: fake chat pages, fake Drive folders and a fake register.
 */
import { describe, expect, it } from 'vitest';
import { loopVerificationHook } from '../../src/background/verificationComposition';
import type { LoopVerificationHook } from '../../src/research/loop/hubGate';
import { normalizeProfile, type ProjectVerificationProfile } from '../../src/research/verification/projectProfile';
import { createVerificationHub, type VerificationHub } from '../../src/research/verification/projectScope';
import { isNext } from './loopFakes';
import { setup, until } from './loopHarness';
import { pool, type PoolShared } from './poolHarness';
import { COORD } from './loopFakes';

const FOLDER_A = 'fixtureHubFolderA001';
const FOLDER_B = 'fixtureHubFolderB001';

/** One hub over the shared registry, on the shared fake read ports (one Google connection), with optional profiles. */
function hubOver(shared: PoolShared, profiles: ProjectVerificationProfile[] = []): { hub: VerificationHub; hook: LoopVerificationHook; calls: string[] } {
  const hub = createVerificationHub({
    entries: async () => {
      const byId = new Map(profiles.map((p) => [p.projectId, p]));
      return (await shared.registry.list()).map((project) => {
        const profile = byId.get(project.id);
        return profile ? { project, profile } : { project };
      });
    },
    portsFor: () => ({ drive: shared.drive, sheets: shared.sheet }),
    now: shared.clock.now,
  });
  const inner = loopVerificationHook({ hub });
  const calls: string[] = [];
  return {
    hub,
    calls,
    hook: {
      verifierFor: (id) => {
        calls.push(`verifier:${id}`);
        return inner.verifierFor(id);
      },
      withdraw: (id) => {
        calls.push(`withdraw:${id}`);
        return inner.withdraw(id);
      },
    },
  };
}

type Pool = Awaited<ReturnType<typeof pool>>;
/** Gives a harness the hub (a fresh engine over the same stores, as the background composes it). */
function withHook(s: Pool, hook: LoopVerificationHook | undefined): void {
  if (hook) s.deps.verification = hook;
  else delete s.deps.verification;
  s.restart();
}

/** Steps until an assignment is held for the owner (the harness's `until` takes a synchronous condition). */
async function untilHeld(s: Pool, max = 80) {
  for (let i = 0; i < max; i++) {
    const p = await s.step();
    if ((await s.engine.view(s.id)).assignments.some((x) => x.status === 'manual_intervention')) return p;
  }
  throw new Error('no assignment was held');
}

describe('research loop: project-scoped verification hub gates (#201)', () => {
  it('a linked wave passes both gates and records each accepted receipt in the ledger', async () => {
    const a = await pool({ tag: 'hub-ok', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const { hub, hook, calls } = hubOver(a.shared);
    withHook(a, hook);
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    const p = await a.until((x) => x.status === 'awaiting_user' && x.phase === 'ready');
    expect(p.blockedReason).toMatch(/Round complete/);
    const v = await a.engine.view(a.id);
    expect(v.assignments.every((x) => x.status === 'completed')).toBe(true);
    // One ledger entry per accepted receipt, exactly the receipts the loop stored.
    expect(hub.ledger.receipts(a.rp.id).map((r) => r.fileId).sort()).toEqual(v.assignments.map((x) => x.v2!.receipt!.fileId).sort());
    // The hub's verifier recorded them itself; nothing accepted was withdrawn.
    expect(hub.ledger.receipts(a.rp.id)).toHaveLength(4);
    expect(calls.filter((c) => c.startsWith('withdraw:'))).toEqual([]);
    expect(calls).toContain(`verifier:${a.rp.id}`);
    // The register gate read only this project's register worksheet, read-only.
    expect(a.sheet.calls.every((c) => c.startsWith('getValues:') && c.endsWith(':RegisterA!A1:H'))).toBe(true);
  });

  it("holds a delivery into another linked project's folder as cross-project and sends no Next", async () => {
    const a = await pool({ tag: 'hub-xa', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const b = await pool({ tag: 'hub-xb', folderId: FOLDER_B, registerRange: 'RegisterB!A1:H', shared: a.shared, deliverInto: () => FOLDER_A });
    const { hook } = hubOver(a.shared);
    withHook(b, hook);
    await b.engine.linkRegistry(b.id, b.rp.id);
    await b.engine.start(b.id);
    const p = await untilHeld(b);
    const v = await b.engine.view(b.id);
    const heldOnes = v.assignments.filter((x) => x.status === 'manual_intervention');
    expect(heldOnes.length).toBeGreaterThan(0);
    for (const x of heldOnes) {
      expect(x.error).toMatch(/another project's Drive folder/);
      expect(x.error).toMatch(/held for the owner/);
      expect(x.artifact).toBeUndefined();
      expect(x.v2?.receipt).toBeUndefined();
    }
    // Nothing verifies and the loop never advances: only the first "Next" (the wave request) was sent.
    await b.step(40);
    expect((await b.engine.view(b.id)).assignments.some((x) => x.status === 'completed')).toBe(false);
    expect(b.nexts).toHaveLength(1);
    expect(p.phase).not.toBe('ready');
    await expect(b.engine.requestNext(b.id)).rejects.toThrow();
    expect(b.nexts).toHaveLength(1);
  });

  it('detects a duplicate across projects as soon as a receipt is recorded, without a restart', async () => {
    const a = await pool({ tag: 'hub-da', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const b = await pool({ tag: 'hub-db', folderId: FOLDER_B, registerRange: 'RegisterB!A1:H', shared: a.shared, integrate: false });
    const { hub, hook } = hubOver(a.shared);
    withHook(a, hook);
    withHook(b, hook);
    // Project A delivers and completes its wave: its receipts are recorded live (no seeding, no restart).
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    await a.until((x) => x.status === 'awaiting_user' && x.phase === 'ready');
    expect(hub.ledger.receipts(a.rp.id)).toHaveLength(4);
    // Project B's researchers deliver the same evidence IDs (EV-1-n): held as duplicates, never verified.
    await b.engine.linkRegistry(b.id, b.rp.id);
    await b.engine.start(b.id);
    await untilHeld(b);
    await b.step(40);
    const v = await b.engine.view(b.id);
    expect(v.assignments.some((x) => x.status === 'completed')).toBe(false);
    for (const x of v.assignments.filter((y) => y.status === 'manual_intervention')) expect(x.error).toMatch(/Duplicate across projects: .*Evidence ID EV-1-\d \(W-001-A\d\) is also delivered as W-001-A\d in project prj-hub-da/);
    expect(b.nexts).toHaveLength(1);
  });

  it('holds a project bound to a Google account as auth while the connected account is unknown', async () => {
    const b = await pool({ tag: 'hub-acct', folderId: FOLDER_B, registerRange: 'RegisterB!A1:H' });
    const { hook } = hubOver(b.shared, [normalizeProfile({ projectId: 'prj-hub-acct', accountId: 'acct-synthetic-0001' }, b.clock.t)]);
    withHook(b, hook);
    await b.engine.linkRegistry(b.id, b.rp.id);
    await b.engine.start(b.id);
    const p = await b.until((x) => x.status === 'awaiting_user' && /bound to a different Google account/.test(x.blockedReason ?? ''));
    expect(p.blockedReason).toMatch(/^Google Drive: /);
    const v = await b.engine.view(b.id);
    expect(v.assignments.some((x) => x.status === 'completed' || x.artifact)).toBe(false);
    // Held by the session check (#374), before the first "Next".
    expect(b.nexts).toHaveLength(0);
  });

  it('a failed profile admission holds the wave with its reason, reads nothing from Google, and sends no Next', async () => {
    const a = await pool({ tag: 'hub-adm', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    // The coordinator records rows as "integrated"; this project only admits "verified" rows.
    const { hook } = hubOver(a.shared, [normalizeProfile({ projectId: 'prj-hub-adm', admission: { admittedStatuses: ['verified'] } }, a.clock.t)]);
    const reads: number[] = [];
    withHook(a, {
      ...hook,
      verifierFor: async (id) => {
        const v = await hook.verifierFor(id);
        return {
          ...v,
          admit: (input) => {
            const before = a.drive.calls.length + a.sheet.calls.length;
            const r = v.admit(input);
            reads.push(a.drive.calls.length + a.sheet.calls.length - before);
            return r;
          },
        };
      },
    });
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    const p = await a.until((x) => x.status === 'awaiting_user' && /Admission \(status_not_admitted\)/.test(x.blockedReason ?? ''));
    expect(p.phase).toBe('reconciling');
    expect(p.blockedReason).toMatch(/register status is not one this project admits\. Held for the owner\./);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((n) => n === 0)).toBe(true);
    const round = (await a.repo.detail(a.id))!.rounds.at(-1)!;
    expect(round.state).not.toBe('completed');
    expect(round.wave?.gate?.open).toBe(false);
    await a.step(20);
    expect(a.nexts).toHaveLength(1);
    await expect(a.engine.requestNext(a.id)).rejects.toThrow();
    expect(a.nexts).toHaveLength(1);
  });

  it('a passing profile admission changes nothing: the wave completes as without one', async () => {
    const a = await pool({ tag: 'hub-adm-ok', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const { hook } = hubOver(a.shared, [normalizeProfile({ projectId: 'prj-hub-adm-ok', admission: { admittedStatuses: ['integrated'] }, deliveryPolicy: { requiredDeliverables: [{ kind: 'document', name: 'W-001-A1-Report' }] } }, a.clock.t)]);
    withHook(a, hook);
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    const p = await a.until((x) => x.status === 'awaiting_user' && x.phase === 'ready');
    expect(p.blockedReason).toMatch(/Round complete/);
    expect((await a.repo.detail(a.id))!.rounds.at(-1)!.wave?.gate).toMatchObject({ open: true, problems: [] });
    expect(a.nexts).toHaveLength(1);
  });

  it('keeps the direct path for an unlinked loop: the hub is never asked and nothing is recorded', async () => {
    const calls: string[] = [];
    const spy: LoopVerificationHook = {
      verifierFor: (id) => {
        calls.push(`verifier:${id}`);
        return Promise.reject(new Error('unlinked loops must not reach the hub'));
      },
      withdraw: (id) => {
        calls.push(`withdraw:${id}`);
        return Promise.resolve(false);
      },
    };
    const s = setup({ userUrls: true, autoContinue: false, deps: { verification: spy } });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'ready');
    await s.engine.start(p0.id);
    await until(s, p0.id, async (x) => x.phase === 'ready' && (await s.engine.view(p0.id)).rounds.some((r) => r.state === 'completed' && r.poolWave));
    await s.engine.requestNext(p0.id);
    await s.run(p0.id, 3);
    expect(s.world.userTexts(COORD).filter(isNext).length).toBeGreaterThanOrEqual(1);
    expect(calls).toEqual([]);
  });

  it('without a hub injected, a linked loop runs exactly as before', async () => {
    const a = await pool({ tag: 'hub-none', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    withHook(a, undefined);
    expect(a.deps.verification).toBeUndefined();
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    const p = await a.until((x) => x.status === 'awaiting_user' && x.phase === 'ready');
    expect(p.blockedReason).toMatch(/Round complete/);
    expect((await a.engine.view(a.id)).assignments.every((x) => x.status === 'completed')).toBe(true);
  });
});
