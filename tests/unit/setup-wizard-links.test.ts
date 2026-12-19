/** Project setup wizard helpers (#29, #66): link classification, paste-many splitting, inline problems. Synthetic links only. */
import { describe, expect, it } from 'vitest';
import { newProjectDraft, type ProjectDraft } from '../../src/research/orchestration/configDraft';
import {
  MAX_PASTE_LINKS,
  applyPasteMany,
  classifyLink,
  hasLinkProblems,
  linkProblems,
  mappingProblems,
  registerRangeOf,
  rosterCounts,
  splitPasteMany,
  splitRegisterRange,
  spreadsheetIdFrom,
} from '../../src/research/orchestration/setupWizard';
import { FOLDER_ID, SHEET_ID, chatgptUrl, fixtureProject, geminiUrl, perplexityUrl } from '../orchestrationFixtures';

const ctx = { projects: [], loops: [] };

function filled(): ProjectDraft {
  const d = { ...newProjectDraft(), name: 'Wizard draft', coordinatorUrl: chatgptUrl('wz-coord') };
  d.rows = d.rows.map((r, i) => ({ ...r, conversationUrl: r.provider === 'perplexity' ? perplexityUrl(`wz-px-${i}`) : geminiUrl(`wz-gm-${i}`) }));
  return d;
}

describe('classifyLink', () => {
  it('assigns each existing conversation to its provider', () => {
    expect(classifyLink(chatgptUrl('a1'))).toMatchObject({ ok: true, provider: 'chatgpt' });
    expect(classifyLink(`  ${perplexityUrl('a2')}  `)).toMatchObject({ ok: true, provider: 'perplexity' });
    expect(classifyLink(geminiUrl('a3', 1))).toMatchObject({ ok: true, provider: 'gemini', key: 'gemini:u1:app:fixture-a3' });
    expect(classifyLink('https://chatgpt.com/g/g-p-fixtureproj/c/fixture-a4')).toMatchObject({ ok: true, provider: 'chatgpt' });
  });

  it('refuses new-chat pages, other hosts, http and non-links, naming the provider but never echoing the link', () => {
    const cases: [string, RegExp][] = [
      ['', /Paste a conversation link/],
      ['words only', /not a link/],
      ['https://chatgpt.com/', /Not an existing ChatGPT conversation/],
      ['https://www.perplexity.ai/', /Not an existing Perplexity conversation/],
      ['https://gemini.google.com/app', /Not an existing Gemini conversation/],
      ['http://chatgpt.com/c/fixture-http01', /must use https/],
      ['https://example.com/c/fixture-other1', /Not a ChatGPT, Perplexity or Gemini link/],
      ['https://user:pw@chatgpt.com/c/fixture-cred01', /Not an existing ChatGPT conversation/],
    ];
    for (const [raw, re] of cases) {
      const c = classifyLink(raw);
      expect(c.ok, raw).toBe(false);
      if (!c.ok) {
        expect(c.error).toMatch(re);
        if (raw) expect(c.error).not.toContain(raw);
      }
    }
  });
});

describe('splitPasteMany', () => {
  it('splits lines, bullets, commas and several links per line, and assigns by host', () => {
    const text = [
      `- ${chatgptUrl('pm-coord')}`,
      `1. ${perplexityUrl('pm-px-1')}, ${perplexityUrl('pm-px-2')}`,
      `${geminiUrl('pm-gm-1')} ${geminiUrl('pm-gm-2', 2)}`,
      '',
      '# a comment line',
      `<${perplexityUrl('pm-px-3')}>`,
    ].join('\n');
    const s = splitPasteMany(text);
    expect(s.coordinator?.url).toBe(chatgptUrl('pm-coord'));
    expect(s.researchers.map((r) => [r.provider, r.line])).toEqual([
      ['perplexity', 2],
      ['perplexity', 2],
      ['gemini', 3],
      ['gemini', 3],
      ['perplexity', 6],
    ]);
    expect(s.rejected).toEqual([]);
  });

  it('reports lines without links, invalid links, repeats and several coordinators, without the links', () => {
    const text = ['just words', 'https://example.com/c/fixture-other', perplexityUrl('dup-1'), `${perplexityUrl('dup-1')}/`, chatgptUrl('two-1'), chatgptUrl('two-2')].join('\n');
    const s = splitPasteMany(text);
    expect(s.coordinator).toBeUndefined();
    expect(s.researchers).toHaveLength(1);
    expect(s.rejected.map((r) => r.line)).toEqual([1, 2, 4, 5, 6]);
    expect(s.rejected[2]!.reason).toMatch(/pasted twice/);
    expect(s.rejected[3]!.reason).toMatch(/one coordinator/);
    expect(JSON.stringify(s.rejected)).not.toMatch(/https?:/);
  });

  it('is bounded', () => {
    const many = Array.from({ length: MAX_PASTE_LINKS + 5 }, (_, i) => perplexityUrl(`bound-${i}`)).join('\n');
    const s = splitPasteMany(many);
    expect(s.researchers).toHaveLength(MAX_PASTE_LINKS);
    expect(s.rejected.at(-1)!.reason).toMatch(/the rest were ignored/);
    expect(splitPasteMany('x'.repeat(300_000)).rejected[0]!.reason).toMatch(/too long/);
  });
});

describe('applyPasteMany', () => {
  it('fills the default 4 + 4 rows in order, then adds rows; sets an empty coordinator', () => {
    const base = { ...newProjectDraft(), name: 'Paste' };
    const text = [chatgptUrl('ap-coord'), ...[1, 2, 3, 4, 5, 6].map((i) => perplexityUrl(`ap-px-${i}`)), ...[1, 2, 3].map((i) => geminiUrl(`ap-gm-${i}`))].join('\n');
    const r = applyPasteMany(base, splitPasteMany(text));
    expect(r.coordinatorSet).toBe(true);
    expect(r.draft.coordinatorUrl).toBe(chatgptUrl('ap-coord'));
    expect(r.filled).toBe(7);
    expect(r.added).toBe(2);
    expect(r.draft.rows.map((x) => [x.provider, x.label, !!x.conversationUrl])).toEqual([
      ['perplexity', 'Perplexity 1', true],
      ['perplexity', 'Perplexity 2', true],
      ['perplexity', 'Perplexity 3', true],
      ['perplexity', 'Perplexity 4', true],
      ['gemini', 'Gemini 1', true],
      ['gemini', 'Gemini 2', true],
      ['gemini', 'Gemini 3', true],
      ['gemini', 'Gemini 4', false],
      ['perplexity', 'Perplexity 5', true],
      ['perplexity', 'Perplexity 6', true],
    ]);
    // The input draft is untouched.
    expect(base.rows.every((x) => !x.conversationUrl)).toBe(true);
  });

  it('never overwrites a coordinator or a saved project coordinator, skips links already in the draft, skips disabled rows', () => {
    const d = filled();
    d.rows[0] = { ...d.rows[0]!, conversationUrl: '', enabled: false, required: false };
    const text = [chatgptUrl('other-coord'), perplexityUrl('wz-px-1'), perplexityUrl('new-px')].join('\n');
    const r = applyPasteMany(d, splitPasteMany(text));
    expect(r.draft.coordinatorUrl).toBe(chatgptUrl('wz-coord'));
    expect(r.coordinatorSet).toBe(false);
    expect(r.notes.join(' ')).toMatch(/already filled/);
    expect(r.notes.join(' ')).toMatch(/1 link\(s\) already in this project were skipped/);
    expect(r.draft.rows[0]!.conversationUrl).toBe('');
    expect(r.added).toBe(1);
    const saved = applyPasteMany({ ...d, projectId: 'prj-saved', coordinatorUrl: '' }, splitPasteMany(chatgptUrl('x-coord')));
    expect(saved.draft.coordinatorUrl).toBe('');
    expect(saved.notes.join(' ')).toMatch(/Replace coordinator/);
  });
});

describe('linkProblems', () => {
  it('a filled 1 + 4 + 4 draft has none; empty fields are reported only after the owner tried to continue', () => {
    expect(hasLinkProblems(linkProblems(filled(), ctx))).toBe(false);
    const blank = newProjectDraft();
    expect(hasLinkProblems(linkProblems(blank, ctx))).toBe(false);
    const shown = linkProblems(blank, { ...ctx, showEmpty: true });
    expect(shown.coordinator).toMatch(/Paste the ChatGPT coordinator/);
    expect(Object.keys(shown.rows)).toHaveLength(8);
    // A disabled empty row is fine.
    blank.rows[0] = { ...blank.rows[0]!, enabled: false, required: false };
    expect(linkProblems(blank, { ...ctx, showEmpty: true }).rows[0]).toBeUndefined();
  });

  it('flags the wrong provider, an invalid path, a duplicate in the draft and the coordinator reused as a researcher', () => {
    const d = filled();
    d.rows[0] = { ...d.rows[0]!, conversationUrl: geminiUrl('wrong-prov') };
    d.rows[1] = { ...d.rows[1]!, conversationUrl: 'https://www.perplexity.ai/' };
    d.rows[2] = { ...d.rows[2]!, conversationUrl: d.rows[3]!.conversationUrl };
    d.rows[5] = { ...d.rows[5]!, conversationUrl: geminiUrl('wz-gm-4') };
    d.rows[6] = { ...d.rows[6]!, provider: 'perplexity', conversationUrl: d.coordinatorUrl };
    const p = linkProblems(d, ctx);
    expect(p.rows[0]).toMatch(/This is a Gemini link; this row is Perplexity/);
    expect(p.rows[1]).toMatch(/Not an existing Perplexity conversation/);
    expect(p.rows[3]).toMatch(/The same conversation as "Perplexity 3"/);
    expect(p.rows[5]).toMatch(/The same conversation as "Gemini 1"/);
    expect(p.rows[6]).toMatch(/This is a ChatGPT link/);
    expect(JSON.stringify(p)).not.toMatch(/https?:/);
  });

  it('flags a link already used by another project or an unlinked research loop, but not by the loop being linked', () => {
    const other = fixtureProject({ tag: 'other' });
    const d = filled();
    d.rows[0] = { ...d.rows[0]!, conversationUrl: other.researchers[0]!.conversationUrl! };
    const loop = { id: 'loop-a', name: 'Loop A', urls: [d.coordinatorUrl, perplexityUrl('loop-px')] };
    d.rows[1] = { ...d.rows[1]!, conversationUrl: perplexityUrl('loop-px') };
    const p = linkProblems(d, { projects: [other], loops: [loop] });
    expect(p.rows[0]).toMatch(/Already used by project "Fixture project other"/);
    expect(p.rows[1]).toMatch(/Already used by research loop "Loop A"/);
    expect(p.coordinator).toMatch(/research loop "Loop A"/);
    const linking = linkProblems(d, { projects: [other], loops: [loop], linkLoopId: 'loop-a' });
    expect(linking.coordinator).toBeUndefined();
    expect(linking.rows[1]).toBeUndefined();
    // Editing a project: its own stored links are not a conflict.
    expect(linkProblems({ ...fixtureProjectDraft(other) }, { projects: [other], loops: [] }).rows).toEqual({});
    // An archived project releases its conversations.
    expect(linkProblems(d, { projects: [{ ...other, archived: true }], loops: [] }).rows[0]).toBeUndefined();
  });
});

function fixtureProjectDraft(p: ReturnType<typeof fixtureProject>): ProjectDraft {
  return { ...newProjectDraft(), projectId: p.id, baseRevision: p.revision, name: p.name, coordinatorUrl: p.coordinator.active.conversationUrl, rows: p.researchers.map((r) => ({ id: r.id, provider: r.provider, label: r.label, conversationUrl: r.conversationUrl ?? '', role: r.role, priority: r.priority, enabled: r.enabled, required: r.required })) };
}

describe('Drive and register mapping', () => {
  it('accepts links or IDs and composes the register range', () => {
    expect(spreadsheetIdFrom(SHEET_ID)).toBe(SHEET_ID);
    expect(spreadsheetIdFrom(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=0`)).toBe(SHEET_ID);
    expect(spreadsheetIdFrom(`https://docs.google.com/document/d/${SHEET_ID}/edit`)).toBeUndefined();
    expect(spreadsheetIdFrom('https://example.com/x')).toBeUndefined();
    expect(registerRangeOf('Register', 'a1:h')).toBe('Register!A1:H');
    expect(registerRangeOf('Master register', 'A:H')).toBe("'Master register'!A:H");
    expect(registerRangeOf("Bob's", 'A1')).toBe("'Bob''s'!A1");
    for (const r of ['Register!A1:H', "'Master register'!A:H", "'Bob''s'!A1", 'A1:H']) {
      const { sheet, cells } = splitRegisterRange(r);
      expect(registerRangeOf(sheet, cells)).toBe(r);
    }
  });

  it('validates the format locally; everything is required only to link a loop', () => {
    const ok = { driveFolder: `https://drive.google.com/drive/folders/${FOLDER_ID}`, registerSpreadsheet: SHEET_ID, registerSheet: 'Register', registerCells: 'A1:H' };
    expect(mappingProblems(ok, true)).toEqual({});
    const empty = { driveFolder: '', registerSpreadsheet: '', registerSheet: '', registerCells: '' };
    expect(mappingProblems(empty, false)).toEqual({});
    expect(Object.keys(mappingProblems(empty, true)).sort()).toEqual(['driveFolder', 'registerSpreadsheet']);
    expect(mappingProblems({ ...ok, driveFolder: 'https://example.com/folders/x' }, false).driveFolder).toMatch(/Google Drive folder/);
    expect(mappingProblems({ ...ok, registerSpreadsheet: 'short' }, false).registerSpreadsheet).toMatch(/Google Sheets link/);
    expect(mappingProblems({ ...ok, registerCells: '1:A' }, false).registerRange).toMatch(/cells like/);
    expect(mappingProblems({ ...ok, registerSheet: '' }, false).registerRange).toMatch(/Name the sheet/);
    expect(mappingProblems({ ...ok, registerSheet: 'a!b' }, false).registerRange).toMatch(/cannot contain/);
    expect(mappingProblems({ ...empty, registerSheet: 'Register', registerCells: 'A1:H' }, false).registerSpreadsheet).toMatch(/Paste the register spreadsheet/);
  });

  it('counts the roster', () => {
    const d = filled();
    d.rows[7] = { ...d.rows[7]!, enabled: false, required: false };
    expect(rosterCounts(d.rows)).toEqual({ perplexity: 4, gemini: 3, disabled: 1, required: 7 });
  });
});
