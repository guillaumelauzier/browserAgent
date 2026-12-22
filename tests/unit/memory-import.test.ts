import { describe, expect, it } from 'vitest';
import { IMPORTED_TAG, MEMORY_IMPORT_LIMITS, duplicateKey, importDigest, markDuplicates, parseMemoryImport } from '../../src/storage/memory/importFile';
import { createRecord, reviseRecord, verifyRecord } from '../../src/storage/memory/records';
import { MemoryError, type MemoryRecord, type NewMemoryRecord } from '../../src/storage/memory/types';
import { memoryProjectChoice } from '../../src/agent/context/taskMemory';

/** #135: import of an exported memory file, edits of kind, and the per-task project choice. Synthetic data only. */

const NOW = 1_000_000;
const base = (over: Partial<NewMemoryRecord> = {}): NewMemoryRecord => ({
  projectId: 'site:synthetic.example',
  kind: 'fact',
  title: 'Synthetic fact',
  content: 'The Synthetic menu has an Export entry.',
  tags: ['menu'],
  provenance: { source: 'user', actor: 'user', ref: 'side-panel', capturedAt: NOW - 10 },
  retention: { kind: 'pinned' },
  ...over,
});
const verified = (r: MemoryRecord) => verifyRecord(r, [{ kind: 'user_confirmation', ref: 'side-panel', summary: 'checked', observedAt: NOW }], r.revision, NOW);
const file = (records: unknown[], over: Record<string, unknown> = {}) => JSON.stringify({ format: 'browser-agent-memory', schemaVersion: 1, exportedAt: '2026-01-01T00:00:00.000Z', records, ...over });

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof MemoryError ? e.code : 'other';
  }
  return undefined;
}

describe('memory import: file validation', () => {
  it('refuses files that are not a memory export, too large, newer or too long', () => {
    expect(code(() => parseMemoryImport(42, NOW))).toBe('invalid');
    expect(code(() => parseMemoryImport('not json', NOW))).toBe('invalid');
    expect(code(() => parseMemoryImport(JSON.stringify({ format: 'other', schemaVersion: 1, records: [] }), NOW))).toBe('invalid');
    expect(code(() => parseMemoryImport(file([], { schemaVersion: 0 }), NOW))).toBe('invalid');
    expect(code(() => parseMemoryImport(file([], { schemaVersion: 2 }), NOW))).toBe('unsupported_version');
    expect(code(() => parseMemoryImport(file([], { records: 'x' }), NOW))).toBe('invalid');
    expect(code(() => parseMemoryImport('x'.repeat(MEMORY_IMPORT_LIMITS.chars + 1), NOW))).toBe('invalid');
    expect(code(() => parseMemoryImport(file(Array.from({ length: MEMORY_IMPORT_LIMITS.records + 1 }, () => ({}))), NOW))).toBe('invalid');
  });

  it('imports valid records as unverified hypotheses with import provenance, skipping invalid, secret and expired ones', () => {
    const v = { ...verified(createRecord(base(), 'm1', NOW)), trusted: true };
    const procedure = createRecord(base({ kind: 'procedure', title: 'Synthetic steps', content: 'Open the menu, then Export.', retention: { kind: 'ttl', expiresAt: NOW + 100 } }), 'm2', NOW);
    const expired = { ...createRecord(base({ title: 'Old' }), 'm3', NOW), retention: { kind: 'ttl', expiresAt: NOW - 1 } };
    const secret = { ...createRecord(base({ title: 'Token' }), 'm4', NOW), content: 'api_key=sk-SyntheticExample000000000000000000' };
    const noVersion: Record<string, unknown> = { ...createRecord(base({ title: 'Legacy shape' }), 'm5', NOW) };
    delete noVersion.schemaVersion;
    const parsed = parseMemoryImport(file([v, procedure, expired, secret, { id: 'x' }, noVersion]), NOW);
    expect(parsed.items.map((i) => i.action)).toEqual(['add', 'add', 'expired', 'invalid', 'invalid', 'add']);
    expect(parsed.items[3]!.reason).toMatch(/credential/);
    const first = parsed.candidates.get(0)!;
    expect(first).toEqual({
      projectId: 'site:synthetic.example',
      kind: 'fact',
      title: 'Synthetic fact',
      content: 'The Synthetic menu has an Export entry.',
      tags: ['menu', IMPORTED_TAG],
      provenance: { source: 'user', actor: 'import', ref: 'side-panel', capturedAt: NOW - 10 },
      retention: { kind: 'pinned' },
      importedFrom: 'm1',
    });
    // The file's status, evidence and trusted flag are not part of what is written.
    expect(Object.keys(first)).not.toContain('status');
    expect(createRecord(first, 'n1', NOW)).toMatchObject({ status: 'hypothesis', evidence: [], revision: 1 });
    expect(parsed.candidates.get(1)!.retention).toEqual({ kind: 'ttl', expiresAt: NOW + 100 });
  });

  it('marks duplicates deterministically against stored records and earlier records of the file', () => {
    const a = createRecord(base(), 'a', NOW);
    const sameAsA = createRecord(base(), 'b', NOW);
    const otherProject = createRecord(base({ projectId: 'site:other.example' }), 'c', NOW);
    const differentKind = createRecord(base({ kind: 'observation' }), 'd', NOW);
    const parsed = parseMemoryImport(file([a, sameAsA, otherProject, differentKind]), NOW);
    const none = markDuplicates(parsed, new Set());
    expect(none.items.map((i) => i.action)).toEqual(['add', 'duplicate', 'add', 'add']);
    expect([...none.candidates.keys()]).toEqual([0, 2, 3]);
    const stored = markDuplicates(parsed, new Set([duplicateKey(a)]));
    expect(stored.items.map((i) => i.action)).toEqual(['duplicate', 'duplicate', 'add', 'add']);
    expect(stored.items[0]!.reason).toMatch(/already stored/);
    expect(markDuplicates(parsed, new Set([duplicateKey(a)]))).toEqual(stored);
  });

  it('digests the exact file text', async () => {
    const d = await importDigest(file([]));
    expect(d).toMatch(/^[0-9a-f]{64}$/);
    expect(await importDigest(file([]))).toBe(d);
    expect(await importDigest(`${file([])} `)).not.toBe(d);
  });
});

describe('memory edits: kind', () => {
  it('changing the kind is a new revision and drops verification', () => {
    const v = verified(createRecord(base(), 'm1', NOW));
    const next = reviseRecord(v, { kind: 'procedure' }, NOW + 1);
    expect(next).toMatchObject({ kind: 'procedure', status: 'hypothesis', revision: 2 });
    expect(next.verifiedAt).toBeUndefined();
    expect(reviseRecord(v, { kind: 'fact' }, NOW + 1)).toBe(v);
    expect(code(() => reviseRecord(v, { kind: 'secret' as never }, NOW))).toBe('invalid');
  });
});

describe('per-task memory project choice', () => {
  it('keeps the default for empty input and validates explicit ids', () => {
    for (const v of [undefined, null, '', '   ']) expect(memoryProjectChoice(v)).toBeUndefined();
    expect(memoryProjectChoice(' project:synthetic-report ')).toBe('project:synthetic-report');
    expect(memoryProjectChoice('site:shop.example')).toBe('site:shop.example');
    for (const v of ['bad project', 'x/y', 'a'.repeat(129), 7]) expect(() => memoryProjectChoice(v)).toThrow(expect.objectContaining({ code: 'INVALID_ACTION' }));
  });
});
