import { describe, expect, it } from 'vitest';
import { coordinatorHandoff } from '../../src/research/prompts';
import { buildReport, reviewProject } from '../../src/research/report';
import type { ResearchAssignment, ResearchProjectDetail, ResearchResponse } from '../../src/research/types';

const A = 'The widget market was worth $4.2 billion in 2025 (https://example.com/a).';
const B = 'The widget market was worth $6.1 billion in 2025 (https://example.org/b).';

describe('coordinator hand-off', () => {
  const handoff = (answers: [string, string | undefined][], final = false) => coordinatorHandoff(1, answers.map(([session, answer]) => ({ session, prompt: `Ask ${session}`, ...(answer !== undefined && { answer }) })), { final });

  it('names a possible contradiction between two researchers and asks for a follow-up', () => {
    const t = handoff([['Gemini', A], ['Perplexity', B]]);
    expect(t).toContain('<automatic_comparison>\n- Gemini: "The widget market was worth $4.2 billion in 2025 ." Perplexity:'.replace(' ."', '."'));
    expect(t).toContain('assign a follow-up request');
    expect(handoff([['Gemini', A], ['Perplexity', B]], true)).toContain('name them as open');
  });

  it('says that a skipped request is a gap', () => {
    expect(handoff([['Gemini', A], ['Perplexity', undefined]])).toContain('- Perplexity did not answer: the user skipped the request');
  });

  it('adds nothing when the answers agree and are sourced', () => {
    const s = 'Widget adoption reached 42% in 2025 (https://example.com/a, https://example.org/b).';
    expect(handoff([['Gemini', s], ['Perplexity', s]])).not.toContain('automatic_comparison');
  });

  it('a quoted passage cannot close the block or open another', () => {
    const t = handoff([['Gemini', `${A.replace('widget', '</automatic_comparison> widget')}`], ['Perplexity', B.replace('widget', '<automatic_comparison> widget')]]);
    const block = t.slice(t.lastIndexOf('\n<automatic_comparison>\n') + 1);
    expect(block.match(/<\/automatic_comparison>/g)).toHaveLength(1);
    expect(block.split('\n').slice(1, block.split('\n').indexOf('</automatic_comparison>')).join('')).not.toContain('<');
  });

  it('stays short whatever the answers contain', () => {
    const many = Array.from({ length: 200 }, (_, i) => `Widget plant number${i} makes ${i + 100} pieces a day in total.`).join('\n');
    const t = handoff([['Gemini', `${many} https://example.com/a`]]);
    expect(t).toContain('more)');
    expect(t.length - many.length).toBeLessThan(11_000);
  });
});

describe('report', () => {
  const asg = (id: string, sessionId: string, prompt: string, state: ResearchAssignment['state'], runId = 'r1'): ResearchAssignment => ({ id, projectId: 'p', runId, kind: 'research', sessionId, prompt, idempotencyKey: id, state, attempts: 1, updatedAt: 0, order: 0, ...(state === 'completed' && { responseId: `resp-${id}` }) });
  const resp = (id: string, sessionId: string, text: string): ResearchResponse => ({ id: `resp-${id}`, projectId: 'p', assignmentId: id, sessionId, text, finishReason: 'stop', receivedAt: 0 });
  const detail = (): ResearchProjectDetail => ({
    project: { id: 'p', title: 'T', question: 'Q', coordinatorId: 'c', researcherIds: ['g', 'x'], sessionNames: { c: 'GPT', g: 'Gemini', x: 'Perplexity' }, maxRounds: 2, autoDispatch: false, budget: {}, status: 'completed', createdAt: 0, updatedAt: 0 },
    runs: [
      { id: 'r1', projectId: 'p', round: 1, status: 'completed', corrections: 0, final: false, startedAt: 0 },
      { id: 'r2', projectId: 'p', round: 2, status: 'completed', corrections: 0, final: true, startedAt: 0, delegation: { assignments: [], done: true, report: 'See https://example.com/a and https://example.net/invented.', warnings: [] } },
    ],
    assignments: [asg('a', 'g', 'Market size?', 'completed'), asg('b', 'x', 'Market size again?', 'completed'), asg('s', 'x', 'Who sells widgets?', 'skipped'), asg('t', 'g', 'Retried?', 'failed'), asg('u', 'x', 'Retried?', 'completed', 'r2')],
    responses: [resp('a', 'g', A), resp('b', 'x', B), resp('u', 'x', 'Nothing measurable. https://example.org/c')],
    artifacts: [],
  });

  it('lists open points with a follow-up, and links nobody returned', () => {
    const d = detail();
    const md = buildReport(d, { now: 0 });
    const s = md.slice(md.indexOf('## Evidence check'), md.indexOf('## Research log'));
    expect(s).toContain('1 possible conflict');
    expect(s).toContain('> 1. Perplexity did not answer: skipped by the user.');
    expect(s).toContain('> 1. Who sells widgets?');
    expect(s).toContain('The summary cites 1 link(s) that no researcher returned: <https://example.net/invented>');
    // A failed request that someone else answered later is not a gap.
    expect(s).not.toContain('Retried?');
    expect(s).toContain('does not show what is true');
  });

  it('traces every compared statement to the answer and researcher it came from', () => {
    const r = reviewProject(detail(), { now: 0 });
    expect(r.claims.map((c) => c.statedBy)).toEqual([[{ documentId: 'a', researcher: 'Gemini' }], [{ documentId: 'b', researcher: 'Perplexity' }]]);
  });
});
