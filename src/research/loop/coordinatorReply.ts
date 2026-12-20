/**
 * Reading the coordinator's v2 replies through the ChatGPT adapter (#32).
 *
 * The engine decides when a reply is finished (ResearchLoopEngine.stepTurn).
 * At that moment the adapter classifies the page (`noteReplyPage`) and the
 * engine keeps what the adapter needs to read the reply later: the page
 * address, the last user message as ChatPage reported it, and the state.
 * When the reply is read as a wave (`readWaveReply`), the adapter's
 * `readCoordinatorReply` refuses a reply from another conversation, a page
 * that was not showing a finished reply (a usage-limit notice, a plan, an
 * unreadable page) and a reply to anything but this round's "Next" or
 * correction (its nonce tag must be in the last user message), and
 * `extractAssignments` bounds the size before parsing. v1 rounds and the
 * setup reply are not read here.
 */
import type { ChatInspection } from '../../shared/types/messages';
import { promptFingerprint } from './dispatch';
import type { EnvelopeContext, EnvelopeResult } from '../orchestration/assignmentProtocol';
import { CUT_OFF_INSTRUCTIONS, MAX_COORDINATOR_REPLY_CHARS, chatgptAdapter, detectCutOffReply, extractAssignments, readCoordinatorReply } from '../orchestration/adapters/chatgpt';
import type { AdapterState, Classification } from '../orchestration/adapters/types';
import type { ChatTurn } from './types';

export type ReplyPage = NonNullable<ChatTurn['replyPage']>;

/**
 * The adapter's view of the page at the moment the engine judged the reply
 * finished. `stableSince` is when the engine first saw this reply text, so
 * the adapter's completion rule (same text for `quietMs`, page quiet) agrees
 * with the engine's.
 */
export function noteReplyPage(ins: ChatInspection, expectedUrl: string, baseline: NonNullable<ChatTurn['baseline']>, stableSince: number, now: number, quietMs: number): ReplyPage {
  const text = ins.lastAssistantText;
  const c = chatgptAdapter.classify(ins, { url: expectedUrl }, { baseline, now, quietMs, poll: { hash: promptFingerprint(text), since: stableSince, length: text.length } });
  return {
    url: ins.url,
    lastUserText: ins.lastUserText,
    state: c.state,
    evidence: c.evidence,
    ...(c.manualFallback && { manual: c.manualFallback }),
  };
}

/**
 * Item 25: why the coordinator's reply on the page looks cut off (an open
 * code block or envelope, or ChatGPT's "Continue generating"), as the
 * owner-facing hold message; undefined when it does not. The engine waits a
 * bounded time for the reply to finish, then holds the turn for the owner:
 * no correction is typed and nothing partial is parsed.
 */
export function coordinatorReplyCutOff(ins: ChatInspection): string | undefined {
  const why = detectCutOffReply(ins);
  return why && `${CUT_OFF_INSTRUCTIONS} (Seen: ${why}.)`;
}

export type WaveReadResult =
  | EnvelopeResult
  /** The page was not showing a finished reply: the owner must look; no correction is asked. */
  | { kind: 'page'; state: AdapterState; error: string; warnings: string[] };

/**
 * Reads a coordinator reply as a v2 wave. Turns replied before #32 have no
 * recorded page and get the bounded extraction alone.
 */
export function readWaveReply(turn: Pick<ChatTurn, 'reply' | 'replyPage'>, expectedUrl: string, ctx: EnvelopeContext): WaveReadResult {
  const reply = turn.reply ?? '';
  const page = turn.replyPage;
  // A cut-off reply is handed to the owner, never corrected or partly parsed (item 25).
  // An oversized reply is refused by size first (extractAssignments), never scanned.
  const cut = reply.length <= MAX_COORDINATOR_REPLY_CHARS ? detectCutOffReply({ lastAssistantText: reply }) : undefined;
  if (cut) return { kind: 'page', state: 'generating', error: `The coordinator's reply was cut off (${cut}). Nothing was read or dispatched. ${CUT_OFF_INSTRUCTIONS}`, warnings: [] };
  if (!page) return extractAssignments(reply, ctx);
  if (page.state !== 'complete' && page.state !== 'wrong_conversation') {
    return { kind: 'page', state: page.state, error: `The coordinator page was not showing a finished reply (${page.evidence}). Nothing was read or dispatched.${page.manual ? ` ${page.manual}` : ''}`, warnings: [] };
  }
  const ins: ChatInspection = {
    url: page.url,
    title: '',
    composer: { found: true, length: 0 },
    canSend: false,
    generating: false,
    userCount: 0,
    assistantCount: 0,
    lastUserText: page.lastUserText,
    markers: [],
    lastAssistantText: reply,
    quietMs: 0,
  };
  const c: Classification = page.state === 'complete' ? { state: 'complete', evidence: page.evidence, reply } : { state: page.state, evidence: page.evidence };
  return readCoordinatorReply(ins, { url: expectedUrl }, c, ctx);
}
