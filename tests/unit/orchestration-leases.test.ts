import { describe, expect, it } from 'vitest';
import { IndexedDbLeaseStore, MemoryLeaseStore, type LeaseStore } from '../../src/research/orchestration/leases';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { T0 } from '../orchestrationFixtures';

const KEY = 'perplexity:fixture-conv-1';
const TTL = 60_000;

const stores: [string, () => Promise<LeaseStore>][] = [
  ['memory', async () => new MemoryLeaseStore()],
  [
    'indexeddb',
    async () => {
      const db = await openDatabase(`leases-${Math.random()}`);
      return new IndexedDbLeaseStore(async () => db);
    },
  ],
];

const req = (holder: string, now = T0, extra: Partial<{ projectId: string; agentId: string; conversationKey: string; ttlMs: number }> = {}) => ({
  conversationKey: KEY,
  projectId: 'prj-a',
  agentId: 'perplexity-a1',
  holder,
  now,
  ttlMs: TTL,
  ...extra,
});

describe.each(stores)('conversation leases (#36, %s)', (_name, make) => {
  it('concurrent acquires yield exactly one owner', async () => {
    const store = await make();
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => store.acquire(req(`worker-${i}`))));
    const winners = results.filter((r) => r.ok);
    expect(winners).toHaveLength(1);
    const owner = winners[0]!.ok ? winners[0]!.lease : undefined;
    expect(owner?.fencingToken).toBe(1);
    for (const r of results.filter((x) => !x.ok)) expect(r).toMatchObject({ ok: false, reason: 'held', heldBy: owner!.holder });
    expect(await store.current(KEY, T0)).toMatchObject({ holder: owner!.holder });
  });

  it('concurrent acquires across many conversations each get one owner', async () => {
    const store = await make();
    const keys = Array.from({ length: 5 }, (_, i) => `gemini:fixture-c${i}`);
    const results = await Promise.all(keys.flatMap((k) => Array.from({ length: 4 }, (_, w) => store.acquire(req(`w${w}`, T0, { conversationKey: k })))));
    for (const k of keys) expect(results.filter((r) => r.ok && r.lease.conversationKey === k)).toHaveLength(1);
    expect(await store.live(T0)).toHaveLength(5);
  });

  it('fencing tokens strictly increase across expiry, takeover and release', async () => {
    const store = await make();
    const tokens: number[] = [];
    let now = T0;
    for (let i = 0; i < 6; i++) {
      const r = await store.acquire(req(`w${i}`, now));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      tokens.push(r.lease.fencingToken);
      if (i % 2) await store.release(KEY, r.lease.fencingToken, now + 1);
      now += TTL + 1; // let it expire either way
    }
    expect(tokens).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('a stale worker cannot submit after takeover', async () => {
    const store = await make();
    const a = await store.acquire(req('worker-a'));
    if (!a.ok) throw new Error('expected lease');
    expect(await store.validateFence(KEY, a.lease.fencingToken, T0 + 10)).toMatchObject({ ok: true });
    // B cannot take A's live lease.
    expect(await store.acquire(req('worker-b', T0 + TTL - 1))).toMatchObject({ ok: false, reason: 'held' });
    // A stalls past expiry; B takes over with a higher token.
    const b = await store.acquire(req('worker-b', T0 + TTL + 1));
    if (!b.ok) throw new Error('expected takeover');
    expect(b.lease.fencingToken).toBeGreaterThan(a.lease.fencingToken);
    expect(await store.validateFence(KEY, a.lease.fencingToken, T0 + TTL + 2)).toEqual({ ok: false, reason: 'superseded' });
    expect(await store.renew({ conversationKey: KEY, holder: 'worker-a', fencingToken: a.lease.fencingToken, now: T0 + TTL + 2, ttlMs: TTL })).toMatchObject({ ok: false, reason: 'superseded' });
    expect(await store.release(KEY, a.lease.fencingToken, T0 + TTL + 2)).toMatchObject({ ok: false, reason: 'superseded' });
    expect(await store.validateFence(KEY, b.lease.fencingToken, T0 + TTL + 2)).toMatchObject({ ok: true });
  });

  it('an expired lease fails the fence even before anyone takes over', async () => {
    const store = await make();
    const a = await store.acquire(req('worker-a'));
    if (!a.ok) throw new Error('expected lease');
    expect(await store.validateFence(KEY, a.lease.fencingToken, T0 + TTL)).toEqual({ ok: false, reason: 'expired' });
    expect(await store.renew({ conversationKey: KEY, holder: 'worker-a', fencingToken: a.lease.fencingToken, now: T0 + TTL, ttlMs: TTL })).toMatchObject({ ok: false, reason: 'expired' });
  });

  it('renew extends a live lease and keeps the token', async () => {
    const store = await make();
    const a = await store.acquire(req('worker-a'));
    if (!a.ok) throw new Error('expected lease');
    const r = await store.renew({ conversationKey: KEY, holder: 'worker-a', fencingToken: a.lease.fencingToken, now: T0 + TTL - 5, ttlMs: TTL });
    expect(r).toMatchObject({ ok: true, lease: { fencingToken: 1, expiresAt: T0 + 2 * TTL - 5 } });
    expect(await store.acquire(req('worker-b', T0 + TTL + 1))).toMatchObject({ ok: false, reason: 'held' });
    expect(await store.renew({ conversationKey: KEY, holder: 'worker-b', fencingToken: 1, now: T0 + TTL, ttlMs: TTL })).toMatchObject({ ok: false });
  });

  it('release requires the matching token and never reuses it', async () => {
    const store = await make();
    const a = await store.acquire(req('worker-a'));
    if (!a.ok) throw new Error('expected lease');
    expect(await store.release(KEY, 99, T0 + 1)).toMatchObject({ ok: false, reason: 'unknown' });
    expect(await store.release(KEY, 0, T0 + 1)).toMatchObject({ ok: false });
    expect(await store.current(KEY, T0 + 1)).toBeDefined();
    expect(await store.release(KEY, a.lease.fencingToken, T0 + 2)).toMatchObject({ ok: true });
    expect(await store.release(KEY, a.lease.fencingToken, T0 + 3)).toMatchObject({ ok: false, reason: 'released' });
    expect(await store.validateFence(KEY, a.lease.fencingToken, T0 + 3)).toEqual({ ok: false, reason: 'released' });
    const b = await store.acquire(req('worker-b', T0 + 4));
    expect(b).toMatchObject({ ok: true, lease: { fencingToken: 2 } });
  });

  it('a conversation is never leased by two projects', async () => {
    const store = await make();
    const a = await store.acquire(req('worker-a'));
    if (!a.ok) throw new Error('expected lease');
    await store.release(KEY, a.lease.fencingToken, T0 + 1);
    // Released and even expired: still bound to project A.
    expect(await store.acquire(req('worker-x', T0 + 10 * TTL, { projectId: 'prj-b' }))).toEqual({ ok: false, reason: 'cross_project', projectId: 'prj-a' });
    expect(await store.unbind(KEY, 'prj-b', T0 + 10 * TTL)).toBe(false);
    // Project A is archived and unbinds; B may then lease it, with a token above A's.
    expect(await store.unbind(KEY, 'prj-a', T0 + 10 * TTL)).toBe(true);
    expect(await store.acquire(req('worker-x', T0 + 10 * TTL, { projectId: 'prj-b' }))).toMatchObject({ ok: true, lease: { projectId: 'prj-b', fencingToken: 2 } });
  });

  it('unbind is refused while a live lease exists', async () => {
    const store = await make();
    await store.acquire(req('worker-a'));
    expect(await store.unbind(KEY, 'prj-a', T0 + 1)).toBe(false);
  });

  it('a fence check with a holder refuses a lease held by another holder (#174 D1)', async () => {
    const store = await make();
    const a = await store.acquire(req('worker-a#gen-0000000000000001'));
    if (!a.ok) throw new Error('not acquired');
    expect((await store.validateFence(KEY, a.lease.fencingToken, T0 + 1, 'worker-a#gen-0000000000000001')).ok).toBe(true);
    expect(await store.validateFence(KEY, a.lease.fencingToken, T0 + 1, 'worker-b#gen-0000000000000002')).toEqual({ ok: false, reason: 'superseded' });
    // Without a holder, the token alone decides (the existing contract).
    expect((await store.validateFence(KEY, a.lease.fencingToken, T0 + 1)).ok).toBe(true);
  });

  it('takeover with the current token issues a higher token and fences the previous holder (#174 D1, D2)', async () => {
    const store = await make();
    const a = await store.acquire(req('gen-a'));
    if (!a.ok) throw new Error('not acquired');
    const t = await store.takeover({ conversationKey: KEY, fencingToken: a.lease.fencingToken, holder: 'gen-b', now: T0 + 5, ttlMs: TTL });
    expect(t).toMatchObject({ ok: true, lease: { holder: 'gen-b', fencingToken: a.lease.fencingToken + 1, projectId: 'prj-a', agentId: 'perplexity-a1', expiresAt: T0 + 5 + TTL } });
    // The previous holder can neither send, renew nor take it back with its old token.
    expect(await store.validateFence(KEY, a.lease.fencingToken, T0 + 6)).toEqual({ ok: false, reason: 'superseded' });
    expect(await store.renew({ conversationKey: KEY, holder: 'gen-a', fencingToken: a.lease.fencingToken, now: T0 + 6, ttlMs: TTL })).toEqual({ ok: false, reason: 'superseded' });
    expect(await store.takeover({ conversationKey: KEY, fencingToken: a.lease.fencingToken, holder: 'gen-a', now: T0 + 6, ttlMs: TTL })).toEqual({ ok: false, reason: 'superseded' });
    // A released lease, an unknown token or an unknown conversation is never taken over.
    if (!t.ok) return;
    await store.release(KEY, t.lease.fencingToken, T0 + 7);
    expect(await store.takeover({ conversationKey: KEY, fencingToken: t.lease.fencingToken, holder: 'gen-c', now: T0 + 8, ttlMs: TTL })).toEqual({ ok: false, reason: 'released' });
    expect(await store.takeover({ conversationKey: KEY, fencingToken: 99, holder: 'gen-c', now: T0 + 8, ttlMs: TTL })).toEqual({ ok: false, reason: 'unknown' });
    expect(await store.takeover({ conversationKey: 'gemini:none', fencingToken: 1, holder: 'gen-c', now: T0 + 8, ttlMs: TTL })).toEqual({ ok: false, reason: 'unknown' });
    expect(await store.takeover({ conversationKey: KEY, fencingToken: t.lease.fencingToken, holder: '', now: T0 + 8, ttlMs: TTL })).toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects invalid requests', async () => {
    const store = await make();
    expect(await store.acquire(req('w', T0, { ttlMs: 0 }))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(await store.acquire(req('', T0))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(await store.acquire(req('w', T0, { conversationKey: '' }))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(await store.validateFence('perplexity:fixture-none', 1, T0)).toEqual({ ok: false, reason: 'unknown' });
  });
});

describe('IndexedDB lease durability (#36)', () => {
  it('tokens survive reopening the store', async () => {
    const name = `leases-${Math.random()}`;
    const db1 = await openDatabase(name);
    const s1 = new IndexedDbLeaseStore(async () => db1);
    const a = await s1.acquire(req('worker-a'));
    if (!a.ok) throw new Error('expected lease');
    db1.close();
    const db2 = await openDatabase(name);
    const s2 = new IndexedDbLeaseStore(async () => db2);
    expect(await s2.current(KEY, T0 + 1)).toMatchObject({ holder: 'worker-a', fencingToken: 1 });
    const b = await s2.acquire(req('worker-b', T0 + TTL + 1));
    expect(b).toMatchObject({ ok: true, lease: { fencingToken: 2 } });
    expect(await s2.validateFence(KEY, 1, T0 + TTL + 2)).toEqual({ ok: false, reason: 'superseded' });
    db2.close();
  });
});
