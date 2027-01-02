import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildReport, collectSources, quote } from '../../src/research/report';
import type { ResearchAssignment, ResearchProjectDetail, ResearchResponse, ResearchRun } from '../../src/research/types';
import { Markdown } from '../../src/ui/components/Markdown';

const project = {
  id: 'p',
  title: 'Solar storage',
  question: 'What limits grid storage?\n# not a heading',
  coordinatorId: 'c',
  researcherIds: ['g', 'm'],
  sessionNames: { c: 'Coordinator GPT', g: 'Gemini', m: 'Manual' },
  maxRounds: 2,
  autoDispatch: false,
  budget: {},
  status: 'completed',
  createdAt: 0,
  updatedAt: 0,
} as ResearchProjectDetail['project'];

const run = (id: string, round: number, extra: Partial<ResearchRun> = {}): ResearchRun => ({ id, projectId: 'p', round, status: 'completed', corrections: 0, final: false, startedAt: 0, ...extra });
const asg = (id: string, runId: string, sessionId: string, state: ResearchAssignment['state'], extra: Partial<ResearchAssignment> = {}): ResearchAssignment => ({
  id,
  projectId: 'p',
  runId,
  kind: 'research',
  sessionId,
  prompt: `Prompt ${id}`,
  idempotencyKey: id,
  state,
  attempts: 1,
  updatedAt: 0,
  ...extra,
});
const resp = (id: string, sessionId: string, text: string, extra: Partial<ResearchResponse> = {}): ResearchResponse => ({ id, projectId: 'p', assignmentId: id, sessionId, text, finishReason: 'stop', receivedAt: 0, ...extra });

const long = 'x'.repeat(250_000);
const detail = (): ResearchProjectDetail => ({
  project,
  runs: [run('r1', 1, { delegation: { assignments: [], done: false, warnings: ['Ignored field "x".'] } }), run('r2', 2, { delegation: { assignments: [], done: true, report: '# Findings\n\nCost [1].', warnings: [] } })],
  assignments: [
    asg('k1', 'r1', 'c', 'completed', { kind: 'coordinate', responseId: 'kr1' }),
    asg('a1', 'r1', 'g', 'completed', { order: 0, responseId: 'ra1' }),
    asg('a2', 'r1', 'm', 'skipped', { order: 1 }),
    asg('a3', 'r1', 'g', 'incomplete', { order: 2, responseId: 'ra3' }),
    asg('k2', 'r2', 'c', 'completed', { kind: 'coordinate', responseId: 'kr2' }),
  ],
  responses: [
    resp('kr1', 'c', 'See https://coordinator.example/should-not-count'),
    resp('ra1', 'g', `## Heading in answer\nSee https://a.example/x. and https://user:pw@b.example/\n${long}`, { citations: ['https://cite.example/1', 'javascript:alert(1)'] }),
    resp('ra3', 'g', 'Partial https://a.example/x', { finishReason: 'length' }),
  ],
  artifacts: [],
});

describe('research report', () => {
  it('collects platform citations and links from research answers only', () => {
    const s = collectSources(detail());
    expect(s.map((x) => x.url)).toEqual(['https://cite.example/1', 'https://a.example/x']);
    expect(s[0]).toEqual({ url: 'https://cite.example/1', evidenceId: expect.stringMatching(/^src-[0-9a-f]{16}$/), citedBy: ['Gemini'], fromPlatform: true, state: 'unverified' });
    expect(s[1]?.fromPlatform).toBe(false);
  });

  it('quotes every line', () => {
    expect(quote('# a\n\nb')).toBe('> # a\n>\n> b');
  });

  it('assembles summary, sources and the full log without shortening', () => {
    const md = buildReport(detail(), { now: Date.UTC(2026, 0, 2) });
    expect(md).toMatch(/^# Solar storage\n/);
    expect(md).toContain('> # not a heading');
    expect(md).toContain('- Research rounds: 1 of up to 2');
    expect(md).toContain('Written by the coordinator (Coordinator GPT).\n\n> # Findings\n>\n> Cost [1].');
    expect(md).toContain('1. <https://cite.example/1> — returned by Gemini');
    expect(md).toContain('2. <https://a.example/x> — mentioned by Gemini');
    expect(md).not.toContain('javascript:');
    const sources = md.slice(md.indexOf('## Sources'), md.indexOf('## Evidence check'));
    expect(sources).not.toContain('user:pw');
    expect(sources.match(/^\d+\. /gm)).toHaveLength(2);
    expect(md).toContain('#### 1.1 Gemini');
    expect(md).toContain('> ## Heading in answer');
    expect(md.includes(long)).toBe(true);
    expect(md).toContain('#### 1.2 Manual\n\n**Request**\n\n> Prompt a2\n\n_Skipped by the user._');
    expect(md).toContain('**Answer** (cut off by a length limit)');
    expect(md).toContain('Ignored field "x".');
    expect(md).toContain('2026-01-02T00:00:00.000Z');
    // No line outside a quote comes from model text.
    expect(md.split('\n').filter((l) => /^#{1,2} /.test(l))).toEqual(['# Solar storage', '## Summary', '## Sources', '## Evidence check', '## Research log', '## Notes']);
  });

  it('says when there is no summary yet', () => {
    const d = detail();
    d.runs = [d.runs[0]!];
    d.project = { ...project, status: 'paused' };
    expect(buildReport(d, { now: 0 })).toContain('_The coordinator has not written a final summary; the project is paused._');
  });
});

describe('Markdown renderer', () => {
  const html = (t: string) => renderToStaticMarkup(<Markdown text={t} />);

  it('renders structure', () => {
    const h = html('# T\n\nPara **b** _i_ `c`\n\n- one\n- two\n\n3. x\n\n> q\n\n```\n<b>code</b>\n```');
    expect(h).toContain('<h2 class="md-h">T</h2>');
    expect(h).toContain('<strong>b</strong>');
    expect(h).toContain('<em>i</em>');
    expect(h).toContain('<code>c</code>');
    expect(h).toContain('<ul><li>one</li><li>two</li></ul>');
    expect(h).toContain('<ol start="3"><li>x</li></ol>');
    expect(h).toContain('<blockquote class="md-quote"><p class="md-p">q</p></blockquote>');
    expect(h).toContain('&lt;b&gt;code&lt;/b&gt;');
  });

  it('shows HTML as text and renders no images', () => {
    const h = html('<script>alert(1)</script> <img src=x onerror=alert(1)> ![i](https://e.example/i.png)');
    expect(h).not.toMatch(/<script|<img/);
    expect(h).toContain('&lt;script&gt;');
  });

  it('allows only http(s) links and shows the real host', () => {
    const h = html('[click](javascript:alert(1)) [docs](https://real.example/p) <https://x.example/a> https://y.example/b. [x](https://u:p@z.example/)');
    expect(h).not.toContain('javascript:alert(1)"');
    expect(h).not.toContain('href="javascript');
    expect(h).toContain('<a href="https://real.example/p" target="_blank" rel="noopener noreferrer">docs</a><span class="muted small"> (real.example)</span>');
    expect(h).toContain('<a href="https://x.example/a" target="_blank" rel="noopener noreferrer">https://x.example/a</a>');
    expect(h).toContain('href="https://y.example/b"');
    expect(h).not.toContain('z.example/"');
  });

  it('limits quote nesting', () => {
    expect(() => html(`${'>'.repeat(5000)} deep`)).not.toThrow();
  });
});
