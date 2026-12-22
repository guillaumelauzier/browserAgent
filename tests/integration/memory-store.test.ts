import { describe, expect, it } from 'vitest';
import { requestToPromise, transactionDone } from '../../src/storage/indexeddb/db';
import { MemoryStore, openMemoryDatabase } from '../../src/storage/memory/MemoryStore';
import { MemoryError, type NewMemoryRecord, type VerificationEvidenceInput } from '../../src/storage/memory/types';

let dbSeq = 0;
const T0 = 5_000_000;

/** A store over a fresh database; `restart()` closes it and opens a new store on the same database. */
function setup() {
  const name = `memory-test-${++dbSeq}`;
  let db: IDBDatabase | undefined;
  let t = T0;
  let ids = 0;
  const clock = { now: () => t, advance: (ms: number) => (t += ms) };
  const make = () =>
    new MemoryStore({
      getDb: async () => (db ??= await openMemoryDatabase(name)),
      now: clock.now,
      newId: () => `mem-${++ids}`,
    });
  const ctx = {
    name,
    clock,
    store: make(),
    restart() {
      db?.close();
      db = undefined;
      ctx.store = make();
    },
    raw: async () => (db ??= await openMemoryDatabase(name)),
  };
  return ctx;
}

const rec = (over: Partial<NewMemoryRecord> = {}): NewMemoryRecord => ({
  projectId: 'proj-a',
  kind: 'procedure',
  title: 'Log a synthetic invoice',
  content: 'Open Invoices, press New, fill the amount, press Save.',
  tags: ['invoices'],
  provenance: { source: 'agent', actor: 'agent', ref: 'task-1', capturedAt: T0 },
  retention: { kind: 'pinned' },
  ...over,
});
const outcome: VerificationEvidenceInput = { kind: 'task_outcome', ref: 'task-7', summary: 'Invoice saved and listed', observedAt: T0 };

async function rejects(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return e instanceof MemoryError ? e.code : String(e);
  }
  return undefined;
}

describe('MemoryStore (IndexedDB)', () => {
  it('persists records and their verification across a restart', async () => {
    const s = setup();
    const r = await s.store.create(rec());
    await s.store.verify('proj-a', r.id, [outcome], 1);
    s.restart();
    const back = await s.store.get('proj-a', r.id);
    expect(back).toMatchObject({ status: 'verified', revision: 1, provenance: { source: 'agent', ref: 'task-1' } });
    expect(await s.store.query({ projectId: 'proj-a', trustedOnly: true })).toHaveLength(1);
  });

  it('isolates projects: no read, update or delete crosses a project boundary', async () => {
    const s = setup();
    const a = await s.store.create(rec());
    const b = await s.store.create(rec({ projectId: 'proj-b', title: 'Other project note', kind: 'fact' }));
    expect(await s.store.get('proj-b', a.id)).toBeUndefined();
    expect((await s.store.query({ projectId: 'proj-a' })).map((r) => r.id)).toEqual([a.id]);
    expect((await s.store.query({ projectId: 'proj-b' })).map((r) => r.id)).toEqual([b.id]);
    expect(await rejects(s.store.verify('proj-b', a.id, [outcome], 1))).toBe('not_found');
    expect(await s.store.delete('proj-b', a.id)).toBe(false);
    expect(await s.store.get('proj-a', a.id)).toBeDefined();
    expect(await s.store.deleteProject('proj-b')).toBe(1);
    expect(await s.store.query({ projectId: 'proj-a' })).toHaveLength(1);
  });

  it('trusted retrieval excludes hypotheses, citation-only procedures, rejected and edited records', async () => {
    const s = setup();
    const hyp = await s.store.create(rec({ title: 'Hypothesis' }));
    const cited = await s.store.create(rec({ title: 'Cited only' }));
    expect(await rejects(s.store.verify('proj-a', cited.id, [{ ...outcome, kind: 'source_citation' }], 1))).toBe('insufficient_evidence');
    const good = await s.store.create(rec({ title: 'Good' }));
    await s.store.verify('proj-a', good.id, [outcome], 1);
    const bad = await s.store.create(rec({ title: 'Rejected' }));
    await s.store.verify('proj-a', bad.id, [outcome], 1);
    await s.store.reject('proj-a', bad.id, 'Save button moved');
    const edited = await s.store.create(rec({ title: 'Edited' }));
    await s.store.verify('proj-a', edited.id, [outcome], 1);
    await s.store.revise('proj-a', edited.id, { content: 'New unverified steps.' });

    const trusted = await s.store.query({ projectId: 'proj-a', trustedOnly: true });
    expect(trusted.map((r) => r.title)).toEqual(['Good']);
    expect((await s.store.query({ projectId: 'proj-a' })).map((r) => r.id).sort()).toEqual([hyp.id, cited.id, good.id, bad.id, edited.id].sort());
    // Evidence for the old revision cannot re-verify the edited record.
    expect(await rejects(s.store.verify('proj-a', edited.id, [outcome], 1))).toBe('conflict');
    await s.store.verify('proj-a', edited.id, [outcome], 2);
    expect(await s.store.query({ projectId: 'proj-a', trustedOnly: true })).toHaveLength(2);
  });

  it('filters by kind and tag and orders newest first', async () => {
    const s = setup();
    await s.store.create(rec({ kind: 'fact', title: 'One', tags: ['a'] }));
    s.clock.advance(1);
    await s.store.create(rec({ kind: 'observation', title: 'Two', tags: ['a', 'b'] }));
    expect((await s.store.query({ projectId: 'proj-a' })).map((r) => r.title)).toEqual(['Two', 'One']);
    expect((await s.store.query({ projectId: 'proj-a', kinds: ['fact'] })).map((r) => r.title)).toEqual(['One']);
    expect((await s.store.query({ projectId: 'proj-a', tags: ['B'] })).map((r) => r.title)).toEqual(['Two']);
    expect(await s.store.query({ projectId: 'proj-a', limit: 1 })).toHaveLength(1);
  });

  it('applies retention: expired records are hidden at once and purged, also after a restart', async () => {
    const s = setup();
    const short = await s.store.create(rec({ title: 'Short', retention: { kind: 'ttl', expiresAt: T0 + 1_000 } }));
    const pinned = await s.store.create(rec({ title: 'Pinned' }));
    s.clock.advance(1_000);
    expect(await s.store.get('proj-a', short.id)).toBeUndefined();
    expect((await s.store.query({ projectId: 'proj-a' })).map((r) => r.id)).toEqual([pinned.id]);
    expect(await rejects(s.store.verify('proj-a', short.id, [outcome], 1))).toBe('not_found');
    expect(await s.store.purgeExpired()).toBe(1);
    s.restart();
    const db = await s.raw();
    expect(await requestToPromise(db.transaction('records', 'readonly').objectStore('records').count())).toBe(1);
  });

  it('retention can be changed to pinned before expiry', async () => {
    const s = setup();
    const r = await s.store.create(rec({ retention: { kind: 'ttl', expiresAt: T0 + 10 } }));
    await s.store.setRetention('proj-a', r.id, { kind: 'pinned' });
    s.clock.advance(100);
    expect(await s.store.purgeExpired()).toBe(0);
    expect(await s.store.get('proj-a', r.id)).toBeDefined();
  });

  it('deletion is physical and survives a restart (record, project and everything)', async () => {
    const s = setup();
    const a1 = await s.store.create(rec());
    const a2 = await s.store.create(rec({ title: 'Second' }));
    await s.store.create(rec({ projectId: 'proj-b' }));
    await s.store.create(rec({ projectId: 'proj-c' }));
    expect(await s.store.delete('proj-a', a1.id)).toBe(true);
    s.restart();
    expect(await s.store.get('proj-a', a1.id)).toBeUndefined();
    expect((await s.store.query({ projectId: 'proj-a' })).map((r) => r.id)).toEqual([a2.id]);
    expect(await s.store.deleteProject('proj-a')).toBe(1);
    s.restart();
    expect(await s.store.query({ projectId: 'proj-a' })).toEqual([]);
    expect(await s.store.query({ projectId: 'proj-b' })).toHaveLength(1);
    await s.store.clear();
    s.restart();
    const db = await s.raw();
    expect(await requestToPromise(db.transaction('records', 'readonly').objectStore('records').count())).toBe(0);
  });

  it('never returns, changes or keeps trusting unreadable or newer-schema records, but still deletes them', async () => {
    const s = setup();
    const r = await s.store.create(rec());
    await s.store.verify('proj-a', r.id, [outcome], 1);
    const db = await s.raw();
    const tx = db.transaction('records', 'readwrite');
    const store = tx.objectStore('records');
    const key = `proj-a\u0000${r.id}`;
    const stored = (await requestToPromise(store.get(key))) as Record<string, unknown>;
    store.put({ ...stored, schemaVersion: 99 });
    store.put({ ...stored, key: 'proj-a\u0000broken', id: 'broken', status: 'verified', evidence: 'none' });
    await transactionDone(tx);

    expect(await s.store.get('proj-a', r.id)).toBeUndefined();
    expect(await s.store.query({ projectId: 'proj-a' })).toEqual([]);
    expect(await rejects(s.store.revise('proj-a', r.id, { content: 'overwrite' }))).toBe('unsupported_version');
    expect(await rejects(s.store.revise('proj-a', 'broken', { content: 'overwrite' }))).toBe('invalid');
    const after = (await requestToPromise(db.transaction('records', 'readonly').objectStore('records').get(key))) as Record<string, unknown>;
    expect(after.schemaVersion).toBe(99); // not rewritten by an older build
    expect(await s.store.deleteProject('proj-a')).toBe(2);
  });

  it('refuses secrets and duplicate ids without writing anything', async () => {
    const s = setup();
    expect(await rejects(s.store.create(rec({ content: 'token ya29.SYNTHETICabcdefgh' })))).toBe('secret');
    const fixed = new MemoryStore({ getDb: () => s.raw(), now: s.clock.now, newId: () => 'same' });
    await fixed.create(rec());
    await expect(fixed.create(rec({ title: 'Duplicate' }))).rejects.toBeTruthy();
    expect((await fixed.query({ projectId: 'proj-a' })).map((r) => r.title)).toEqual(['Log a synthetic invoice']);
  });

  it('createAll writes every record or none: invalid input, an id collision and a throw partway leave nothing behind', async () => {
    const s = setup();
    const many = [rec({ title: 'One' }), rec({ title: 'Two', projectId: 'proj-b' }), rec({ title: 'Three' })];
    expect(await s.store.createAll([])).toEqual([]);

    // Invalid input is refused before anything is written.
    expect(await rejects(s.store.createAll([many[0]!, rec({ title: '' })]))).toBe('invalid');
    expect(await s.store.listProjects()).toEqual([]);

    // The last write fails inside IndexedDB (its id is taken): the earlier ones are rolled back.
    const db = await s.raw();
    const ids = ['taken', 'n1', 'n2', 'taken'];
    const colliding = new MemoryStore({ getDb: async () => db, now: s.clock.now, newId: () => ids.shift()! });
    await colliding.create(rec({ title: 'Existing' }));
    expect(await rejects(colliding.createAll(many))).toBeDefined();
    expect((await s.store.query({ projectId: 'proj-a' })).map((r) => r.title)).toEqual(['Existing']);
    expect(await s.store.listProjects()).toEqual(['proj-a']);

    // add() itself throws after two records were queued: those are not committed either.
    const add = IDBObjectStore.prototype.add;
    let calls = 0;
    IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<typeof add>) {
      if (++calls === 3) throw new Error('synthetic add failure');
      return add.apply(this, args);
    };
    try {
      expect(await rejects(s.store.createAll(many))).toMatch(/synthetic add failure/);
    } finally {
      IDBObjectStore.prototype.add = add;
    }
    s.restart();
    expect(await s.store.listProjects()).toEqual(['proj-a']);
    expect(await s.store.query({ projectId: 'proj-a' })).toHaveLength(1);

    const written = await s.store.createAll(many);
    expect(written.map((r) => r.title)).toEqual(['One', 'Two', 'Three']);
    expect(await s.store.query({ projectId: 'proj-a' })).toHaveLength(3);
  });

  it('keeps importedFrom across restarts and edits, and reads records stored without it', async () => {
    const s = setup();
    const plain = await s.store.create(rec());
    const r = await s.store.create(rec({ title: 'Imported', importedFrom: 'old-1' }));
    expect('importedFrom' in plain).toBe(false);
    await s.store.revise('proj-a', r.id, { title: 'Imported and edited' });
    s.restart();
    expect(await s.store.get('proj-a', r.id)).toMatchObject({ id: r.id, importedFrom: 'old-1', title: 'Imported and edited' });
    expect(await s.store.get('proj-a', plain.id)).toEqual(plain);
    expect(await rejects(s.store.create(rec({ importedFrom: 'not an id' })))).toBe('invalid');
  });

  it('opens a database created by an earlier connection without losing records (upgrade path from v0 and reopen at v1)', async () => {
    const s = setup();
    await s.store.create(rec());
    s.restart();
    const db = await s.raw();
    expect(db.version).toBe(1);
    expect([...db.objectStoreNames]).toEqual(['records']);
    expect([...db.transaction('records', 'readonly').objectStore('records').indexNames]).toEqual(['projectId']);
    expect(await s.store.query({ projectId: 'proj-a' })).toHaveLength(1);
  });
});
