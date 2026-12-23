/**
 * Linked research loops through the verification hub: properties from the
 * independent review of PR #228 (account binding before any read, a failed
 * ledger seed, a busy hub, the profile's stricter minChars). Synthetic
 * fixtures only.
 */
import { describe, expect, it, vi } from 'vitest';
import { createBackgroundVerificationHub, loopVerificationHook } from '../../src/background/verificationComposition';
import * as deliveryFlow from '../../src/research/loop/deliveryFlow';
import { HUB_UNAVAILABLE, hubVerifyDelivery, type LoopVerificationHook } from '../../src/research/loop/hubGate';
import { ProjectAdmission } from '../../src/research/loop/projectAdmission';
import { normalizeProfile, type ProjectVerificationProfile } from '../../src/research/verification/projectProfile';
import { createVerificationHub, ProjectScopeError, receiptId } from '../../src/research/verification/projectScope';
import { pool, type PoolShared } from './poolHarness';

// The M03 step after the hub verified a delivery; a test makes it throw once.
vi.mock('../../src/research/loop/deliveryFlow', async (orig) => {
  const actual = await orig<typeof import('../../src/research/loop/deliveryFlow')>();
  return { ...actual, afterVerified: vi.fn(actual.afterVerified) };
});

const FOLDER_A = 'fixtureReviewFolderA001';

function hubOver(shared: PoolShared, profiles: ProjectVerificationProfile[]) {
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
  return { hub, hook: loopVerificationHook({ hub }) };
}

describe('linked research loop through the verification hub (PR #228 review)', () => {
  it('F1: an account-bound project reads nothing from Sheets at the register gate (fail closed BEFORE any read)', async () => {
    const a = await pool({ tag: 'rv-acct', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const profiles: ProjectVerificationProfile[] = [];
    const { hook } = hubOver(a.shared, profiles);
    a.deps.verification = hook;
    a.restart();
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    for (let i = 0; i < 80; i++) {
      const q = await a.step();
      if (q.phase === 'reconciling') break;
    }
    expect((await a.engine.view(a.id)).assignments.every((x) => x.status === 'completed')).toBe(true);
    expect((await a.repo.getProject(a.id))!.phase).toBe('reconciling');
    // The owner binds the project to an account (or switches the connected account) before the register gate.
    profiles.push(normalizeProfile({ projectId: a.rp.id, accountId: 'acct-synthetic-0001' }, a.clock.t));
    const sheetReadsBefore = a.sheet.calls.length;
    const driveReadsBefore = a.drive.calls.length;
    const p = await a.until((x) => x.status === 'awaiting_user' && /bound to a different Google account/.test(x.blockedReason ?? ''));
    expect(p.phase).not.toBe('ready');
    expect({ sheets: a.sheet.calls.length - sheetReadsBefore, drive: a.drive.calls.length - driveReadsBefore }).toEqual({ sheets: 0, drive: 0 });
  });

  it('F1b: a project bound from the start reads nothing from Drive before it is held as auth (wave baseline included)', async () => {
    const b = await pool({ tag: 'rv-acct0', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const { hook } = hubOver(b.shared, [normalizeProfile({ projectId: 'prj-rv-acct0', accountId: 'acct-synthetic-0001' }, b.clock.t)]);
    b.deps.verification = hook;
    b.restart();
    await b.engine.linkRegistry(b.id, b.rp.id);
    const before = b.drive.calls.length;
    await b.engine.start(b.id);
    await b.until((x) => x.status === 'awaiting_user' && /bound to a different Google account/.test(x.blockedReason ?? ''));
    expect(b.drive.calls.slice(before)).toEqual([]);
  });

  // Project admission (#214) x account pre-check (#228): a loop held for the owner releases its slot like any other hold.
  for (const [name, setup] of [
    ['an account mismatch', (a: Awaited<ReturnType<typeof pool>>) => hubOver(a.shared, [normalizeProfile({ projectId: a.rp.id, accountId: 'acct-synthetic-0001' }, a.clock.t)]).hook],
    ['an unavailable hub (HUB_UNAVAILABLE)', (): LoopVerificationHook => ({ verifierFor: () => Promise.reject(new ProjectScopeError('invalid_profile', 'invalid (synthetic)')), withdraw: async () => false })],
  ] as const) {
    it(`a linked loop held for ${name} releases its admission slot to the next queued loop`, async () => {
      const a = await pool({ tag: `rv-adm-${name.length}`, folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
      const admission = new ProjectAdmission({ maxActive: () => 1 });
      a.deps.admission = admission;
      a.restart();
      await a.engine.linkRegistry(a.id, a.rp.id);
      await a.engine.start(a.id);
      // The loop holds the single slot inside its wave (a new round is a wave boundary, where it would yield).
      await a.until((x) => !!x.currentRoundId);
      // The hold begins mid-wave; one present from the start stops at the session check (#374).
      a.deps.verification = setup(a);
      await a.engine.tick(); // nobody waits yet: admission records the loop's current round
      expect((await a.repo.getProject(a.id))!.status).toBe('running');
      // A second running loop (between rounds, so a step does nothing) waits for the slot.
      const other = { ...(await a.repo.getProject(a.id))!, id: 'loop-synthetic-queued', status: 'running' as const, phase: 'ready' as const, orchestration: undefined, createdAt: a.clock.t + 1 };
      await a.repo.putProject(other);
      await a.engine.tick();
      expect(await admission.view()).toMatchObject({ active: [{ projectId: a.id }], queue: [{ projectId: other.id }] });
      const held = await a.until((x) => x.status === 'awaiting_user');
      expect(held.blockedReason).toMatch(name.startsWith('an account') ? /bound to a different Google account/ : new RegExp(HUB_UNAVAILABLE.slice(0, 40)));
      await a.engine.tick();
      const v = await admission.view();
      expect(v.active.map((e) => e.projectId)).toEqual([other.id]);
      expect(v.queue).toEqual([]);
    });
  }

  it('F2: a failed ledger seed fails closed (no verifier until the stored receipts are loaded)', async () => {
    const errors: unknown[] = [];
    const v = createBackgroundVerificationHub(
      {
        registry: { list: async () => [{ id: 'prj-rv', drive: { folderId: 'fixtureReviewFolder0000' } } as never] },
        profiles: { all: async () => [] },
        ports: { drive: { fileMeta: async () => { throw new Error('x'); }, listFolder: async () => [], readText: async () => '' }, sheets: { getValues: async () => [] } },
        loops: { listProjects: () => Promise.reject(new Error('IndexedDB unavailable (synthetic)')), detail: async () => undefined },
      },
      (e) => errors.push(e),
    );
    await v.ready;
    expect(errors).toHaveLength(1);
    await expect(loopVerificationHook(v).verifierFor('prj-rv')).rejects.toThrow();
  });

  it('F3: a busy hub queue is a transient hold, never "missing" (which runs the publication timeout)', async () => {
    const busy: LoopVerificationHook = {
      verifierFor: () => Promise.reject(new ProjectScopeError('busy', 'Too many verification requests (synthetic).')),
      withdraw: async () => false,
    };
    const res = await hubVerifyDelivery(busy, 'prj-rv', {} as never);
    expect(res.status).not.toBe('missing');
  });

  it('F3a: a busy hub during the session check is waited for, never turned into an owner hold (#374)', async () => {
    const a = await pool({ tag: 'rv-busy0', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const { hook } = hubOver(a.shared, []);
    a.deps.verification = { ...hook, verifierFor: () => Promise.reject(new ProjectScopeError('busy', 'busy (synthetic)')) };
    a.restart();
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    for (let i = 0; i < 5; i++) expect(await a.step()).toMatchObject({ status: 'running', phase: 'checking_sessions' });
    expect(a.nexts).toHaveLength(0);
    a.deps.verification = hook;
    await a.until(() => a.nexts.length === 1);
  });

  it('F3b: engine: a persistently busy hub times the assignment out as "not found" (an optional researcher then resolves the barrier)', async () => {
    const a = await pool({ tag: 'rv-busy', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    a.deps.verification = { verifierFor: () => Promise.reject(new ProjectScopeError('busy', 'busy (synthetic)')), withdraw: async () => false };
    a.restart();
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    for (let i = 0; i < 120; i++) {
      await a.step();
      a.clock.tick(60_000);
    }
    const v = await a.engine.view(a.id);
    expect(v.assignments.filter((x) => x.status === 'timed_out').map((x) => [x.v2?.required, x.error])).toEqual([]);
  });

  it("F4: a profile's stricter minChars applies to a linked loop (the PR says the hub's verdict is then stricter)", async () => {
    const a = await pool({ tag: 'rv-min', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const { hook } = hubOver(a.shared, [normalizeProfile({ projectId: 'prj-rv-min', deliveryPolicy: { minChars: 50_000 } }, a.clock.t)]);
    a.deps.verification = hook;
    a.restart();
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    await a.step(60);
    expect((await a.engine.view(a.id)).assignments.filter((x) => x.status === 'completed').length).toBe(0);
  });

  it('a throwing M03 check after the hub verified a delivery withdraws the receipt the hub recorded', async () => {
    const a = await pool({ tag: 'rv-throw', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const { hub, hook } = hubOver(a.shared, []);
    const withdrawn: string[] = [];
    a.deps.verification = { ...hook, withdraw: (id) => (withdrawn.push(id), hook.withdraw(id)) };
    a.restart();
    await a.engine.linkRegistry(a.id, a.rp.id);
    vi.mocked(deliveryFlow.afterVerified).mockRejectedValueOnce(new Error('synthetic package check failure'));
    await a.engine.start(a.id);
    for (let i = 0; i < 80 && !withdrawn.length; i++) await a.step().catch(() => undefined);
    expect(withdrawn).toHaveLength(1);
    // Withdrawn: never evidence again, and no assignment stores it.
    expect(hub.ledger.isWithdrawn(withdrawn[0]!)).toBe(true);
    expect((await a.engine.view(a.id)).assignments.filter((x) => x.v2?.receipt && receiptId(x.v2.receipt) === withdrawn[0])).toEqual([]);
  });
});
