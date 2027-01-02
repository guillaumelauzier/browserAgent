import { describe, expect, it } from 'vitest';
import { followUpQuestions, gapLines, reviewCounts, reviewEvidence, scoreClaim, siteOf, unknownReportSources, type ReviewDocument } from '../../src/research/evidenceReview';

const doc = (researcher: string, text: string, citations?: string[]): ReviewDocument => ({ id: `doc-${researcher}`, researcher, text, ...(citations && { citations }) });
const pair = (a: string, b: string) => reviewEvidence({ documents: [doc('R1', a), doc('R2', b)] });

describe('possible contradictions', () => {
  it.each([
    ['different amounts', 'The widget market was worth $4.2 billion in 2025.', 'In 2025 the widget market reached $6.1 billion.'],
    ['different shares', 'About 42% of surveyed firms use widgets.', 'Roughly 57 percent of surveyed firms use widgets.'],
    ['the same amount in another scale is not enough to hide a difference', 'Example Corp employs 1,200 engineers.', 'Example Corp employs 2.4 thousand engineers.'],
    ['one says it does, the other that it does not', 'Example Corp supports offline export in the free plan.', 'Example Corp does not support offline export in the free plan.'],
  ])('finds %s', (_name, a, b) => {
    const r = pair(a, b);
    expect(r.conflicts).toHaveLength(1);
    expect(r.claims.every((c) => c.status === 'conflicting')).toBe(true);
    expect(r.gaps[0]).toMatchObject({ kind: 'conflict' });
    expect(r.gaps[0]!.followUp).toContain('primary sources');
  });

  it.each([
    ['another year', 'The widget market was worth $4.2 billion in 2024.', 'The widget market was worth $6.1 billion in 2025.'],
    ['another region', 'The European widget market was worth $4.2 billion in 2025.', 'The Asian widget market was worth $6.1 billion in 2025.'],
    ['another currency', 'The widget market was worth $4.2 billion in 2025.', 'The widget market was worth €3.9 billion in 2025.'],
    ['a figure and a growth rate', 'The widget market was worth $4.2 billion in 2025.', 'The widget market was up 12% in 2025.'],
    ['the same figure written differently', 'The widget market was worth $4.2 billion in 2025.', 'The widget market was worth US$4,200 million in 2025.'],
    ['rounding', 'Example Corp employs 1,200 engineers.', 'Example Corp employs 1,203 engineers.'],
    ['several figures in one sentence', 'Widget sales rose from 10 million to 20 million units.', 'Widget sales rose from 12 million to 30 million units.'],
    ['another subject', 'Example Corp employs 1,200 engineers.', 'Sample Ltd employs 2,400 engineers.'],
    ['a minimum and a maximum', 'The minimum widget order is 100 pieces.', 'The maximum widget order is 900 pieces.'],
    ['a quarter and a year', 'Example Corp revenue in Q1 2025 was $4 billion.', 'Example Corp revenue in 2025 was $17 billion.'],
  ])('does not report %s', (_name, a, b) => {
    expect(pair(a, b).conflicts).toEqual([]);
  });

  it('says when one passage has one more word, because it may be about something narrower', () => {
    const r = pair('The global enterprise widget software market was worth $4 billion in 2025.', 'The global enterprise widget security software market was worth $2 billion in 2025.');
    expect(r.conflicts).toMatchObject([{ wording: 'similar' }]);
    expect(gapLines(r)[0]).toContain('may be about different things');
  });
});

describe('sources', () => {
  it('counts one page cited under several addresses once, and pages of one site as one site', () => {
    const r = reviewEvidence({
      documents: [
        doc('R1', 'Widget adoption reached 42% in 2025 (http://www.example.com/report/?utm_source=x).'),
        doc('R2', 'Widget adoption reached 42% in 2025 (https://example.com/report).'),
        doc('R3', 'Widget adoption reached 42% in 2025 (https://blog.example.com/summary).'),
      ],
    });
    expect(r.sources).toHaveLength(2);
    expect(r.sources[0]).toMatchObject({ canonicalUrl: 'https://example.com/report', citedBy: ['R1', 'R2'] });
    expect(r.sources[0]!.urls).toHaveLength(2);
    // Three researchers, one site: repetition is not independent confirmation.
    expect(r.claims).toHaveLength(1);
    expect(r.claims[0]).toMatchObject({ status: 'unresolved', grade: 'moderate', score: 50 });
    expect(r.claims[0]!.statedBy.map((x) => x.researcher)).toEqual(['R1', 'R2', 'R3']);
  });

  it('does not take the title of a bracketed link for a word of the statement', () => {
    const r = pair('The widget market was worth $4 billion in 2025 ([report](https://example.com/a), [data](https://example.com/b)).', 'The widget market was worth $6 billion in 2025 ([study](https://example.org/c)).');
    expect(r.conflicts).toHaveLength(1);
    expect(r.claims[0]).toMatchObject({ text: 'The widget market was worth $4 billion in 2025.', sources: ['https://example.com/a', 'https://example.com/b'] });
  });

  it('follows numbered references to a source list, and to the links a platform returned', () => {
    const list = reviewEvidence({ documents: [doc('R1', 'Widget adoption reached 42% in 2025 [1][2].\n\nSources\n[1] Example report https://example.com/a\n[2]: https://example.org/b')] });
    expect(list.claims).toMatchObject([{ status: 'supported', sources: ['https://example.com/a', 'https://example.org/b'] }]);
    const platform = reviewEvidence({ documents: [doc('R1', 'Widget adoption reached 42% in 2025 [2].', ['https://example.com/a', 'https://example.org/b'])] });
    expect(platform.claims[0]!.sources).toEqual(['https://example.org/b']);
  });

  it('a disputed source does not support anything, and asks for another one', () => {
    const r = reviewEvidence({ documents: [doc('R1', 'Widget adoption reached 42% in 2025 (https://example.com/a).')], sourceState: () => 'disputed' });
    expect(r.claims[0]).toMatchObject({ status: 'unsupported', score: 0 });
    expect(r.gaps.map((g) => g.kind)).toEqual(['disputed_source']);
    const verified = reviewEvidence({ documents: [doc('R1', 'Widget adoption reached 42% in 2025 (https://example.com/a).')], sourceState: () => 'verified' });
    expect(verified.claims[0]).toMatchObject({ status: 'supported', score: 60 });
  });

  it('refuses private and credentialed addresses as sources', () => {
    const r = reviewEvidence({ documents: [doc('R1', 'Widget adoption reached 42% in 2025 (http://192.168.1.4/a and https://u:p@example.com/x).')] });
    expect(r.sources).toEqual([]);
    expect(r.claims[0]!.status).toBe('unsupported');
  });

  it('groups host names by organisation', () => {
    expect(['https://news.example.com/a', 'https://example.com/b', 'https://www.stats.example.co.uk/c', 'https://8.8.8.8/x'].map(siteOf)).toEqual(['example.com', 'example.com', 'example.co.uk', '8.8.8.8']);
  });
});

describe('score', () => {
  it('follows the documented points and never rewards a conflict', () => {
    expect(scoreClaim({ sites: 0, verified: false, researchers: 4, conflict: false })).toEqual({ score: 0, grade: 'none' });
    expect(scoreClaim({ sites: 1, verified: false, researchers: 1, conflict: false })).toEqual({ score: 40, grade: 'weak' });
    expect(scoreClaim({ sites: 2, verified: false, researchers: 1, conflict: false })).toEqual({ score: 60, grade: 'moderate' });
    expect(scoreClaim({ sites: 3, verified: true, researchers: 2, conflict: false })).toEqual({ score: 100, grade: 'strong' });
    expect(scoreClaim({ sites: 3, verified: true, researchers: 2, conflict: true })).toEqual({ score: 20, grade: 'weak' });
  });
});

describe('gaps and follow-up questions', () => {
  it('puts unanswered requests and conflicts first, and gives one question for each gap', () => {
    const r = reviewEvidence({
      documents: [
        doc('R1', 'The widget market was worth $4.2 billion in 2025 (https://example.com/a). Example Corp employs 1,200 engineers.'),
        doc('R2', 'The widget market was worth $6.1 billion in 2025 (https://example.org/b).'),
        doc('R3', 'Widgets are popular. Around 30% of them are blue.'),
      ],
      missing: [{ researcher: 'R4', request: 'Describe the widget supply chain.', reason: 'skipped by the user' }],
    });
    expect(r.gaps.map((g) => g.kind)).toEqual(['unanswered', 'conflict', 'no_sources', 'unsourced_figure']);
    const questions = followUpQuestions(r);
    expect(questions[0]).toBe('Describe the widget supply chain.');
    expect(questions).toHaveLength(4);
    expect(questions[3]).toContain('Example Corp employs 1,200 engineers.');
    expect(reviewCounts(r)).toContain('1 possible conflict');
  });

  it('reports nothing open for well-sourced, agreeing answers', () => {
    const s = 'Widget adoption reached 42% in 2025 (https://example.com/a, https://example.org/b).';
    expect(pair(s, s).gaps).toEqual([]);
  });

  it('ignores headings, code, questions and source-list entries', () => {
    const r = reviewEvidence({ documents: [doc('R1', '# The 2025 market grew by 20 percent\n```\nlet total = 4200000 units of widgets;\n```\nDid adoption of widgets reach 42% in 2025?\n\n1. Example report https://example.com/a')] });
    expect(r.claims).toEqual([]);
    expect(r.sources).toHaveLength(1);
  });

  it('does not split decimals, abbreviations or initials', () => {
    const r = reviewEvidence({ documents: [doc('R1', 'The U.S. Census counts 4.2 million widget firms, e.g. Example Corp. Another 12% are abroad and unlisted.')] });
    expect(r.claims.map((c) => c.text)).toEqual(['The U.S. Census counts 4.2 million widget firms, e.g. Example Corp.', 'Another 12% are abroad and unlisted.']);
  });
});

describe('limits and hostile input', () => {
  it('stays bounded and says that something was left out', () => {
    const many = Array.from({ length: 2_000 }, (_, i) => `Widget line number${i} produced ${i + 1000} pieces in total.`).join('\n');
    const t0 = performance.now();
    const r = reviewEvidence({ documents: [doc('R1', many), doc('R2', 'x'.repeat(500_000)), doc('R3', `${'['.repeat(50_000)}${'1,'.repeat(50_000)}`)] });
    expect(r.truncated).toBe(true);
    expect(r.claims.length).toBeLessThanOrEqual(400);
    expect(performance.now() - t0).toBeLessThan(3_000);
  });

  it('treats object property names as ordinary text', () => {
    const r = pair('The constructor __proto__ toString value was 10 units.', 'The constructor __proto__ toString value was 90 units.');
    expect(r.conflicts).toHaveLength(1);
  });
});

describe('links in the final report', () => {
  const documents = [doc('R1', 'See https://www.example.com/a/ for details.', ['https://example.org/b'])];
  it('lists only links that no researcher returned', () => {
    expect(unknownReportSources('Based on https://example.com/a, https://example.org/b?utm_medium=z and https://example.net/made-up.', documents)).toEqual(['https://example.net/made-up']);
  });
});
