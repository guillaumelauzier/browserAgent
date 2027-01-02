/**
 * Exact mode prompt extraction (P0 "Exact Continuous Research Loop").
 * Synthetic replies only: no real prompts, projects or conversations.
 */
import { describe, expect, it } from 'vitest';
import { dispatchOrder, extractExactPrompts, splitFences, trimBlankLines, type ExactRosterEntry } from '../../src/research/loop/exactExtract';

const ROSTER: ExactRosterEntry[] = [
  ...[1, 2, 3, 4].map((n) => ({ id: `px-${n}`, provider: 'perplexity' as const, ordinal: n, label: `Perplexity ${n}`, usable: true })),
  ...[1, 2, 3, 4].map((n) => ({ id: `gm-${n}`, provider: 'gemini' as const, ordinal: n, label: `Gemini ${n}`, usable: true })),
];
const fence = (body: string, lang = 'text') => `\`\`\`${lang}\n${body}\n\`\`\``;
const map = (r: ReturnType<typeof extractExactPrompts>) => r.prompts.map((p) => [p.researcherId ?? null, p.text, p.problem ?? null]);

describe('exact extraction: formats', () => {
  it('uses the exact stable ID and keeps all prompt characters in a structured assignment', () => {
    const id = 'North-Amérique/fixture:researcher+alpha';
    const roster = [{ ...ROSTER[0]!, id }];
    const prompt = '\n  Go first.  \r\n\tNext.\n';
    const reply = (agent_id: string, project_id = 'fixture-project') => JSON.stringify({ project_id, assignments: [{ agent_id, prompt }] });
    expect(map(extractExactPrompts({ text: reply(id), projectId: 'fixture-project' }, roster))).toEqual([[id, prompt, null]]);
    expect(extractExactPrompts({ text: reply(`notes ${id}`), projectId: 'fixture-project' }, roster).prompts[0]?.problem).toContain('exact researcher ID');
    expect(extractExactPrompts({ text: reply(id, 'fixture-other'), projectId: 'fixture-project' }, roster).error).toContain('different project');
    expect(extractExactPrompts({ text: JSON.stringify({ assignments: [{ agent_id: id, researcher: 'Someone else', prompt }] }) }, roster).prompts[0]?.problem).toContain('disagree');
  });
  it('reads labelled markdown code blocks (Perplexity 01 … Gemini 04)', () => {
    const labels = ['Perplexity 01', 'Perplexity 02', 'Perplexity 03', 'Perplexity 04', 'Gemini 01', 'Gemini 02', 'Gemini 03', 'Gemini 04'];
    const reply = `Wave intro.\n\n${labels.map((l, i) => `### ${l}\n\n${fence(`Task ${i + 1}.`)}\n`).join('\n')}\nReply Next when done.`;
    const r = extractExactPrompts({ text: reply }, ROSTER);
    expect(r.format).toBe('code_block');
    expect(r.prompts.map((p) => p.researcherId)).toEqual(['px-1', 'px-2', 'px-3', 'px-4', 'gm-1', 'gm-2', 'gm-3', 'gm-4']);
    expect(r.prompts.map((p) => p.text)).toEqual(labels.map((_, i) => `Task ${i + 1}.`));
    expect(r.prompts.every((p) => !p.problem)).toBe(true);
  });

  it('reads copyable blocks reported by the page, with labels between blocks', () => {
    const r = extractExactPrompts(
      { text: 'ignored rendering', blocks: [{ text: 'Alpha task\n', before: 'Prompts below\nP1' }, { text: 'Beta task', before: 'For G2:' }] },
      ROSTER,
    );
    expect(map(r)).toEqual([
      ['px-1', 'Alpha task', null],
      ['gm-2', 'Beta task', null],
    ]);
  });

  it('maps unlabeled blocks by position under provider headings', () => {
    const reply = `## Perplexity prompts\n\n${fence('p one')}\n\n${fence('p two')}\n\n## Gemini prompts\n\n${fence('g one')}`;
    expect(map(extractExactPrompts({ text: reply }, ROSTER))).toEqual([
      ['px-1', 'p one', null],
      ['px-2', 'p two', null],
      ['gm-1', 'g one', null],
    ]);
  });

  it('reads a label that is the only first line inside the block, keeping it in the prompt', () => {
    const r = extractExactPrompts({ text: fence('Gemini 3\nInvestigate the topic.') }, ROSTER);
    expect(map(r)).toEqual([['gm-3', 'Gemini 3\nInvestigate the topic.', null]]);
  });

  it('reads numbered assignments with session identifiers', () => {
    const reply = 'Assignments:\n\n1. Perplexity 01: Study topic A.\n   Use primary sources.\n2. Gemini researcher 2 — Study topic B.\n\nThanks.';
    const r = extractExactPrompts({ text: reply }, ROSTER);
    expect(r.format).toBe('numbered');
    expect(map(r)).toEqual([
      ['px-1', 'Study topic A.\n   Use primary sources.', null],
      ['gm-2', 'Study topic B.\n\nThanks.', null],
    ]);
  });

  it('maps numbered items under a provider heading by their number', () => {
    const reply = '## Gemini\n1. First gemini task.\n2. Second gemini task.\n\n## Perplexity\n3. Third perplexity task.';
    expect(map(extractExactPrompts({ text: reply }, ROSTER))).toEqual([
      ['gm-1', 'First gemini task.', null],
      ['gm-2', 'Second gemini task.', null],
      ['px-3', 'Third perplexity task.', null],
    ]);
  });

  it('reads provider-specific heading sections, stopping at a horizontal rule', () => {
    const reply = '## Prompt for Perplexity 2\nLine one.\n\nLine two.\n---\nCoordinator notes, not a prompt.';
    expect(map(extractExactPrompts({ text: reply }, ROSTER))).toEqual([['px-2', 'Line one.\n\nLine two.', null]]);
  });

  it('prefers structured JSON and decodes prompts exactly', () => {
    const json = JSON.stringify({ assignments: [{ researcher: 'Perplexity 04', prompt: '  keep  spaces\n\nand lines  ' }, { agent_id: 'gm-1', prompt: 'by id' }, { provider: 'gemini', session: 2, prompt: 'by number' }] });
    const reply = `Intro\n\n### Perplexity 01\n${fence('a block that must be ignored')}\n\n${fence(json, 'json')}`;
    const r = extractExactPrompts({ text: reply }, ROSTER);
    expect(r.format).toBe('json');
    expect(map(r)).toEqual([
      ['px-4', '  keep  spaces\n\nand lines  ', null],
      ['gm-1', 'by id', null],
      ['gm-2', 'by number', null],
    ]);
    expect(r.warnings.join(' ')).toMatch(/other code blocks/);
  });

  it('handles mixed formats: labels, a provider heading and an inner label', () => {
    const reply = `### Perplexity 01\n${fence('one')}\n\n## Gemini\n${fence('two')}\n${fence('Perplexity 3\nthree')}`;
    expect(map(extractExactPrompts({ text: reply }, ROSTER))).toEqual([
      ['px-1', 'one', null],
      ['gm-1', 'two', null],
      ['px-3', 'Perplexity 3\nthree', null],
    ]);
  });
});

describe('exact extraction: byte-exact preservation', () => {
  it('keeps unicode, trailing spaces, indentation, internal blank lines and markdown', () => {
    const body = 'Café “quotes” — 研究 🚀  \n\n    indented line\n**bold** _em_ [link](https://example.invalid/x)\n\ttab\t\n\nend   ';
    const r = extractExactPrompts({ text: `### Gemini 4\n${fence(body)}` }, ROSTER);
    expect(r.prompts[0]!.text).toBe(body);
  });

  it('keeps nested code fences inside a longer outer fence', () => {
    const inner = 'Use this snippet:\n```python\nprint("hi")\n```\nThen report.';
    const r = extractExactPrompts({ text: `### Perplexity 1\n\`\`\`\`markdown\n${inner}\n\`\`\`\`` }, ROSTER);
    expect(map(r)).toEqual([['px-1', inner, null]]);
  });

  it('removes only blank lines added by the container', () => {
    expect(trimBlankLines('\n  \n  first\nlast  \n \n')).toBe('  first\nlast  ');
    expect(trimBlankLines('\r\nx\r\n')).toBe('x');
    const r = extractExactPrompts({ text: '', blocks: [{ text: '\n\nPrompt body\n', before: 'Gemini 1' }] }, ROSTER);
    expect(r.prompts[0]!.text).toBe('Prompt body');
  });

  it('splits CommonMark fences (tilde fences, unclosed fence)', () => {
    expect(splitFences('a\n~~~\nx\n~~~\nb').map((s) => s.kind)).toEqual(['text', 'block', 'text']);
    expect(splitFences('a\n```\nopen to end').at(-1)).toEqual({ kind: 'block', text: 'open to end', lang: '' });
  });
});

describe('exact extraction: ambiguity is never guessed', () => {
  it('holds a prompt that names no researcher, several, or a missing one; the others map', () => {
    const reply = [`### Perplexity 1\n${fence('ok')}`, `### Some heading\n${fence('nobody')}`, `### Perplexity 2 and Gemini 2\n${fence('two names')}`, `### Perplexity 07\n${fence('missing')}`].join('\n\n');
    const r = extractExactPrompts({ text: reply }, ROSTER);
    expect(r.prompts.map((p) => [p.researcherId ?? null, !!p.problem])).toEqual([
      ['px-1', false],
      [null, true],
      [null, true],
      [null, true],
    ]);
    expect(r.prompts[2]!.problem).toMatch(/several researchers/);
    expect(r.prompts[3]!.problem).toMatch(/No researcher "Perplexity 07"/);
  });

  it('holds contradictory named, numeric and mixed researcher references', () => {
    const conflicting = [
      { researcher: 'Perplexity 1', to: 'Gemini 1' },
      { provider: 'perplexity', session: 1, researcher: 2 },
      { researcher_id: 'px-1', session: 2 },
      { provider: 'gemini', researcher: 'Gemini 1', number: 2 },
    ];
    for (const assignment of conflicting) {
      const result = extractExactPrompts({ text: JSON.stringify({ assignments: [{ ...assignment, prompt: 'fixture' }] }) }, ROSTER);
      expect(result.prompts[0]?.problem).toContain('disagree');
    }
  });

  it('accepts corroborating named and numeric aliases without rewriting the prompt', () => {
    const prompt = '  preserve\n  Unicode 🚀  ';
    const assignments = [
      { researcher: 'Perplexity 1', to: 'P1', provider: 'perplexity', session: 1, prompt },
      { researcher_id: 'gm-2', session: 2, provider: 'gemini', prompt },
      { provider: 'gemini', session: 3, researcher: 3, prompt },
    ];
    const result = extractExactPrompts({ text: JSON.stringify({ assignments }) }, ROSTER);
    expect(map(result)).toEqual([['px-1', prompt, null], ['gm-2', prompt, null], ['gm-3', prompt, null]]);
  });

  it.each([
    ['numbered from 1', (i: number) => ({ index: i + 1 })],
    ['numbered from 0', (i: number) => ({ index: i })],
    ['with a number field', (i: number) => ({ number: i + 1 })],
    ['with an empty alias', () => ({ to: '', session: ' ' })],
    ['with the bare provider in another field', (i: number) => ({ agent: i < 4 ? 'Perplexity' : 'gemini' })],
  ])('maps every named prompt of a list %s', (_, extra) => {
    const assignments = ROSTER.map((r, i) => ({ ...extra(i), researcher: r.label, prompt: `task ${i}` }));
    const result = extractExactPrompts({ text: JSON.stringify({ assignments }) }, ROSTER);
    expect(map(result)).toEqual(ROSTER.map((r, i) => [r.id, `task ${i}`, null]));
  });

  it('still holds a number that is not the list position, and the other provider in another field', () => {
    const held = (assignments: object[]) => extractExactPrompts({ text: JSON.stringify({ assignments: assignments.map((a) => ({ ...a, prompt: 'fixture' })) }) }, ROSTER)
      .prompts.map((p) => !!p.problem);
    expect(held([{ researcher: 'Gemini 1', number: 2 }, { researcher: 'Gemini 3', number: 3 }])).toEqual([true, false]);
    expect(held([{ researcher: 'Gemini 1', index: 2 }])).toEqual([true]);
    // `session` is a researcher number even when it happens to count the list.
    expect(held([{ researcher: 'Gemini 2', session: 1 }, { researcher: 'Gemini 1', session: 2 }])).toEqual([true, true]);
    expect(held([{ researcher: 'Gemini 1', agent: 'Perplexity' }])).toEqual([true]);
  });

  it('holds every prompt that names the same researcher twice', () => {
    const r = extractExactPrompts({ text: `### Gemini 1\n${fence('a')}\n### Gemini 01\n${fence('b')}\n### Gemini 2\n${fence('c')}` }, ROSTER);
    expect(r.prompts.map((p) => !!p.problem)).toEqual([true, true, false]);
    expect(r.prompts[0]!.problem).toMatch(/2 prompts in this reply name Gemini 1/);
  });

  it('holds a prompt for a disabled researcher and an empty prompt', () => {
    const roster = ROSTER.map((r) => (r.id === 'gm-4' ? { ...r, usable: false } : r));
    const r = extractExactPrompts({ text: `### Gemini 4\n${fence('x')}\n### Gemini 3\n${fence('   ')}` }, roster);
    expect(r.prompts[0]!.problem).toMatch(/disabled/);
    expect(r.prompts[1]!.problem).toMatch(/empty/);
  });

  it('reports a reply without prompts as an error (the owner decides; nothing is corrected)', () => {
    const r = extractExactPrompts({ text: 'The research is complete. Thank you.' }, ROSTER);
    expect(r.error).toMatch(/No research prompt/);
    expect(r.prompts).toEqual([]);
  });

  it('refuses two structured lists', () => {
    const a = JSON.stringify({ assignments: [{ researcher: 'P1', prompt: 'x' }] });
    expect(extractExactPrompts({ text: `${fence(a, 'json')}\n${fence(a, 'json')}` }, ROSTER).error).toMatch(/2 structured/);
  });

  it('orders dispatch Perplexity 01…N, then Gemini 01…N, then held prompts', () => {
    const r = extractExactPrompts({ text: `### Gemini 2\n${fence('g2')}\n### ???\n${fence('held')}\n### Perplexity 3\n${fence('p3')}\n### Gemini 1\n${fence('g1')}` }, ROSTER);
    expect(dispatchOrder(r.prompts, ROSTER).map((p) => p.text)).toEqual(['p3', 'g1', 'g2', 'held']);
  });
});
