import { describe, expect, it } from 'vitest';
import { cellText, dedupeKey, fillTemplate, isLinkedInUrl, isProcessedStatus, planOutputs, rowStatusText, selectRows, templateVariables } from '../../src/jobs/rows';
import type { JobColumn } from '../../src/jobs/types';

const columns: JobColumn[] = [
  { index: 1, header: 'Company', variable: 'company', role: 'input' },
  { index: 2, header: 'Website', variable: 'website', role: 'input' },
  { index: 3, header: 'Email', variable: 'email', role: 'output' },
];
const rows = [
  ['Company', 'Website', 'Email', 'Agent status'],
  ['Acme', 'https://www.acme.com/', '', ''],
  ['', '', '', ''],
  ['Beta', 'beta.io', '', 'done'],
  ['Acme again', 'http://acme.com', '', ''],
  ['Gamma', '', '', 'error: timeout'],
  ['Delta', '', '', ''],
];
const base = { headerRow: 1, columns, reprocess: false };

describe('selectRows', () => {
  it('skips empty, handled and duplicate rows; errors are retried', () => {
    const s = selectRows(rows, { ...base, dedupeColumn: 2 }, 4);
    expect(s.queue).toEqual([2, 6, 7]);
    expect(s.empty).toEqual([3]);
    expect(s.processedBefore).toEqual([4]);
    expect(s.duplicates).toEqual([{ row: 5, of: 2 }]);
    expect(s.total).toBe(5);
  });
  it('honours reprocess, startRow and maxRows; duplicates consider rows before startRow', () => {
    expect(selectRows(rows, { ...base, reprocess: true }, 4).queue).toEqual([2, 4, 5, 6, 7]);
    const s = selectRows(rows, { ...base, dedupeColumn: 2, startRow: 4, maxRows: 1 }, 4);
    expect(s.duplicates).toEqual([{ row: 5, of: 2 }]);
    expect(s.queue).toEqual([6]);
  });
});

describe('outputs', () => {
  it('never replaces a different existing value unless overwrite', () => {
    const p = planOutputs(columns, { email: 'a@acme.example' }, ['Acme', '', 'old@acme.example'], false);
    expect(p).toMatchObject({ writes: [], kept: ['Email'] });
    expect(planOutputs(columns, { email: 'a@acme.example' }, ['Acme', '', 'old@acme.example'], true).writes).toEqual([{ col: 3, value: 'a@acme.example', header: 'Email' }]);
    expect(planOutputs(columns, { email: 'a@acme.example' }, ['Acme', '', 'a@acme.example'], false).unchanged).toEqual(['Email']);
    expect(planOutputs(columns, {}, ['Acme', '', ''], false).missing).toEqual(['Email']);
  });
  it('status text', () => {
    expect(rowStatusText({ writes: [], missing: ['Email'], kept: [], unchanged: [] }, false)).toEqual({ text: 'needs review: no value for Email', outcome: 'review' });
    expect(rowStatusText({ writes: [], missing: [], kept: ['Email'], unchanged: [] }, true).text).toBe('done (manual); kept existing Email');
    expect(isProcessedStatus('done (manual)')).toBe(true);
    expect(isProcessedStatus('Needs review: x')).toBe(true);
    expect(isProcessedStatus('error: x')).toBe(false);
    expect(isProcessedStatus('processing')).toBe(false);
  });
  it('cellText', () => {
    expect(cellText('  x ')).toBe('x');
    expect(cellText(['a', 'b'])).toBe('a; b');
    expect(cellText({ a: 1 })).toBe('{"a":1}');
    expect(cellText('')).toBeUndefined();
    expect(cellText('x'.repeat(60_000))!.length).toBe(50_000);
  });
});

describe('helpers', () => {
  it('detects LinkedIn URLs by hostname only', () => {
    expect(isLinkedInUrl('https://www.linkedin.com/in/someone')).toBe(true);
    expect(isLinkedInUrl('https://linkedin.com.evil.test/in/x')).toBe(false);
    expect(isLinkedInUrl('linkedin.com/in/x')).toBe(false);
  });
  it('dedupe keys ignore URL noise and case', () => {
    expect(dedupeKey('https://www.Acme.com/')).toBe(dedupeKey('http://acme.com'));
    expect(dedupeKey(' Foo  Bar ')).toBe('foo bar');
  });
  it('templates', () => {
    expect(templateVariables('Find {{company}} on {{ website }} for {{company}}')).toEqual(['company', 'website']);
    expect(fillTemplate('Find {{company}} {{missing}}', { company: 'Acme' })).toBe('Find Acme {{missing}}');
  });
});
