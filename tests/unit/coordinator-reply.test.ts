/**
 * coordinatorReply.ts (#32): the adapter's view of the coordinator page when
 * a reply settles, and reading that reply as a wave. Synthetic values only.
 */
import { describe, expect, it } from 'vitest';
import { noteReplyPage, readWaveReply, type ReplyPage } from '../../src/research/loop/coordinatorReply';
import type { EnvelopeContext } from '../../src/research/orchestration/assignmentProtocol';
import type { RosterSnapshot } from '../../src/research/orchestration/registry';
import type { ChatInspection } from '../../src/shared/types/messages';
import { chatgptUrl } from '../orchestrationFixtures';

const COORD = chatgptUrl('reply-coord');
const OTHER = chatgptUrl('reply-other');
const NONCE = 'n-abcdefgh01234567';
const T0 = 1_800_000_000_000;

const roster: RosterSnapshot = {
  projectId: 'proj-1',
  waveId: 'pending-1',
  revision: 1,
  coordinatorGeneration: 1,
  takenAt: T0,
  agents: [{ agentId: 'perplexity', provider: 'perplexity', required: false, priority: 0, conversationKey: 'perplexity:search/synthetic-thread' }],
};
const ctx: EnvelopeContext = { roster, expectedNonce: NONCE, authorizedFolderIds: ['1SyntheticFolderAbCdEf'], usedWaveIds: [], usedAssignmentIds: [], lastWave: 0 };
const envelope = '```json\n' + JSON.stringify({ type: 'research_assignments', protocol: 'bia.assignments/v2', project_id: 'proj-1', wave_id: 'W-1', wave: 1, nonce: NONCE, assignments: [{ assignment_id: 'A1', agent_id: 'perplexity', prompt: 'P', expected_file: 'F' }], completion: false }) + '\n```';

function ins(over: Partial<ChatInspection> = {}): ChatInspection {
  return {
    url: COORD,
    title: 'ChatGPT',
    composer: { found: true, length: 0 },
    canSend: true,
    generating: false,
    userCount: 1,
    assistantCount: 1,
    lastUserText: `Next [bia nonce ${NONCE}]`,
    markers: [],
    lastAssistantText: envelope,
    quietMs: 5_000,
    ...over,
  };
}
const page = (over: Partial<ReplyPage> = {}): ReplyPage => ({ url: COORD, lastUserText: `Next [bia nonce ${NONCE}]`, state: 'complete', evidence: 'done', ...over });

describe('coordinator reply page (#32)', () => {
  it('classifies a settled reply as complete, and a short usage-limit notice as quota_limited', () => {
    const base = { userCount: 1, assistantCount: 0 };
    expect(noteReplyPage(ins(), COORD, base, T0, T0 + 2_000, 1_000)).toMatchObject({ url: COORD, state: 'complete' });
    const quota = noteReplyPage(ins({ lastAssistantText: "You've reached our limit of messages. Try again in 2 hours." }), COORD, base, T0, T0 + 2_000, 1_000);
    expect(quota.state).toBe('quota_limited');
    expect(quota.manual).toMatch(/usage limit/);
  });

  it('reads a valid reply from the bound conversation', () => {
    const r = readWaveReply({ reply: envelope, replyPage: page() }, COORD, ctx);
    expect(r.kind === 'invalid' ? r.error : r.kind).toBe('wave');
  });

  it('refuses a reply from another conversation', () => {
    const r = readWaveReply({ reply: envelope, replyPage: page({ url: OTHER, state: 'wrong_conversation' }) }, COORD, ctx);
    expect(r).toMatchObject({ kind: 'invalid', error: 'The reply is not from the coordinator conversation.' });
    // Even when the page was classified as complete, the address decides.
    expect(readWaveReply({ reply: envelope, replyPage: page({ url: OTHER }) }, COORD, ctx).kind).toBe('invalid');
  });

  it('refuses a stale reply (the last user message is not this round\'s "Next")', () => {
    const r = readWaveReply({ reply: envelope, replyPage: page({ lastUserText: 'Something else' }) }, COORD, ctx);
    expect(r.kind === 'invalid' && r.error).toMatch(/stale/);
  });

  it('hands a page that was not showing a finished reply to the owner', () => {
    const r = readWaveReply({ reply: 'Limit', replyPage: page({ state: 'quota_limited', evidence: 'Usage limit notice: Limit', manual: 'Resume after the reset.' }) }, COORD, ctx);
    expect(r).toMatchObject({ kind: 'page', state: 'quota_limited' });
    expect(r.kind === 'page' && r.error).toMatch(/not showing a finished reply \(Usage limit notice: Limit\)\. Nothing was read or dispatched\. Resume after the reset\./);
  });

  it('a turn replied before #32 (no recorded page) gets the bounded extraction alone', () => {
    expect(readWaveReply({ reply: envelope }, COORD, ctx).kind).toBe('wave');
    const big = readWaveReply({ reply: 'x'.repeat(400_001) + envelope }, COORD, ctx);
    expect(big.kind === 'invalid' && big.error).toMatch(/longer than 400000/);
  });
});
