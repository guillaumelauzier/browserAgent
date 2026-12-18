import { describe, expect, it } from 'vitest';
import { applyRemap, describeDrift, detectColumnDrift, jobBindings } from '../../src/jobs/columns';
import type { JobRecord } from '../../src/jobs/types';

const job = (headers: string[], extra: Partial<JobRecord['config']> = {}): Pick<JobRecord, 'config' | 'headers'> => ({
  headers,
  config: {
    source: { kind: 'local', tableId: 't', name: 'T' },
    headerRow: 1,
    columns: [
      { index: 1, header: 'Company', variable: 'company', role: 'input' },
      { index: 2, header: 'Email', variable: 'email', role: 'output' },
      { index: 3, header: 'Notes', variable: 'notes', role: 'ignore' },
    ],
    mode: 'agent',
    instruction: '',
    statusColumn: 4,
    overwrite: false,
    reprocess: false,
    ...extra,
  },
});

const base = ['Company', 'Email', 'Notes', 'Agent status'];
const check = (j: ReturnType<typeof job>, current: string[], allowBlankStatus = false) =>
  detectColumnDrift(j.headers, jobBindings(j), current, { lastCol: 4, allowBlankStatus, now: 1 });

describe('column drift detection', () => {
  it('accepts an unchanged header row, cosmetic case/space changes and edits to unused columns', () => {
    const j = job(base);
    expect(check(j, base)).toBeUndefined();
    expect(check(j, [' company ', 'EMAIL', 'Notes', 'Agent  status'])).toBeUndefined();
    expect(check(j, ['Company', 'Email', 'Comments', 'Agent status', 'Extra'])).toBeUndefined();
  });

  it('detects an inserted column and suggests where each header went', () => {
    const d = check(job(base), ['Company', 'Phone', 'Email', 'Notes', 'Agent status'])!;
    expect(d.entries.map((e) => [e.key, e.kind, e.suggested])).toEqual([
      ['var:email', 'moved', 3],
      ['status', 'moved', 5],
    ]);
    expect(d.suggestionComplete).toBe(true);
    expect(describeDrift(d)).toMatch(/"Email" moved from column 2 to column 3.*Nothing was written/);
  });

  it('detects moved (swapped) columns', () => {
    const d = check(job(base), ['Email', 'Company', 'Notes', 'Agent status'])!;
    expect(d.entries.map((e) => [e.key, e.kind, e.suggested])).toEqual([
      ['var:company', 'moved', 2],
      ['var:email', 'moved', 1],
    ]);
  });

  it('detects renamed and removed columns without guessing a target', () => {
    const renamed = check(job(base), ['Company', 'Mail', 'Notes', 'Agent status'])!;
    expect(renamed.entries).toEqual([expect.objectContaining({ key: 'var:email', kind: 'renamed', found: 'Mail' })]);
    expect(renamed.entries[0]!.suggested).toBeUndefined();
    expect(renamed.suggestionComplete).toBe(false);
    const removed = check(job(base), ['Company', '', 'Notes', 'Agent status'])!;
    expect(removed.entries).toEqual([expect.objectContaining({ key: 'var:email', kind: 'missing' })]);
  });

  it('allows a blank status header only before the job writes it', () => {
    const j = job(base);
    expect(check(j, ['Company', 'Email', 'Notes', ''], true)).toBeUndefined();
    expect(check(j, ['Company', 'Email', 'Notes', ''])?.entries[0]).toMatchObject({ key: 'status', kind: 'missing' });
  });

  it('does not suggest a column when the header is now ambiguous', () => {
    const d = check(job(base), ['Company', 'Phone', 'Email', 'Email', 'Agent status'])!;
    expect(d.entries.find((e) => e.key === 'var:email')).toMatchObject({ kind: 'moved' });
    expect(d.entries.find((e) => e.key === 'var:email')!.suggested).toBeUndefined();
  });

  it('protects blank-header columns by requiring the header prefix to be unchanged', () => {
    const j = job(['Company', '', 'Notes', 'Agent status']);
    expect(check(j, ['Company', '', 'Notes', 'Agent status'])).toBeUndefined();
    // A blank column inserted before the blank output column shifts everything: detected.
    expect(check(j, ['Company', '', '', 'Notes', 'Agent status'])?.entries.map((e) => e.key)).toEqual(expect.arrayContaining(['var:email', 'status']));
  });

  it('covers url and dedupe bindings', () => {
    const j = job([...base, 'Website'], { urlColumn: 5, dedupeColumn: 1 });
    expect(jobBindings(j).map((b) => b.key)).toEqual(['var:company', 'var:email', 'status', 'url', 'dedupe']);
    const d = detectColumnDrift(j.headers, jobBindings(j), ['Company', 'Email', 'Notes', 'Agent status', 'Site'], { lastCol: 5, now: 1 })!;
    expect(d.entries.map((e) => e.key)).toEqual(['url']);
  });

  it('applies a remap to indexes only, taking headers from the current row', () => {
    const next = applyRemap(job(base), { 'var:email': 3, status: 5 }, ['Company', 'Phone', 'E-mail', 'Notes', 'Agent status']);
    expect(next.columns).toEqual([
      { index: 1, header: 'Company', variable: 'company', role: 'input' },
      { index: 3, header: 'E-mail', variable: 'email', role: 'output' },
      { index: 3, header: 'Notes', variable: 'notes', role: 'ignore' },
    ]);
    expect(next.statusColumn).toBe(5);
  });
});
