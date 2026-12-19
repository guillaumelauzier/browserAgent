/**
 * Multi-link cells (#76): Google leaves `hyperlink` empty when a cell holds
 * several links, so the profile link is picked among every link candidate.
 * Synthetic profiles and a fake fetch only; nothing is opened or navigated.
 */
import { describe, expect, it } from 'vitest';
import { SheetsClient, type FetchFn } from '../../src/integrations/google-sheets/SheetsClient';
import { sheetsClientTransport } from '../../src/crm/transport';
import { pickProfileLink, profileUrlFromCell } from '../../src/crm/profileUrl';

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
const tokens = { getToken: async () => 'tok', invalidate: async () => undefined };

function transport(values: unknown[]) {
  const responses = [
    json({ spreadsheetId: 'sid', sheets: [{ properties: { sheetId: 3, title: 'Contacts', index: 0, gridProperties: { rowCount: 100, columnCount: 5 } } }] }),
    json({ sheets: [{ data: [{ rowData: [{ values }] }] }] }),
  ];
  const fetchFn: FetchFn = async () => responses.shift() ?? Promise.reject(new Error('unexpected request'));
  const client = new SheetsClient(tokens, fetchFn, { sheets: 'https://sheets.test/v4', drive: 'https://drive.test' }, { retries: 0, sleep: async () => undefined });
  return sheetsClientTransport(client, { spreadsheetId: 'sid', sheetId: 3, sheetTitle: 'Contacts' });
}

describe('pickProfileLink', () => {
  it('takes the first valid LinkedIn profile link, else the first candidate', () => {
    expect(pickProfileLink(['https://example.com/synthetic', 'https://www.linkedin.com/company/example', 'https://linkedin.com/in/synthetic-ada'])).toBe('https://linkedin.com/in/synthetic-ada');
    expect(pickProfileLink(['https://example.com/a', 'https://example.com/b'])).toBe('https://example.com/a');
    expect(pickProfileLink([])).toBeUndefined();
    expect(pickProfileLink(undefined)).toBeUndefined();
  });
});

describe('CRM transport: multi-link cells pick the LinkedIn profile link', () => {
  it('rich-text runs: a company website before the profile', async () => {
    const t = transport([
      {
        formattedValue: 'Ada Synthetic (website, profile)',
        textFormatRuns: [{ format: {} }, { startIndex: 15, format: { link: { uri: 'https://example.com/synthetic' } } }, { startIndex: 23, format: { link: { uri: 'https://www.linkedin.com/in/synthetic-ada/' } } }],
      },
    ]);
    const [cell] = (await t.readRows(2, 2, 1))[0]!;
    expect(cell).toEqual({ value: 'Ada Synthetic (website, profile)', link: 'https://www.linkedin.com/in/synthetic-ada/' });
    expect(profileUrlFromCell(cell)).toMatchObject({ ok: true, url: 'https://www.linkedin.com/in/synthetic-ada' });
  });

  it('a LinkedIn company link is not taken as the profile when a profile link follows', async () => {
    const t = transport([{ formattedValue: 'Example Co / Bo', textFormatRuns: [{ format: { link: { uri: 'https://www.linkedin.com/company/example-0000' } } }, { startIndex: 13, format: { link: { uri: 'https://linkedin.com/in/synthetic-bo' } } }] }]);
    const [cell] = (await t.readRows(2, 2, 1))[0]!;
    expect(profileUrlFromCell(cell)).toMatchObject({ ok: true, slug: 'synthetic-bo' });
  });

  it('smart chips and a cell-wide text-format link are candidates too', async () => {
    const t = transport([
      { formattedValue: 'chip', chipRuns: [{ chip: { richLinkProperties: { uri: 'https://www.linkedin.com/in/synthetic-chip' } } }] },
      { formattedValue: 'formatted', userEnteredFormat: { textFormat: { link: { uri: 'https://www.linkedin.com/in/synthetic-format' } } } },
    ]);
    const [a, b] = (await t.readRows(2, 2, 2))[0]!;
    expect(profileUrlFromCell(a)).toMatchObject({ ok: true, slug: 'synthetic-chip' });
    expect(profileUrlFromCell(b)).toMatchObject({ ok: true, slug: 'synthetic-format' });
  });

  it('a single cell hyperlink still wins; a cell without links falls back to its text', async () => {
    const t = transport([{ formattedValue: 'Ada', hyperlink: 'https://www.linkedin.com/in/synthetic-ada' }, { formattedValue: 'linkedin.com/in/synthetic-text' }]);
    const [a, b] = (await t.readRows(2, 2, 2))[0]!;
    expect(a).toEqual({ value: 'Ada', link: 'https://www.linkedin.com/in/synthetic-ada' });
    expect(b).toEqual({ value: 'linkedin.com/in/synthetic-text' });
    expect(profileUrlFromCell(b)).toMatchObject({ ok: true, slug: 'synthetic-text' });
  });
});

describe('CRM transport: =HYPERLINK formula cells (#76)', () => {
  it('a =HYPERLINK cell with its hyperlink set: the link is the identity, the label is the value, and a second read gives the same cell', async () => {
    const raw = { formattedValue: 'Ada Synthetic', hyperlink: 'https://www.linkedin.com/in/synthetic-ada', userEnteredValue: { formulaValue: '=HYPERLINK("https://www.linkedin.com/in/synthetic-ada","Ada Synthetic")' } };
    const [a] = (await transport([raw]).readRows(2, 2, 1))[0]!;
    const [b] = (await transport([raw]).readRows(2, 2, 1))[0]!;
    expect(a).toEqual({ value: 'Ada Synthetic', link: 'https://www.linkedin.com/in/synthetic-ada', formula: true });
    expect(b).toEqual(a);
    expect(profileUrlFromCell(a)).toMatchObject({ ok: true, slug: 'synthetic-ada' });
  });

  it('falls back to the literal URL of the formula when the API leaves hyperlink empty', async () => {
    const t = transport([
      { formattedValue: 'Ada Synthetic', userEnteredValue: { formulaValue: '=HYPERLINK("https://www.linkedin.com/in/synthetic-ada/","Ada Synthetic")' } },
      { formattedValue: 'Bo', userEnteredValue: { formulaValue: '=hyperlink( "https://linkedin.com/in/synthetic-bo" ; "Bo" )' } },
    ]);
    const [a, b] = (await t.readRows(2, 2, 2))[0]!;
    expect(a).toEqual({ value: 'Ada Synthetic', link: 'https://www.linkedin.com/in/synthetic-ada/', formula: true });
    expect(profileUrlFromCell(a)).toMatchObject({ ok: true, url: 'https://www.linkedin.com/in/synthetic-ada' });
    expect(profileUrlFromCell(b)).toMatchObject({ ok: true, slug: 'synthetic-bo' });
  });

  it('a computed first argument is never guessed: the cell falls back to its text', async () => {
    const t = transport([{ formattedValue: 'Ada Synthetic', userEnteredValue: { formulaValue: '=HYPERLINK("https://www.linkedin.com/in/"&B2,"Ada Synthetic")' } }]);
    const [a] = (await t.readRows(2, 2, 1))[0]!;
    expect(a).toEqual({ value: 'Ada Synthetic', formula: true });
    expect(profileUrlFromCell(a)).toMatchObject({ ok: false });
  });
});
