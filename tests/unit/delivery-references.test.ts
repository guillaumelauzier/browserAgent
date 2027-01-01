/** M03: free-text Drive references are strict, bounded pointers. Synthetic IDs only. */
import { describe, expect, it } from 'vitest';
import { describeReferences, extractDeliveryReferences, parseDeliveryUrl, pointerReport, REFERENCE_LIMITS } from '../../src/research/orchestration/deliveryReferences';
import { readDeliveryPointer, replyDriveLinks } from '../../src/research/loop/deliveryFlow';

const ID = 'fixtureDoc0000001AbCd';
const ID2 = 'fixtureSheet00002AbCd';

describe('parseDeliveryUrl', () => {
  it.each([
    [`https://docs.google.com/document/d/${ID}/edit`, 'doc'],
    [`https://docs.google.com/document/u/1/d/${ID}/edit?usp=sharing`, 'doc'],
    [`https://docs.google.com/spreadsheets/d/${ID}/edit#gid=0`, 'sheet'],
    [`https://docs.google.com/presentation/d/${ID}/edit`, 'file'],
    [`https://drive.google.com/file/d/${ID}/view`, 'file'],
    [`https://drive.google.com/open?id=${ID}`, 'file'],
    [`https://drive.google.com/drive/folders/${ID}`, 'folder'],
    [`https://drive.google.com/drive/u/0/folders/${ID}?usp=drive_link`, 'folder'],
  ])('classifies %s as %s', (url, kind) => {
    expect(parseDeliveryUrl(url)).toEqual({ kind, id: ID });
  });

  it.each([
    `http://docs.google.com/document/d/${ID}/edit`,
    `https://docs.google.com.evil.example/document/d/${ID}/edit`,
    `https://evil.example/docs.google.com/document/d/${ID}`,
    `https://user:pw@docs.google.com/document/d/${ID}/edit`,
    `https://docs.google.com:8443/document/d/${ID}/edit`,
    `https://drive.google.com/document/d/${ID}/edit`,
    `https://docs.google.com/file/d/${ID}/view`,
    `https://drive.google.com/open?id=${ID}&id=${ID2}`,
    'https://docs.google.com/document/d/short/edit',
    'https://docs.google.com/document/create',
    `javascript:alert('${ID}')`,
    'not a url',
  ])('rejects %s', (url) => {
    expect(parseDeliveryUrl(url)).toBeUndefined();
  });
});

describe('extractDeliveryReferences', () => {
  it('finds URLs in prose, trims punctuation, dedupes and keeps order', () => {
    const text = `Report: https://docs.google.com/document/d/${ID}/edit. Log (https://docs.google.com/spreadsheets/d/${ID2}/edit), again https://docs.google.com/document/d/${ID}/view; folder https://drive.google.com/drive/folders/fixtureFolder0001AbCd`;
    expect(extractDeliveryReferences(text)).toEqual([
      { kind: 'doc', id: ID, via: 'text_url' },
      { kind: 'sheet', id: ID2, via: 'text_url' },
      { kind: 'folder', id: 'fixtureFolder0001AbCd', via: 'text_url' },
    ]);
  });

  it('reads anchors of the latest response first and ignores other hosts', () => {
    const refs = extractDeliveryReferences('See the link.', [
      { href: 'https://example.com/x', text: 'x' },
      { href: `https://docs.google.com/document/d/${ID}/edit`, text: 'Report' },
    ]);
    expect(refs).toEqual([{ kind: 'doc', id: ID, via: 'link' }]);
  });

  it('accepts bare IDs only when labelled, and only long ones with a digit', () => {
    expect(extractDeliveryReferences(`File ID: ${ID}`)).toEqual([{ kind: 'file', id: ID, via: 'labelled_id' }]);
    expect(extractDeliveryReferences(`Spreadsheet ID = "${ID2}"`)).toEqual([{ kind: 'sheet', id: ID2, via: 'labelled_id' }]);
    expect(extractDeliveryReferences(`folder_id: ${ID}`)).toEqual([{ kind: 'folder', id: ID, via: 'labelled_id' }]);
    expect(extractDeliveryReferences(`The document ${ID} is ready.`)).toEqual([]);
    expect(extractDeliveryReferences('Document ID: somewordsonlyhere')).toEqual([]);
  });

  it('a success claim without a link is no reference', () => {
    expect(extractDeliveryReferences('I created the Google Doc in your folder. Done!')).toEqual([]);
  });

  it('is bounded', () => {
    const many = Array.from({ length: 50 }, (_, i) => `https://docs.google.com/document/d/fixtureDoc${String(i).padStart(8, '0')}/edit`).join(' ');
    expect(extractDeliveryReferences(many)).toHaveLength(REFERENCE_LIMITS.maxReferences);
    const late = ' '.repeat(REFERENCE_LIMITS.maxTextChars) + `https://docs.google.com/document/d/${ID}/edit`;
    expect(extractDeliveryReferences(late)).toEqual([]);
  });
});

describe('pointerReport', () => {
  it('prefers a unique Doc, never a folder, and marks the pointer as free text', () => {
    const refs = extractDeliveryReferences(`Folder https://drive.google.com/drive/folders/${ID2} sheet https://docs.google.com/spreadsheets/d/fixtureSheet0003AbCd/edit doc https://docs.google.com/document/d/${ID}/edit`);
    expect(pointerReport('W-001-A1', refs)).toEqual({ assignmentId: 'W-001-A1', status: 'other', evidenceIds: [], fileId: ID, source: 'free_text' });
    expect(pointerReport('W-001-A1', extractDeliveryReferences(`https://drive.google.com/drive/folders/${ID2}`))).toBeUndefined();
    expect(describeReferences(refs)).toBe('1 Google Doc link(s), 1 Google Sheet link(s)');
    expect(describeReferences(refs)).not.toContain(ID);
  });

  it('leaves competing document links for independent discovery', () => {
    const reply = [ID, ID2].map((id) => `https://docs.google.com/document/d/${id}/edit`).join('\n');
    expect(readDeliveryPointer({ reply }, 'W-001-A1', { v2: true })).toMatchObject({
      problem: expect.stringContaining('PROVIDER_RECEIPT_UNVERIFIED'), freeText: false, references: [],
    });
  });
});

describe('browser delivery receipt binding', () => {
  const task = { type: 'delivery_receipt', assignment_id: 'W-001-A1', agent_id: 'px-fixture01', wave_id: 'W-001', status: 'published', file_id: ID };
  const binding = { agentId: task.agent_id, waveId: task.wave_id };
  const url = `https://docs.google.com/document/d/${ID}/edit`;
  const read = (reply: string) => readDeliveryPointer({ reply, replyLinks: [{ href: url, text: 'Document' }] }, task.assignment_id, { v2: true, binding });

  it('accepts equivalent structured evidence and sends only a pointer to the Drive gate', () => {
    const raw = JSON.stringify({ ...task, drive_url: url });
    const result = read(`Copied report:\n\`\`\`json\n${raw}\n\`\`\`\n${raw}`);
    expect(result.report).toMatchObject({ fileId: ID, status: 'published', source: 'json' });
    expect(result.report).not.toHaveProperty('verified');
  });

  it.each([
    { assignment_id: 'W-001-A2' },
    { agent_id: 'gem-fixture02' },
    { wave_id: 'W-002' },
    { wave_id: 1 },
    { drive_url: `https://docs.google.com/document/d/${ID2}/edit` },
    { drive_url: `https://drive.google.com/drive/folders/${ID}` },
    { drive_url: `https://drive.google.com/open?id=${ID}&id=${ID2}` },
    { drive_url: `https://docs.google.com.example.test/document/d/${ID}/edit` },
  ])('does not repurpose the visible link when the receipt is scoped or shaped incorrectly (%j)', (change) => {
    const result = read(JSON.stringify({ ...task, ...change }));
    expect(result.problem).toMatch(/^\[PROVIDER_RECEIPT_UNVERIFIED\]/);
    expect(result.references).toEqual([]);
    expect(result.report).toBeUndefined();
    expect(result.problem).not.toContain(ID);
  });

  it('rejects conflicting bare and fenced receipts and refuses a broken structured receipt', () => {
    const good = JSON.stringify(task);
    const other = JSON.stringify({ ...task, file_id: ID2 });
    expect(read(`\`\`\`json\n${good}\n\`\`\`\n${other}`).problem).toContain('competing delivery receipts');
    expect(read(`{"type":"delivery_receipt","file_id":"${ID}"`).problem).toContain('could not be read');
  });
});

describe('replyDriveLinks', () => {
  it('keeps only Drive anchors of ChatInspection.links, bounded', () => {
    expect(replyDriveLinks({})).toEqual([]);
    const links = [
      { href: 'https://example.com/report', text: 'x' },
      { href: `https://docs.google.com/document/d/${ID}/edit`, text: 'Report' },
      { href: `https://docs.google.com.evil.example/document/d/${ID}/edit`, text: 'lookalike' },
      { href: `https://docs.google.com/spreadsheets/d/${ID2}/edit`, text: 'L'.repeat(500) },
    ];
    expect(replyDriveLinks({ links })).toEqual([
      { href: `https://docs.google.com/document/d/${ID}/edit`, text: 'Report' },
      { href: `https://docs.google.com/spreadsheets/d/${ID2}/edit`, text: 'L'.repeat(200) },
    ]);
    const lots = Array.from({ length: 80 }, () => ({ href: `https://docs.google.com/document/d/${ID}/edit`, text: '' }));
    expect(replyDriveLinks({ links: lots })).toHaveLength(20);
  });
});
