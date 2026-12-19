import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { effectiveStatus, renderCompatibilityTable, validateMatrix, type CompatEntry, type CompatEvidence, type CompatMatrix } from '../../src/research/compatibility';

const ROOT = resolve(import.meta.dirname, '../..');
const matrix = JSON.parse(readFileSync(join(ROOT, 'docs/provider-compatibility.json'), 'utf8')) as CompatMatrix;
const doc = readFileSync(join(ROOT, 'docs/PROVIDER-COMPATIBILITY.md'), 'utf8');
const asOf = Date.parse(`${matrix.asOf}T00:00:00Z`);
const opts = { now: asOf, maxEvidenceAgeDays: matrix.policy.maxEvidenceAgeDays };

describe('provider compatibility matrix (#55)', () => {
  it('is structurally valid', () => {
    expect(validateMatrix(matrix)).toEqual([]);
  });

  it('keeps the documented table in sync with the JSON source of truth', () => {
    const m = doc.match(/<!-- compat-matrix:start -->\n([\s\S]*?)\n<!-- compat-matrix:end -->/);
    expect(m, 'markers in docs/PROVIDER-COMPATIBILITY.md').not.toBeNull();
    expect(m![1]).toBe(renderCompatibilityTable(matrix));
  });

  it('cites only fixtures and tests that exist, by file and test name', () => {
    for (const e of matrix.entries) {
      for (const x of e.evidence) {
        const path = join(ROOT, x.path);
        expect(existsSync(path), `${e.id}: ${x.path}`).toBe(true);
        expect(readFileSync(path, 'utf8').includes(x.test), `${e.id}: "${x.test}" in ${x.path}`).toBe(true);
      }
    }
  });

  it('gives every supported or partial capability dated, current, passing evidence', () => {
    const claimed = matrix.entries.filter((e) => e.claimedStatus === 'supported' || e.claimedStatus === 'partial');
    expect(claimed.length).toBeGreaterThan(0);
    for (const e of claimed) {
      const r = effectiveStatus(e, opts);
      expect(r.newest, e.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(r.status, e.id).toBe(e.claimedStatus);
    }
  });

  it('records no live certification: live status stays unknown or not-verified', () => {
    for (const e of matrix.entries) {
      expect(['unknown', 'not-verified'], e.id).toContain(effectiveStatus(e, opts).live);
      expect(e.evidence.some((x) => x.kind === 'live'), e.id).toBe(false);
    }
  });

  it('shows proposed capabilities without evidence as unknown', () => {
    // The matrix may have no proposed rows left (#31 moved the last one); the rule is still checked on a synthetic row.
    const proposed = [...matrix.entries.filter((e) => e.claimedStatus === 'proposed'), { id: 'synthetic.proposed', claimedStatus: 'proposed' as const, evidence: [], liveStatus: 'unknown' as const }];
    for (const e of proposed) expect(effectiveStatus(e, opts).status, e.id).toBe('unknown');
  });
});

describe('effectiveStatus', () => {
  const ev = (over: Partial<CompatEvidence> = {}): CompatEvidence => ({ kind: 'unit', path: 'tests/x.test.ts', test: 'x', sha: 'a'.repeat(40), date: '2026-12-01', result: 'pass', ...over });
  const entry = (over: Partial<CompatEntry> = {}): Pick<CompatEntry, 'claimedStatus' | 'evidence' | 'liveStatus'> => ({ claimedStatus: 'supported', evidence: [ev()], liveStatus: 'not-verified', ...over });
  const at = (day: string) => ({ now: Date.parse(`${day}T00:00:00Z`), maxEvidenceAgeDays: 30 });

  it('keeps the claimed status with current passing evidence', () => {
    expect(effectiveStatus(entry(), at('2026-12-31'))).toMatchObject({ status: 'supported', newest: '2026-12-01', reasons: [] });
  });

  it('downgrades to stale when the newest evidence is older than the policy', () => {
    const r = effectiveStatus(entry({ evidence: [ev({ date: '2026-10-01' }), ev({ date: '2026-11-01' })] }), at('2026-12-31'));
    expect(r).toMatchObject({ status: 'stale', newest: '2026-11-01' });
  });

  it('downgrades to failing when any fixture fails, even with newer passes', () => {
    expect(effectiveStatus(entry({ evidence: [ev(), ev({ result: 'fail', date: '2026-11-15' })] }), at('2026-12-02')).status).toBe('failing');
  });

  it('is unknown without evidence, except a deliberate unsupported', () => {
    expect(effectiveStatus(entry({ evidence: [] }), at('2026-12-02')).status).toBe('unknown');
    expect(effectiveStatus(entry({ claimedStatus: 'unsupported', evidence: [] }), at('2026-12-02')).status).toBe('unsupported');
  });

  it('never reports live verified without passing live evidence', () => {
    expect(effectiveStatus(entry({ liveStatus: 'verified' }), at('2026-12-02')).live).toBe('not-verified');
    expect(effectiveStatus(entry({ liveStatus: 'verified', evidence: [ev({ kind: 'live' })] }), at('2026-12-02')).live).toBe('verified');
  });

  it('flags supported claims without evidence, short SHAs and bad dates', () => {
    const bad: CompatMatrix = {
      schemaVersion: 1,
      asOf: '2026-12-19',
      policy: { maxEvidenceAgeDays: 90 },
      entries: [
        { id: 'a', provider: 'P', interface: 'i', capability: 'c', claimedStatus: 'supported', evidence: [], liveStatus: 'unknown', selectorDrift: 'n', issues: [] },
        { id: 'a', provider: 'P', interface: 'i', capability: 'c', claimedStatus: 'partial', evidence: [ev({ sha: 'abc1234', date: '19/12/2026' })], liveStatus: 'unknown', selectorDrift: ' ', issues: [] },
      ],
    };
    expect(validateMatrix(bad)).toEqual([
      'Entry a: supported without dated passing evidence.',
      'Entry a: duplicate id.',
      'Entry a: partial without dated passing evidence.',
      'Entry a: selectorDrift note is empty.',
      'Entry a: evidence sha must be a full 40-character commit SHA.',
      'Entry a: evidence date must be YYYY-MM-DD.',
    ]);
  });
});
