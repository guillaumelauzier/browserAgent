import { describe, expect, it } from 'vitest';
import {
  charCount,
  checkPartFile,
  DEFAULT_PART_LIMIT,
  fileBudget,
  firstHeading,
  fitsOneFile,
  indexDocument,
  indexFileName,
  MAX_REPORT_PARTS,
  navReserve,
  PART_PROPS,
  partAppProperties,
  partDocument,
  partFileName,
  reconcileParts,
  reservedFileUrl,
  splitReport,
  utf8Bytes,
  type PartLimit,
} from '../../src/research/reportParts';
import type { ArtifactIdentity, ReportPartFile, ReportSplit } from '../../src/research/types';

const LIMIT: PartLimit = { maxBytes: 4000, maxChars: 4000, margin: 0.1 };
const TITLE = 'Synthetic market study';
const ID = 'Synthetic0000FileId0000000000000000';

function parts(md: string, limit = LIMIT, title = TITLE): string[] {
  const r = splitReport(md, title, limit);
  if (!r.ok) throw new Error(r.reason);
  return r.parts;
}
/** Every part, once its navigation is added, is within the limit. */
function expectWithinLimit(ps: readonly string[], limit = LIMIT) {
  const url = reservedFileUrl(ID, 'doc');
  ps.forEach((p, i) => {
    const doc = partDocument(p, { title: TITLE, part: i + 1, of: ps.length, indexUrl: url, prevUrl: url, nextUrl: url });
    expect(utf8Bytes(doc)).toBeLessThanOrEqual(Math.floor(limit.maxBytes * (1 - limit.margin)));
    expect(charCount(doc)).toBeLessThanOrEqual(Math.floor(limit.maxChars * (1 - limit.margin)));
  });
}
const words = (n: number, seed: string) => Array.from({ length: n }, (_, i) => `${seed}${i}`).join(' ');
const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('splitReport', () => {
  it('leaves a report that fits one file whole', () => {
    const md = '# Report\n\n## Summary\n\nShort.\n';
    expect(fitsOneFile(md, DEFAULT_PART_LIMIT)).toBe(true);
    expect(parts(md)).toEqual([md]);
  });

  it('cuts at section boundaries, deterministically, and the parts rebuild the report', () => {
    const md = ['# Report', '', ...Array.from({ length: 8 }, (_, i) => [`## Section ${i + 1}`, '', words(90, `s${i}w`), '', '- item one', '- item two', ''].join('\n'))].join('\n');
    expect(fitsOneFile(md, LIMIT)).toBe(false);
    const ps = parts(md);
    expect(ps.length).toBeGreaterThan(1);
    expect(ps.join('')).toBe(md);
    expectWithinLimit(ps);
    // Each part after the first starts at a heading.
    for (const p of ps.slice(1)) expect(p).toMatch(/^## Section \d+\n/);
    expect(parts(md)).toEqual(ps);
  });

  it('splits an oversize section at block, then line, then word boundaries, never inside a citation', () => {
    const cites = Array.from({ length: 60 }, (_, i) => `claim ${i} [source ${i}](https://example.com/synthetic/${i}?q=a%20b) and <https://example.org/s/${i}> plus https://example.net/p/${i}.`);
    const md = `# Report\n\n## Findings\n\n${cites.join(' ')}\n\n${words(400, 'w')}\n`;
    const ps = parts(md);
    expect(ps.length).toBeGreaterThan(2);
    expect(ps.join('')).toBe(md);
    expectWithinLimit(ps);
    for (const link of md.match(/\[[^\]]*\]\([^)]*\)|<https:[^>]*>|https:\/\/example\.net\/p\/\d+\./g)!) {
      expect(ps.filter((p) => p.includes(link))).toHaveLength(1);
    }
    // Cuts fall after whitespace only.
    for (const p of ps.slice(0, -1)) expect(p).toMatch(/\s$/);
  });

  it('never cuts a table row; a long table continues with its header repeated', () => {
    const rows = Array.from({ length: 120 }, (_, i) => `| row ${i} | value ${i * 7} | note ${i} |`);
    const md = `# Report\n\n## Table\n\n| name | value | note |\n| --- | ---: | :-- |\n${rows.join('\n')}\n\n## After\n\nDone.\n`;
    const ps = parts(md);
    expect(ps.length).toBeGreaterThan(2);
    expectWithinLimit(ps);
    const tableParts = ps.filter((p) => p.includes('| row '));
    expect(tableParts.length).toBeGreaterThan(1);
    for (const p of tableParts) expect(p).toContain('| name | value | note |\n| --- | ---: | :-- |\n');
    // Every row appears exactly once and whole.
    for (const r of rows) expect(ps.flatMap((p) => p.split('\n')).filter((l) => l === r)).toHaveLength(1);
  });

  it('keeps code fences balanced when a code block continues in the next part', () => {
    const code = Array.from({ length: 200 }, (_, i) => `const v${i} = ${i}; // line ${i}`).join('\n');
    const md = `# Report\n\n## Code\n\n\`\`\`ts\n${code}\n\`\`\`\n\nAfter the code.\n`;
    const ps = parts(md);
    expectWithinLimit(ps);
    for (const p of ps) expect((p.match(/^```/gm) ?? []).length % 2).toBe(0);
    for (let i = 0; i < 200; i++) expect(ps.filter((p) => p.includes(`const v${i} = ${i}; // line ${i}\n`))).toHaveLength(1);
  });

  it('handles quoted answers (blockquotes) like the report builder writes them', () => {
    const quoted = Array.from({ length: 150 }, (_, i) => `> Answer line ${i} with [ref ${i}](https://example.com/q/${i}).`).join('\n');
    const md = `# Report\n\n## Research log\n\n#### 1.1 Synthetic session\n\n**Answer**\n\n${quoted}\n`;
    const ps = parts(md);
    expect(ps.join('')).toBe(md);
    expectWithinLimit(ps);
    for (const p of ps) for (const line of p.split('\n').filter(Boolean)) expect(line.startsWith('> ') || !line.includes('Answer line')).toBe(true);
  });

  it('measures UTF-8 bytes and code points and never breaks a character', () => {
    const unicode = 'Énergie solaire 太陽光発電 👩🏽‍🔬 données 🇨🇦 ';
    const md = `# Rapport\n\n## Résumé\n\n${unicode.repeat(200)}\n`;
    expect(charCount('👩🏽‍🔬')).toBe(4);
    expect(utf8Bytes('é')).toBe(2);
    const ps = parts(md);
    expect(ps.length).toBeGreaterThan(1);
    expect(ps.join('')).toBe(md);
    expectWithinLimit(ps);
    for (const p of ps) {
      expect(p).not.toMatch(lone);
      expect(p).not.toContain('\uFFFD');
      expect(new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(p))).toBe(p);
    }
    // Grapheme clusters (emoji with skin tone and joiner, flags) stay whole.
    expect(ps.join('').split('👩🏽‍🔬').length - 1).toBe(200);
    for (const p of ps) expect(p.split('👩🏽‍🔬').length - 1).toBe((p.match(/🔬/gu) ?? []).length);
  });

  it('counts the character limit separately from bytes', () => {
    const md = `# R\n\n${words(800, 'x')}\n`; // ASCII: bytes == chars
    const byChars = parts(md, { maxBytes: 100_000, maxChars: 3000, margin: 0.1 });
    expect(byChars.length).toBeGreaterThan(1);
    for (const p of byChars) expect(charCount(p) + navReserve(TITLE).chars).toBeLessThanOrEqual(2700);
  });

  it('refuses what it cannot cut: one huge word, too many parts, a bad limit', () => {
    expect(splitReport(`# R\n\n${'x'.repeat(5000)}\n`, TITLE, LIMIT)).toEqual({ ok: false, reason: 'a single word or citation is larger than one part' });
    const many = Array.from({ length: 200 }, (_, i) => `## S${i}\n\n${words(100, 'w')}\n`).join('\n');
    const r = splitReport(many, TITLE, LIMIT);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(new RegExp(`at most ${MAX_REPORT_PARTS} are published`));
    expect(splitReport('x', TITLE, { ...LIMIT, margin: 0.9 })).toMatchObject({ ok: false });
    expect(splitReport('x', TITLE, { ...LIMIT, maxBytes: 10 * 1024 * 1024 })).toMatchObject({ ok: false });
    expect(splitReport('', TITLE, LIMIT)).toEqual({ ok: false, reason: 'the report is empty' });
  });

  it('defaults to the Drive upload limit and Google Docs size, with a margin', () => {
    expect(fileBudget(DEFAULT_PART_LIMIT)).toEqual({ bytes: Math.floor(5 * 1024 * 1024 * 0.9), chars: 900_000 });
    expect(fitsOneFile('a'.repeat(900_000), DEFAULT_PART_LIMIT)).toBe(true);
    expect(fitsOneFile('a'.repeat(900_001), DEFAULT_PART_LIMIT)).toBe(false);
  });
});

describe('part documents', () => {
  it('names parts and the index, and links each part to the index, previous and next', () => {
    expect(partFileName('Solar / storage', 2, 3, 'doc')).toBe('Solar storage — Part 2 of 3');
    expect(partFileName('Solar', 1, 3, 'markdown')).toBe('Solar — Part 1 of 3.md');
    expect(indexFileName('Solar', 'doc')).toBe('Solar — Index');
    expect(reservedFileUrl(ID, 'doc')).toBe(`https://docs.google.com/document/d/${ID}/edit`);
    expect(reservedFileUrl(ID, 'markdown')).toBe(`https://drive.google.com/file/d/${ID}/view`);
    const doc = partDocument('## Body\n', { title: 'A [x]', part: 2, of: 3, indexUrl: 'https://drive.google.com/file/d/i/view', prevUrl: 'https://drive.google.com/file/d/p/view', nextUrl: 'https://drive.google.com/file/d/n/view' });
    expect(doc).toContain('_A \\[x\\] — Part 2 of 3._');
    expect(doc.match(/\[Index\]\(https:\/\/drive\.google\.com\/file\/d\/i\/view\)/g)).toHaveLength(2);
    expect(doc).toContain('[← Part 1](https://drive.google.com/file/d/p/view)');
    expect(doc).toContain('[Part 3 →](https://drive.google.com/file/d/n/view)');
    const first = partDocument('x', { title: 'A', part: 1, of: 2, indexUrl: 'u' });
    expect(first).not.toContain('←');
    const index = indexDocument('A', [
      { fileName: 'A — Part 1 of 2', url: 'https://u/1', firstHeading: 'Summary' },
      { fileName: 'A — Part 2 of 2', url: 'https://u/2' },
    ]);
    expect(index).toContain('1. [A — Part 1 of 2](https://u/1) — starts at “Summary”');
    expect(index).toContain('2. [A — Part 2 of 2](https://u/2)\n');
    expect(firstHeading('text\n\n## Sources ##\n')).toBe('Sources');
    expect(firstHeading('> # quoted\n')).toBeUndefined();
  });
});

describe('part gate and reconciliation', () => {
  const identity: ArtifactIdentity = { projectId: 'p1', artifactId: 'a1', runId: 'r1', round: 2, assignmentId: 'as1' };
  const split = { seriesKey: 'series-0000', of: 2 };
  const file = (part: number, state: ReportPartFile['state'] = 'verified'): ReportPartFile => ({ part, key: `k${part}`, fileId: `Synthetic0000Part${part}`, fileName: `n${part}`, url: 'u', bytes: 1, sha256: 's', state });
  const driveFile = (f: ReportPartFile, props = partAppProperties(f, split, identity)) => ({ id: f.fileId, name: f.fileName, appProperties: props });

  it('accepts only the reserved file with this part, series, count and report identity', () => {
    const f = file(1);
    expect(checkPartFile(f, split, identity, driveFile(f), 5)).toMatchObject({ status: 'verified', fileIds: [f.fileId] });
    expect(checkPartFile(f, split, identity, { ...driveFile(f), id: 'Synthetic0000Other' }, 5).status).toBe('missing');
    expect(checkPartFile(f, split, identity, { id: f.fileId, name: 'n' }, 5).status).toBe('unlabelled');
    expect(checkPartFile(f, split, identity, driveFile(f, { ...partAppProperties(f, split, identity), [PART_PROPS.part]: '2' }), 5).status).toBe('wrong_artifact');
    expect(checkPartFile(f, split, identity, driveFile(f, { ...partAppProperties(f, split, identity), [PART_PROPS.of]: '3' }), 5).status).toBe('wrong_artifact');
    expect(checkPartFile(f, split, identity, driveFile(f, partAppProperties(f, { ...split, seriesKey: 'other' }, identity)), 5).status).toBe('wrong_artifact');
    expect(checkPartFile(f, split, identity, driveFile(f, partAppProperties(f, split, { ...identity, round: 1 })), 5).status).toBe('stale_round');
    expect(checkPartFile(f, split, identity, driveFile(f, partAppProperties(f, split, { ...identity, projectId: 'p2' })), 5).status).toBe('wrong_project');
  });

  it('reconciles the ledger against Drive: missing, duplicate, conflicting, unverified and bad ledgers block', () => {
    const ledger = (over: Partial<ReportSplit> = {}): ReportSplit => ({ seriesKey: 's', of: 2, limit: LIMIT, reportSha256: 'h', parts: [file(1), file(2)], index: file(0), attempts: 1, ...over });
    const found = (l: ReportSplit) => new Map([...l.parts, l.index].map((p) => [p.key, [{ id: p.fileId, name: p.fileName }]]));
    const ok = ledger();
    expect(reconcileParts(ok, found(ok))).toEqual({ ok: true, problems: [] });

    const m = found(ok);
    m.set('k1', []);
    m.set('k2', [{ id: 'Synthetic0000Part2', name: 'a' }, { id: 'Synthetic0000Copy', name: 'b' }]);
    m.set('k0', [{ id: 'Synthetic0000Else', name: 'c' }]);
    expect(reconcileParts(ok, m).problems.map((p) => [p.reason, p.part])).toEqual([
      ['missing', 1],
      ['duplicate', 2],
      ['conflicting', 0],
    ]);
    const unverified = ledger({ parts: [file(1), file(2, 'created')] });
    expect(reconcileParts(unverified, found(unverified)).problems).toEqual([{ reason: 'unverified', part: 2, detail: 'Part 2 of 2 is not verified.' }]);
    const gap = ledger({ parts: [file(1), file(3)] });
    expect(reconcileParts(gap, found(gap)).problems[0]!.reason).toBe('ledger_invalid');
    const shared = ledger({ parts: [file(1), { ...file(2), fileId: 'Synthetic0000Part1' }] });
    expect(reconcileParts(shared, found(shared)).problems.map((p) => p.reason)).toContain('ledger_invalid');
  });
});
