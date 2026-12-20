/**
 * Linked loops' delivery path through Session 03's verification hub (#201,
 * #233): the hub's verifier is the only Drive read path for a delivery (no
 * second direct `verifyDelivery` call), a receipt the loop does not accept
 * (an M03 hold, a cross-project duplicate) is withdrawn from the ledger and
 * never stored on the assignment, so a restart does not re-seed it, and a
 * project-scope hold shows its own reason, never "duplicate".
 *
 * Synthetic only: fake chat pages, fake Drive (fictional `fixture…` IDs) and a
 * fake register. Fixture-certified; live NOT executed.
 */
import { describe, expect, it, vi } from 'vitest';
import { createBackgroundVerificationHub, loopVerificationHook } from '../../src/background/verificationComposition';
import type { LoopVerificationHook } from '../../src/research/loop/hubGate';
import * as receiptModule from '../../src/research/orchestration/deliveryReceipt';
import { createVerificationHub, receiptId, type VerificationHub } from '../../src/research/verification/projectScope';
import { FOLDER_ID } from '../orchestrationFixtures';
import { pool, type PoolShared } from './poolHarness';

// Counts every call of Session 02's `verifyDelivery`, from the engine or from the hub (both import it from this module).
vi.mock('../../src/research/orchestration/deliveryReceipt', async (orig) => {
  const actual = await orig<typeof import('../../src/research/orchestration/deliveryReceipt')>();
  return { ...actual, verifyDelivery: vi.fn(actual.verifyDelivery) };
});
const directCalls = () => vi.mocked(receiptModule.verifyDelivery).mock.calls.length;

const FOLDER_A = 'fixtureHubRcptFolderA01';
const FOLDER_B = 'fixtureHubRcptFolderB01';
const docUrl = (id: string) => `https://docs.google.com/document/d/${id}/edit`;

type Pool = Awaited<ReturnType<typeof pool>>;

interface Spied {
  hub: VerificationHub;
  hook: LoopVerificationHook;
  /** Calls of the hub verifier's `verifyDelivery`. */
  hubDeliveries: number;
  withdrawn: string[];
}

/** One hub over the shared registry and fake read ports, with call counters. */
function hubOver(shared: PoolShared): Spied {
  const hub = createVerificationHub({ entries: async () => (await shared.registry.list()).map((project) => ({ project })), portsFor: () => ({ drive: shared.drive, sheets: shared.sheet }), now: shared.clock.now });
  const inner = loopVerificationHook({ hub });
  const out: Spied = {
    hub,
    hubDeliveries: 0,
    withdrawn: [],
    hook: {
      async verifierFor(id) {
        const v = await inner.verifierFor(id);
        return {
          ...v,
          verifyDelivery: (input) => {
            out.hubDeliveries++;
            return v.verifyDelivery(input);
          },
        };
      },
      withdraw: (id) => {
        out.withdrawn.push(id);
        return inner.withdraw(id);
      },
    },
  };
  return out;
}

function withHook(s: Pool, hook: LoopVerificationHook | undefined): void {
  if (hook) s.deps.verification = hook;
  else delete s.deps.verification;
  s.restart();
}

/** A worker restart: a new hub seeded from the stored assignments, as the background composes it. */
async function restartedLedger(s: Pool) {
  const { hub, ready } = createBackgroundVerificationHub({ registry: s.registry, profiles: { all: async () => [] }, ports: { drive: s.drive, sheets: s.sheet }, loops: s.repo });
  await ready;
  return hub.ledger.receipts(s.rp.id);
}

const assignments = async (s: Pool) => (await s.engine.view(s.id)).assignments.filter((a) => a.v2).sort((x, y) => x.v2!.assignmentId.localeCompare(y.v2!.assignmentId));

async function untilHeld(s: Pool, max = 80) {
  for (let i = 0; i < max; i++) {
    await s.step();
    if ((await s.engine.view(s.id)).assignments.some((x) => x.status === 'manual_intervention')) return;
  }
  throw new Error('no assignment was held');
}

async function nextHeld(s: Pool) {
  await s.step(10);
  expect(s.nexts).toHaveLength(1);
  await expect(s.engine.requestNext(s.id)).rejects.toThrow();
  expect(s.nexts).toHaveLength(1);
}

describe('research loop: linked delivery through the hub only (#233)', () => {
  it('a linked loop reads Drive for a delivery once, through the hub: the direct verifyDelivery is not called', async () => {
    const a = await pool({ tag: 'rc-one', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const spied = hubOver(a.shared);
    withHook(a, spied.hook);
    await a.engine.linkRegistry(a.id, a.rp.id);
    const before = directCalls();
    await a.engine.start(a.id);
    const p = await a.until((x) => x.status === 'awaiting_user' && x.phase === 'ready');
    expect(p.blockedReason).toMatch(/Round complete/);
    // Every verifyDelivery call came from the hub's verifier: no second, direct read path.
    expect(spied.hubDeliveries).toBeGreaterThanOrEqual(4);
    expect(directCalls() - before).toBe(spied.hubDeliveries);
    const v = await a.engine.view(a.id);
    expect(spied.hub.ledger.receipts(a.rp.id).map((r) => receiptId(r)).sort()).toEqual(v.assignments.map((x) => receiptId(x.v2!.receipt!)).sort());
    expect(spied.withdrawn).toEqual([]);
  });

  it('without a hub, a linked loop keeps the direct verifyDelivery call', async () => {
    const a = await pool({ tag: 'rc-none', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    withHook(a, undefined);
    await a.engine.linkRegistry(a.id, a.rp.id);
    const before = directCalls();
    await a.engine.start(a.id);
    await a.until((x) => x.status === 'awaiting_user' && x.phase === 'ready');
    expect(directCalls() - before).toBeGreaterThanOrEqual(4);
    expect((await a.engine.view(a.id)).assignments.every((x) => x.status === 'completed')).toBe(true);
  });

  it('an M03-held duplicate is withdrawn from the ledger, has no stored receipt and is not re-seeded after a restart', async () => {
    const s = await pool({ perplexity: 1, gemini: 1, tag: 'rc-m03' });
    const spied = hubOver(s.shared);
    withHook(s, spied.hook);
    await s.engine.linkRegistry(s.id, s.rp.id);
    let extra = '';
    for (const [i, r] of s.rp.researchers.entries()) {
      s.convs.get(r.id)!.respond = (text) => {
        s.drive.now = s.clock.t;
        const assignmentId = text.match(/\[Assignment (\S+)/)![1]!;
        const file = text.match(/named exactly "([^"]+)"/)![1]!;
        const evidence = (text.match(/evidence IDs ([^ ]+(?:, [^ ]+)*) in the document/)?.[1] ?? '').split(', ').filter(Boolean);
        const body = `Report for ${assignmentId}. Evidence ${evidence.join(' ')}. ` + 'Synthetic findings. '.repeat(20);
        const id = s.drive.doc(file, FOLDER_ID, body);
        if (i === 0) extra = s.drive.doc(file, FOLDER_ID, body + ' second copy');
        return { polls: 2, text: `Report: ${docUrl(id)}` };
      };
    }
    await s.engine.start(s.id);
    await untilHeld(s);
    await s.step(5);
    let [a1, a2] = await assignments(s);
    expect(a1!.deliveryHold).toMatchObject({ kind: 'duplicate' });
    expect(a1!.v2!.receipt).toBeUndefined();
    expect(a1!.artifact).toBeUndefined();
    // The hub verified and recorded it before the M03 hold: it was withdrawn, so the ledger only has the accepted one.
    expect(spied.withdrawn.length).toBeGreaterThanOrEqual(1);
    const ledgerIds = () => spied.hub.ledger.receipts(s.rp.id).map((r) => r.assignmentId);
    expect(ledgerIds()).not.toContain(a1!.v2!.assignmentId);
    expect(ledgerIds()).toEqual([a2!.v2!.assignmentId]);
    expect(a2!.status).toBe('completed');
    // A restart seeds the ledger from the stored assignments: the held one is not there.
    expect((await restartedLedger(s)).map((r) => r.assignmentId)).toEqual([a2!.v2!.assignmentId]);
    await nextHeld(s);
    // The owner removes the extra copy: the recheck runs the hub again and accepts a NEW receipt (the withdrawn one stays withdrawn).
    s.drive.trash(extra);
    await s.engine.verifyNow(s.id);
    await s.until((x) => x.phase === 'ready');
    [a1, a2] = await assignments(s);
    expect(a1!.status).toBe('completed');
    expect(spied.withdrawn).not.toContain(receiptId(a1!.v2!.receipt!));
    expect(ledgerIds().sort()).toEqual([a1!.v2!.assignmentId, a2!.v2!.assignmentId].sort());
    expect((await restartedLedger(s)).map((r) => r.assignmentId).sort()).toEqual([a1!.v2!.assignmentId, a2!.v2!.assignmentId].sort());
  });

  it('a cross-project duplicate the hub recorded is withdrawn, labelled with its scope reason, and not re-seeded after a restart', async () => {
    const a = await pool({ tag: 'rc-da', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const b = await pool({ tag: 'rc-db', folderId: FOLDER_B, registerRange: 'RegisterB!A1:H', shared: a.shared, integrate: false });
    const spied = hubOver(a.shared);
    withHook(a, spied.hook);
    withHook(b, spied.hook);
    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    await a.until((x) => x.status === 'awaiting_user' && x.phase === 'ready');
    expect(spied.hub.ledger.receipts(a.rp.id)).toHaveLength(4);
    // Project B delivers the same evidence IDs: the hub records each, finds the duplicate, and the loop withdraws it.
    await b.engine.linkRegistry(b.id, b.rp.id);
    await b.engine.start(b.id);
    await untilHeld(b);
    await b.step(40);
    const held = (await assignments(b)).filter((x) => x.status === 'manual_intervention');
    expect(held.length).toBeGreaterThan(0);
    for (const x of held) {
      expect(x.deliveryHold).toMatchObject({ kind: 'scope', scopeReason: 'duplicate_across_projects' });
      expect(x.deliveryHold!.message).toMatch(/Project scope hold \(duplicate across projects\): Duplicate across projects: /);
      expect(x.deliveryHold!.message).not.toMatch(/Duplicate deliverables/);
      expect(x.v2!.receipt).toBeUndefined();
    }
    expect(spied.withdrawn.length).toBeGreaterThanOrEqual(held.length);
    expect(spied.hub.ledger.receipts(b.rp.id)).toEqual([]);
    expect(spied.hub.ledger.receipts(a.rp.id)).toHaveLength(4);
    expect(await restartedLedger(b)).toEqual([]);
    expect(b.nexts).toHaveLength(1);
  });

  it('a cross-project folder hold is labelled with its reason, not as a duplicate, and "Recheck Drive" re-runs the hub check', async () => {
    const a = await pool({ tag: 'rc-xa', folderId: FOLDER_A, registerRange: 'RegisterA!A1:H' });
    const b = await pool({ tag: 'rc-xb', folderId: FOLDER_B, registerRange: 'RegisterB!A1:H', shared: a.shared, deliverInto: () => FOLDER_A });
    const spied = hubOver(a.shared);
    withHook(b, spied.hook);
    await b.engine.linkRegistry(b.id, b.rp.id);
    await b.engine.start(b.id);
    await untilHeld(b);
    await b.step(20);
    const held = (await assignments(b)).filter((x) => x.status === 'manual_intervention');
    expect(held.length).toBeGreaterThan(0);
    for (const x of held) {
      expect(x.deliveryHold).toMatchObject({ kind: 'scope', scopeReason: 'cross_project' });
      expect(x.deliveryHold!.message).toMatch(/Project scope hold \(another project's folder\): .*another project's Drive folder/);
      expect(x.deliveryHold!.message).not.toMatch(/[Dd]uplicate/);
      expect(x.error).toMatch(/held for the owner/);
      expect(x.v2!.receipt).toBeUndefined();
    }
    const n = spied.hubDeliveries;
    const direct = directCalls();
    await b.engine.verifyNow(b.id);
    // The recheck went through the hub again (and only the hub), and the hold stands with its reason.
    expect(spied.hubDeliveries).toBeGreaterThan(n);
    expect(directCalls() - direct).toBe(spied.hubDeliveries - n);
    for (const x of (await assignments(b)).filter((y) => held.some((h) => h.id === y.id))) {
      expect(x.status).toBe('manual_intervention');
      expect(x.deliveryHold).toMatchObject({ kind: 'scope', scopeReason: 'cross_project' });
    }
    await nextHeld(b);
    expect(spied.hub.ledger.receipts(b.rp.id)).toEqual([]);
  });
});
