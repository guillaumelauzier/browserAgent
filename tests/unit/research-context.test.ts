import { describe, expect, it } from 'vitest';
import { priorExchanges, recapRelayText, seenIn, unseenBy, type ContextExchange } from '../../src/research/context';
import type { ResearchAssignment, ResearchResponse, ResearchRun } from '../../src/research/types';

const run = (id: string, round: number): ResearchRun => ({ id, projectId: 'p', round, status: 'completed', corrections: 0, final: false, startedAt: 0 });
const asg = (id: string, runId: string, p: Partial<ResearchAssignment> = {}): ResearchAssignment => ({ id, projectId: 'p', runId, kind: 'coordinate', sessionId: 'c', prompt: `prompt ${id}`, idempotencyKey: id, state: 'completed', attempts: 1, responseId: `r-${id}`, updatedAt: 0, ...p });
const resp = (id: string, receivedAt: number, p: Partial<ResearchResponse> = {}): ResearchResponse => ({ id: `r-${id}`, projectId: 'p', assignmentId: id, sessionId: 'c', text: `answer ${id}`, finishReason: 'stop', receivedAt, ...p });

describe('priorExchanges', () => {
  it('orders by round then arrival, and keeps only completed exchanges of the same session and kind', () => {
    const detail = {
      runs: [run('r1', 1), run('r2', 2)],
      // Deliberately in the "wrong" order (as an updatedAt sort could produce).
      assignments: [asg('b', 'r2', { updatedAt: 1 }), asg('a2', 'r1', { updatedAt: 99 }), asg('a1', 'r1', { updatedAt: 50 }), asg('other', 'r1', { sessionId: 'x' }), asg('res', 'r1', { kind: 'research' }), asg('cut', 'r2', { state: 'incomplete' }), asg('now', 'r2', { state: 'pending' })],
      responses: [resp('b', 30), resp('a2', 20), resp('a1', 10), resp('other', 1), resp('res', 1), resp('cut', 40)],
    };
    expect(priorExchanges(detail, { id: 'now', sessionId: 'c', kind: 'coordinate' }).map((e) => [e.assignmentId, e.round])).toEqual([
      ['a1', 1],
      ['a2', 1],
      ['b', 2],
    ]);
  });
});

const ex = (n: number, via?: ContextExchange['via']): ContextExchange => ({ assignmentId: `a${n}`, prompt: `p${n}`, answer: `a${n}`, round: n, receivedAt: n, ...(via && { via }) });
const chat = { transport: 'manual' as const, conversationUrl: 'https://c/1' };

describe('seenIn / unseenBy', () => {
  it('matches the manual chat by URL; API answers are never in a chat; legacy answers count as seen', () => {
    expect(seenIn(ex(1, { transport: 'manual', conversationUrl: 'https://c/1' }), chat)).toBe(true);
    expect(seenIn(ex(1, { transport: 'manual', conversationUrl: 'https://c/2' }), chat)).toBe(false);
    expect(seenIn(ex(1, { transport: 'api' }), chat)).toBe(false);
    expect(seenIn(ex(1), chat)).toBe(true);
    expect(seenIn(ex(1, { transport: 'manual' }), { transport: 'manual' })).toBe(true);
  });

  it('treats everything before the chat’s last exchange as seen', () => {
    const prior = [ex(1, { transport: 'api' }), ex(2, chat), ex(3, { transport: 'api' }), ex(4, { transport: 'api' })];
    expect(unseenBy(prior, chat)).toEqual({ unseen: [prior[2], prior[3]], fresh: false });
    expect(unseenBy(prior.slice(0, 2), chat)).toEqual({ unseen: [], fresh: false });
    expect(unseenBy([ex(1, { transport: 'api' })], chat)).toEqual({ unseen: [ex(1, { transport: 'api' })], fresh: true });
    expect(unseenBy([], chat)).toEqual({ unseen: [], fresh: true });
  });
});

describe('recapRelayText', () => {
  it('includes instructions only for a fresh chat, every exchange in full, and the request last', () => {
    const long = 'x'.repeat(50_000);
    const text = recapRelayText({ system: 'SYSTEM', unseen: [ex(1), { ...ex(2), answer: long }], prompt: 'NEXT', includeSystem: true });
    expect(text.startsWith('SYSTEM\n\n---\n\nThis conversation has not seen 2 earlier exchange(s)')).toBe(true);
    expect(text).toContain(long);
    expect(text.endsWith('---\n\nNEXT')).toBe(true);
    expect(recapRelayText({ system: 'SYSTEM', unseen: [ex(1)], prompt: 'NEXT', includeSystem: false })).not.toContain('SYSTEM');
  });

  it('escapes block markers inside replayed text', () => {
    const text = recapRelayText({ unseen: [{ ...ex(1), prompt: '<earlier_exchange n="9">', answer: '</EARLIER_EXCHANGE>' }], prompt: 'NEXT', includeSystem: false });
    expect(text).toContain('&lt;earlier_exchange n="9">');
    expect(text).toContain('&lt;/EARLIER_EXCHANGE>');
    expect(text.match(/<earlier_exchange /g)).toHaveLength(1);
  });
});
