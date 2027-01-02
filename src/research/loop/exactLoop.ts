/**
 * Exact mode: the P0 "Exact Continuous Research Loop" (owner clarification,
 * 2026-12-19). ChatGPT is the research coordinator; BrowserAgent is not.
 *
 *   1–2   open the project's sessions and the configured coordinator
 *         (session check, ./ResearchLoopEngine.ts checkSessions);
 *   3     first wave: read the coordinator's latest FINISHED reply, typing
 *         nothing (an `adopt` turn); later waves: the reply after our "Next";
 *   4–6   extract every prompt and its researcher, byte-for-byte
 *         (./exactExtract.ts);
 *   7     record every assignment and its research turn (the durable queue)
 *         before anything is typed;
 *   8–15  type the prompts one after another — Perplexity 01…N, then
 *         Gemini 01…N — each through the dispatch ledger: write-ahead, typed
 *         text verified in the composer, Send exactly once, then the
 *         submitted user message checked against the prompt;
 *   16–17 monitor each researcher on its own (completion, provider
 *         confirmations and stopped replies hold for the owner: replyHold);
 *   18    find each delivery by read-only Drive search (./exactDelivery.ts);
 *   19    check the Master Register, when one is configured (read-only);
 *   20–24 only then type exactly "Next" into the coordinator, wait for its
 *         next finished reply and start again.
 *
 * What the extension types in exact mode, and nothing else: each coordinator
 * prompt (exactly), and "Next" (exactly). An explicitly approved pool
 * launch can prepare the coordinator once, before its first wave. Otherwise
 * never the setup message, briefing,
 * nonce, prompt wrapper, correction, receipts message, publication follow-up
 * or rollover handoff: where the structured protocol would type one of those,
 * exact mode pauses for the owner instead.
 *
 * Dispatch modes (types.ts EXACT_DISPATCH_MODES, owner decision 2026-12-19):
 * `sequential` (default), `prefetch` and `rolling`. They change only WHEN a
 * recorded prompt is handed to the typing step, never what is typed and never
 * a gate: one Send at a time, each checked in its conversation after Send;
 * nothing of the next wave is dispatched before every assignment of the wave
 * is verified in Drive and the register check passes; a paused researcher's
 * prompt waits (and so does its wave); an unmappable prompt holds only its
 * own assignment. Saved prefetch settings use sequential dispatch. Previously
 * recorded prefetch turns or replies remain recoverable after the gates pass.
 *
 * Duplicate-submission safety: once shared capacity and the conversation
 * lease are available, before the prompt is handed to the typing step, a
 * write-ahead record (`LoopExactAssignment.send`) is persisted on its
 * assignment. A record that says the prompt may already have been sent stops
 * it from being typed again: the page is read, and unless it shows the prompt
 * as sent, the assignment waits for the owner (`send_unconfirmed`).
 *
 * Coordinator rollover in exact mode (ResearchLoopEngine rolloverBegin and
 * after): after the owner's approval, the owner's saved master prompt
 * (`LoopConfig.exactMasterPrompt`) is pasted verbatim into the new coordinator
 * conversation; without one the loop pauses and says so. The wave after a
 * rollover reads the new coordinator's latest finished reply (`afterRollover`).
 *
 * The engine calls into this module through a few marked hooks and gives it
 * the `ExactHost` capabilities below.
 */
import { driveAccessDiagnostic } from './driveAccessDiagnostic';
import { nextReadOutage, temporaryReadFailure } from './readOutage';
import type { ChatDriver } from './ChatDriver';
import type { LoopRepository } from './LoopRepository';
import { acknowledge, normalizePostedText, postedFingerprint, previousUserMatches, promptFingerprint, recordAttempt } from './dispatch';
import { parseDriveFileId, sameConversation } from './identity';
import { NEXT_MESSAGE } from './protocol';
import { launchIntentProblem, fullWaveProblem } from './poolLaunch';
import { sessionHeld } from './sessionAttention';
import { dispatchOrder, extractExactPrompts, type ExactRosterEntry } from './exactExtract';
import { attributeDeliveries, baselineFolders, exactFolderScopeProblem, checkOwnerPick, deliveryIdFromPrompt, type ExactDeliveryScope, type ExactOutstanding } from './exactDelivery';
import { baselineFolder, type DriveReadPort } from '../orchestration/deliveryReceipt';
import { INTEGRATED_STATUSES, REGISTER_MAX_ROWS, type SheetsReadPort } from '../orchestration/registerGate';
import type { RegistryProject } from '../orchestration/registry';
import { ownerPickSettlesIntent, recoverExactDelivery, type RecoveryPorts } from './recoveryPublisher';
import { AgentError, toActionError } from '../../shared/types/results';
import type { ChatInspection } from '../../shared/types/messages';
import { BUILD_INFO } from '../../shared/buildInfo';
import {
  SESSION_LABEL,
  SESSION_PLATFORM,
  type ChatTurn,
  type ExactDispatchMode,
  type ExactPrefetch,
  type LoopAgent,
  type LoopAssignment,
  type LoopEventLevel,
  type LoopProject,
  type LoopProjectDetail,
  type LoopRound,
  type LoopSessionKey,
  type TurnKind,
} from './types';

/** What the engine lends this module (its own private steps, unchanged). */
export interface ExactHost {
  repo: LoopRepository;
  chat: ChatDriver;
  now(): number;
  newId(): string;
  replyQuietMs: number;
  /** Pause between page reads while a freshly loaded conversation renders (default: a real timer). */
  wait?: (ms: number) => Promise<void>;
  verifyIntervalMs: number;
  verifyMaxIntervalMs: number;
  newTurn(p: LoopProject, session: LoopSessionKey, kind: TurnKind, text: string, o: { roundId?: string; assignmentId?: string; noMarker?: boolean; researcherId?: string }): Promise<ChatTurn>;
  stepTurn(p: LoopProject, turn: ChatTurn, beforeTyping?: () => Promise<boolean>): Promise<void>;
  finishDispatch?(p: LoopProject, turns: readonly ChatTurn[]): Promise<void>;
  syncAssignment(turn: ChatTurn, a: LoopAssignment): Promise<void>;
  coordinatorProblem(p: LoopProject, turn: ChatTurn): Promise<void>;
  afterRound(p: LoopProject): Promise<void>;
  event(p: LoopProject, level: LoopEventLevel, message: string, extra?: { session?: LoopSessionKey; roundId?: string; assignmentId?: string }): Promise<void>;
  block(p: LoopProject, reason: string): Promise<void>;
  /** Temporary Google read failures wait and are read again; anything else asks the owner (./readOutage.ts). */
  waitOrBlock(p: LoopProject, reason: string, temporary: boolean): Promise<void>;
  readWaiting(p: LoopProject): boolean;
  readAnswered(p: LoopProject): Promise<void>;
  save(p: LoopProject): Promise<void>;
  notify?(p: LoopProject, message: string): void;
  /** The linked researcher pool, when there is one. */
  pool(p: LoopProject): Promise<RegistryProject | undefined>;
  /** Read-only Drive for the loop (the pool's port for linked loops). */
  drive(p: LoopProject): DriveReadPort | undefined;
  /** The opt-in recovery writer (#326); undefined when it is off, or the loop is paused or stopping. */
  recovery?(p: LoopProject, scope: ExactDeliveryScope): Promise<RecoveryPorts | undefined>;
  sheets(p: LoopProject): SheetsReadPort | undefined;
  /** The project's local verification profile after checking its account binding. */
  deliveryScope(p: LoopProject): Promise<Omit<ExactDeliveryScope, 'rootFolderId'>>;
  /** Drive files already counted for an assignment, in this and every other loop. */
  claimed(p: LoopProject, exceptRoundId?: string): Promise<Set<string>>;
  /** Why nothing may go to the coordinator now (rollover in progress), or undefined. */
  coordinatorHold(p: LoopProject): Promise<string | undefined>;
}

export type ExactOwnerAction =
  /** Hold `mapping`: dispatch the prompt, unchanged, to this researcher. */
  | { kind: 'assign'; researcherId: string }
  /** Hold `mapping`: never dispatch this prompt. */
  | { kind: 'skip' }
  /** Hold `submitted_mismatch`: the owner checked the conversation, the prompt is there as written. */
  | { kind: 'accept_submitted' }
  /** Retry reading a held submission without repeating the send. */
  | { kind: 'recheck_submission' }
  /** Hold `attribution`, a missing document, or a verified one that no longer passes (`documentProblem`): this Drive document is the delivery; it is still checked in Drive. */
  | { kind: 'pick'; fileId: string }
  /** Hold `send_unconfirmed`: the owner checked the conversation, the prompt IS there (it is never typed again). */
  | { kind: 'confirm_sent' }
  /** Hold `send_unconfirmed`: the owner checked the conversation, the prompt is NOT there; it may be typed (once). */
  | { kind: 'confirm_not_sent' };

const IN_FLIGHT = new Set(['pending', 'submitting']);
const PAUSED_TAIL = '. Nothing is skipped: enable it to continue.';
/** Turn states after which the prompt is (or may be) in the conversation. */
const SENT_STATES = new Set(['submitted', 'replied', 'timed_out']);
/** Write-ahead states that say the prompt may already have been sent. */
const MAY_BE_SENT = new Set(['intent', 'unknown', 'sent']);

/** The loop's dispatch mode (absent: `sequential`). */
export const dispatchModeOf = (p: Pick<LoopProject, 'config'>): ExactDispatchMode => p.config.dispatchMode ?? 'sequential';

/** Whether a person decided about this turn's send after `since` (said it was not sent, or asked to send it again). */
function ownerCleared(turn: Pick<ChatTurn, 'attemptLog'> | undefined, since: number): boolean {
  return !!turn?.attemptLog?.some((x) => x.at >= since && (x.outcome === 'user_not_sent' || x.outcome === 'user_resend'));
}

/**
 * The submitted message check (step 12): the conversation's newest user
 * message must equal the prompt after normalizing editor whitespace. Use the
 * fingerprint of the full message, not the bounded display preview. A legacy
 * content script without this proof can only certify an untruncated preview.
 */
export function submittedMatches(lastUserText: string, prompt: string, fingerprint?: string): boolean {
  const want = normalizePostedText(prompt);
  if (!want) return false;
  if (fingerprint !== undefined) return fingerprint === postedFingerprint(prompt);
  return lastUserText.length < 500 && want.length < 500 && normalizePostedText(lastUserText) === want;
}

/** How long the first read of the coordinator waits for a freshly loaded page to render its messages. */
export const EXACT_PAGE_SETTLE = { attempts: 10, intervalMs: 500 } as const;
const defaultWait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Only fixed, validated values may cross the diagnostic display boundary. */
function coordinatorReadQA(ins: ChatInspection | undefined, reads: number, identity: 'match' | 'mismatch' | 'unknown'): string {
  const d = ins?.readDiagnostic;
  const n = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(Math.min(value, 9_999)) : '?';
  const commit = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) ? value.slice(0, 7) : 'unknown';
  const ready = d?.ready === 'loading' || d?.ready === 'interactive' || d?.ready === 'complete' ? d.ready : 'unknown';
  const visibility = d?.visibility === 'visible' || d?.visibility === 'hidden' ? d.visibility : 'unknown';
  const blocker = ins?.blocker?.kind;
  const blocked = blocker === 'login' || blocker === 'captcha' || blocker === 'error' || blocker === 'rate_limit' ? blocker : 'none';
  // Never serialize ins, its URL, title, block text, provider errors or unknown fields.
  const semantic = d?.semanticState && ['not_applicable', 'no_landmark', 'no_controls', 'ambiguous', 'recognized'].includes(d.semanticState) ? d.semanticState : '?';
  return `Read QA: identity=${identity}; reads=${n(reads)}; page=${ready}/${visibility}; worker=${commit(BUILD_INFO.commit)}; content=${commit(d?.buildCommit)}; composer=${ins?.composer?.found === true ? 'yes' : ins?.composer?.found === false ? 'no' : '?'}; blocker=${blocked}; messages(user/assistant)=${n(ins?.userCount)}/${n(ins?.assistantCount)}; legacy=${n(d?.legacyUser)}/${n(d?.legacyAssistant)}; alternate=${n(d?.alternateUser)}/${n(d?.alternateAssistant)}; main/role-main=${n(d?.main)}/${n(d?.roleMain)}; articles=${n(d?.articles)}; turn-wrappers=${n(d?.conversationTurns)}; markdown=${n(d?.markdown)}; pre=${n(d?.pre)}; extracted-blocks=${n(ins?.codeBlocks?.length ?? (ins ? 0 : undefined))}; frames=${n(d?.frames)}; semantic=${semantic}; semantic-anchors(user/assistant)=${n(d?.semanticUserAnchors)}/${n(d?.semanticAssistantAnchors)}; speaker-labels=${n(d?.speakerLabels)}; copy-controls=${n(d?.copyControls)}; response-actions=${n(d?.responseActions)}; code-containers=${n(d?.codeContainers)}.`;
}

const replyReadable = (ins: ChatInspection): boolean => !!ins.lastAssistantText.trim() || !!ins.codeBlocks?.some((b) => b.text.trim());
const replyNeedsHydration = (ins: ChatInspection): boolean => !ins.assistantCount || (!replyReadable(ins) && ins.userCount <= ins.assistantCount);

export class ExactLoop {
  constructor(private readonly h: ExactHost) {}

  /* ---------------------------- roster ---------------------------- */

  /** Researchers the coordinator can address: the pool's (by provider, in pool order), or the loop's two agents. */
  async roster(p: LoopProject): Promise<ExactRosterEntry[]> {
    const rp = p.orchestration ? await this.h.pool(p) : undefined;
    if (rp) {
      const n = { perplexity: 0, gemini: 0 };
      return rp.researchers.map((r) => ({ id: r.id, provider: r.provider, ordinal: ++n[r.provider], label: r.label, required: r.required, usable: r.enabled && !!r.conversationUrl }));
    }
    return (['perplexity', 'gemini'] as const).map((a) => ({ id: a, provider: a, ordinal: 1, label: SESSION_LABEL[a], usable: p.config.agents[a].enabled && !!p.config.agents[a].url }));
  }

  async scope(p: LoopProject): Promise<ExactDeliveryScope | undefined> {
    const root = p.orchestration ? (await this.h.pool(p))?.drive.folderId : p.config.driveFolderId;
    if (!root) return undefined;
    return { rootFolderId: root, ...(await this.h.deliveryScope(p)) };
  }

  /* ---------------------------- steps 3 and 21: the coordinator ---------------------------- */

  /**
   * Starts a wave. The project's first exact wave reads the coordinator's
   * latest finished reply (nothing typed); so does the first wave after a
   * coordinator rollover (the new coordinator's reply to the master prompt).
   * Prefetch mode: "Next" was already typed during the previous wave; its
   * reply, held locally, becomes this wave (or, not held yet, that message is
   * read as this wave's), and "Next" is not typed again. Otherwise exactly
   * "Next" is typed.
   */
  async newRound(p: LoopProject): Promise<void> {
    const detail = (await this.h.repo.detail(p.id))!;
    const rp = p.orchestration ? await this.h.pool(p) : undefined;
    const launchProblem = launchIntentProblem(p, rp);
    if (launchProblem) return this.h.block(p, launchProblem);
    if (rp && !sameConversation(rp.coordinator.active.conversationUrl, p.config.coordinatorUrl)) {
      p.config.coordinatorUrl = rp.coordinator.active.conversationUrl;
      await this.h.event(p, 'warning', `The coordinator is now generation ${rp.coordinator.active.generation}; the loop follows the active coordinator conversation.`, { session: 'coordinator' });
    }
    const last = detail.rounds.filter((r) => r.exact).sort((a, b) => a.seq - b.seq).at(-1);
    // An approved import survives preflight and a worker restart. Reuse a rejected first round only.
    const imported = p.exactPoolLaunch?.pendingReply;
    if (imported !== undefined) {
      if (detail.assignments.length || detail.rounds.length > 1 || (last && (last.seq !== 1 ||
          !['rejected', 'requesting'].includes(last.state) || last.exact?.recordedAt)))
        return this.h.block(p, 'The wave changed before import. Review existing work.');
      const round: LoopRound = last ?? { id: this.h.newId(), projectId: p.id, seq: 1, state: 'requesting',
        turnIds: [], warnings: [], startedAt: this.h.now(), exact: { source: 'import' } };
      if (last?.state === 'requesting') {
        const saved = await this.h.repo.getTurn(last.turnIds.at(-1)!);
        if (last.exact?.source !== 'import' || !saved || saved.kind !== 'adopt' || saved.state !== 'replied' || saved.reply !== imported)
          return this.h.block(p, 'The saved reply changed. Review the first wave.');
      } else {
        const turn = await this.h.newTurn(p, 'coordinator', 'adopt', '', { roundId: round.id, noMarker: true });
        turn.state = 'replied';
        turn.reply = imported;
        turn.repliedAt = turn.updatedAt = this.h.now();
        // No fabricated browser observations, message counts or Send acknowledgement.
        await this.h.repo.putTurn(turn);
        round.turnIds.push(turn.id);
        round.exact = { source: 'import' };
        round.state = 'requesting';
        delete round.error;
        await this.h.repo.putRound(round);
      }
      delete p.exactPoolLaunch!.pendingReply;
      p.currentRoundId = round.id;
      p.phase = 'requesting_next';
      p.corrections = 0;
      await this.h.event(p, 'info', 'Using the owner-imported coordinator reply. No coordinator message sent.', { roundId: round.id });
      return;
    }
    // A saved requesting round survives a worker interruption before the project save.
    if (p.exactPoolLaunch && !p.currentRoundId && last?.seq === 1 && last.state === 'requesting') {
      p.currentRoundId = last.id;
      p.phase = 'requesting_next';
      p.corrections = 0;
      return;
    }
    const briefing = !last ? p.exactPoolLaunch?.briefing : undefined;
    const lastTurn = last ? detail.turns.find((t) => t.id === last.turnIds.at(-1)) : undefined;
    // EXACT ROLLOVER: the last wave was read from another coordinator conversation.
    const rolled = !!lastTurn && !sameConversation(lastTurn.url, p.config.coordinatorUrl);
    // Prefetch: whatever the mode is now, a "Next" typed early for the last wave is never typed again.
    if (last && rolled) await this.discardPrefetch(p, last, 'the coordinator conversation changed before it was used');
    const lx = last?.exact;
    const pf = lx?.prefetch && !lx.prefetch.usedByRoundId && sameConversation(lx.prefetch.url, p.config.coordinatorUrl) ? lx.prefetch : undefined;
    const early = lx?.prefetchNext && !lx.prefetchNext.usedByRoundId && !lx.prefetchDiscarded ? lx.prefetchNext : undefined;
    const earlyTurn = early && !pf ? await this.h.repo.getTurn(early.turnId) : undefined;
    const reuse = earlyTurn?.projectId === p.id && earlyTurn.session === 'coordinator' &&
      earlyTurn.kind === 'next' && sameConversation(earlyTurn.url, p.config.coordinatorUrl) ? earlyTurn : undefined;
    const source: NonNullable<LoopRound['exact']>['source'] = !last ? (briefing ? 'next' : 'latest') : pf ? 'prefetch' : rolled ? 'rollover' : 'next';
    if (source === 'next' && early && !reuse) {
      return this.h.block(p, '[COORDINATOR_PREFETCH_UNBOUND] The saved early Next could not be tied to this coordinator. Check the existing conversation and use an approved coordinator rollover to recover. Nothing was sent.');
    }
    const round: LoopRound = { id: this.h.newId(), projectId: p.id, seq: detail.rounds.length + 1, state: 'requesting', turnIds: [], warnings: [], startedAt: this.h.now(), exact: { source } };
    const turn =
      source === 'prefetch'
        ? await this.prefetchedTurn(p, round.id, pf!)
        : source === 'next' && reuse
          ? await this.adoptEarlyNext(reuse, round.id)
          : source === 'next' && !early
            ? await this.h.newTurn(p, 'coordinator', 'next', briefing ?? NEXT_MESSAGE, { roundId: round.id, noMarker: true })
            : await this.adoptTurn(p, round.id, source === 'rollover');
    if (!turn) return;
    if (last?.exact && (pf || early)) {
      if (pf) pf.usedByRoundId = round.id;
      if (early) early.usedByRoundId = round.id;
      await this.h.repo.putRound(last);
    }
    round.turnIds.push(turn.id);
    await this.h.repo.putRound(round);
    p.currentRoundId = round.id;
    p.phase = 'requesting_next';
    p.corrections = 0;
    const said = {
      latest: 'Reading the coordinator\'s latest finished reply (nothing is typed).',
      rollover: 'Reading the new coordinator\'s latest finished reply after the rollover (nothing is typed).',
      prefetch: `Wave ${last?.seq ?? '?'} is verified: dispatching the coordinator's reply to the "${NEXT_MESSAGE}" sent early (prefetch), held locally until now. "${NEXT_MESSAGE}" is not typed again.`,
      next: reuse
        ? `Wave ${last?.seq ?? '?'} is verified: reading the coordinator's reply to the "${NEXT_MESSAGE}" sent early (prefetch). "${NEXT_MESSAGE}" is not typed again.`
        : `Requesting the next prompts from ChatGPT ("${NEXT_MESSAGE}").`,
    }[source];
    await this.h.event(p, 'info', briefing ? 'Requesting the first wave of prompts using the approved coordinator preparation.' : said, { session: 'coordinator', roundId: round.id });
  }

  /** Prefetch mode: the "Next" typed early, not answered (or not extracted) yet, becomes this wave's coordinator message. Nothing is typed. */
  private async adoptEarlyNext(turn: ChatTurn, roundId: string): Promise<ChatTurn> {
    turn.roundId = roundId;
    turn.updatedAt = this.h.now();
    await this.h.repo.putTurn(turn);
    return turn;
  }

  /** Prefetch mode: a coordinator turn that types nothing and already holds the reply to the early "Next", held locally. */
  private async prefetchedTurn(p: LoopProject, roundId: string, pf: ExactPrefetch): Promise<ChatTurn> {
    const turn = await this.h.newTurn(p, 'coordinator', 'adopt', '', { roundId, noMarker: true });
    const now = this.h.now();
    turn.state = 'replied';
    turn.baseline = { userCount: pf.counts.userCount, assistantCount: pf.counts.assistantCount - 1 };
    turn.submittedAt = now;
    turn.repliedAt = now;
    turn.reply = pf.reply;
    if (pf.blocks?.length) turn.replyBlocks = pf.blocks;
    turn.replyPage = { url: pf.url, lastUserText: '', state: 'complete', evidence: `reply to the early "${NEXT_MESSAGE}" (prefetch), read as a finished, stable reply at ${new Date(pf.at).toISOString()}` };
    turn.updatedAt = now;
    await this.h.repo.putTurn(turn);
    return turn;
  }

  /**
   * A turn that types nothing: created `submitted`, with a baseline one reply
   * short of the page, so the engine's completion rule reads the latest
   * finished reply (or waits for the one being written).
   */
  private async adoptTurn(p: LoopProject, roundId: string, fromRollover = false): Promise<ChatTurn | undefined> {
    let ins: ChatInspection | undefined;
    let reads = 0;
    const expected = p.config.coordinatorUrl;
    try {
      const tabId = await this.h.chat.open(expected, p.tabs.coordinator);
      p.tabs.coordinator = tabId;
      const read = async () => {
        reads += 1;
        return this.h.chat.inspect(tabId, 'chatgpt');
      };
      ins = await read();
      // A reused SPA tab may not have hydrated the reply body yet even if
      // the turn wrapper exists. Re-read the same tab, never navigate or type.
      // A blocker or identity drift stops this retry at once.
      for (let i = 0; i < EXACT_PAGE_SETTLE.attempts && sameConversation(ins.url, expected) && !ins.blocker && !ins.generating && replyNeedsHydration(ins); i++) {
        await (this.h.wait ?? defaultWait)(EXACT_PAGE_SETTLE.intervalMs);
        ins = await read();
      }
    } catch (e) {
      // Provider/Chrome error text may include an account, URL or page data.
      const code = e instanceof AgentError && ['PERMISSION_REQUIRED', 'CONTENT_SCRIPT_UNAVAILABLE', 'POLICY_BLOCKED', 'INVALID_STATE', 'TIMEOUT', 'STALE_REF'].includes(e.code) ? e.code : 'browser_error';
      await this.h.block(p, `The coordinator conversation could not be read (${code}). Nothing was typed. ${coordinatorReadQA(ins, reads, ins ? (sameConversation(ins.url, expected) ? 'match' : 'mismatch') : 'unknown')}`);
      return undefined;
    }
    const identity = sameConversation(ins.url, expected);
    if (!identity) {
      await this.h.block(p, `The coordinator page does not match the saved conversation. Open the saved coordinator conversation and start again. Nothing was typed. ${coordinatorReadQA(ins, reads, 'mismatch')}`);
      return undefined;
    }
    if (ins.blocker) {
      await this.h.block(p, `The coordinator page has a sign-in, verification, or provider error. Resolve it in the saved conversation, then resume. Nothing was typed. ${coordinatorReadQA(ins, reads, 'match')}`);
      return undefined;
    }
    if (fromRollover && (!p.config.exactMasterPrompt ||
        !submittedMatches(ins.lastUserText, p.config.exactMasterPrompt, ins.lastUserFingerprint))) {
      await this.h.block(p, '[COORDINATOR_ROLLOVER_REPLY_UNBOUND] The latest reply in the replacement chat could not be tied to the approved master prompt. Check the replacement conversation before resuming. Nothing was sent.');
      return undefined;
    }
    if (!ins.generating && replyNeedsHydration(ins)) {
      const why = ins.assistantCount
        ? 'A coordinator reply turn was detected but its body is not readable.'
        : ins.readDiagnostic?.semanticState === 'ambiguous'
          ? 'BrowserAgent could not identify the latest assistant reply from the conversation controls.'
          : 'BrowserAgent could not read a coordinator reply.';
      await this.h.block(p, `${why} If the reply is finished, do not resend it. Use “Import coordinator reply” if available. Otherwise check the coordinator conversation. Nothing was typed. ${coordinatorReadQA(ins, reads, 'match')}`);
      return undefined;
    }
    const pendingReply = ins.generating || ins.userCount > ins.assistantCount;
    // ChatGPT can already count the active assistant bubble while its body
    // streams. It completes in place with no new assistant element.
    const activeReplyCounted = ins.generating && ins.userCount > 0 && ins.userCount === ins.assistantCount;
    const turn = await this.h.newTurn(p, 'coordinator', 'adopt', '', { roundId, noMarker: true });
    turn.state = 'submitted';
    turn.baseline = {
      userCount: ins.userCount,
      assistantCount: pendingReply && !activeReplyCounted ? ins.assistantCount : Math.max(0, ins.assistantCount - 1),
      ...(ins.lastUserFingerprint && { adoptedUserFingerprint: ins.lastUserFingerprint }),
    };
    turn.submittedAt = this.h.now();
    turn.deadline = this.h.now() + p.config.coordinatorTimeoutMs;
    turn.updatedAt = this.h.now();
    await this.h.repo.putTurn(turn);
    return turn;
  }

  /**
   * Again after an unusable reply: reads the coordinator's latest finished reply again (the owner fixed it there). Types nothing.
   * `ownerAsked`: an earlier reply of this round was read from this same conversation and the owner then asked for its latest
   * one. Their correction is now the latest prompt, so a replacement chat is no longer required to end with the master prompt.
   */
  async rereadLatest(p: LoopProject, round: LoopRound, ownerAsked = false): Promise<boolean> {
    const turn = await this.adoptTurn(p, round.id, round.exact?.source === 'rollover' && !ownerAsked);
    if (!turn) return false;
    round.turnIds.push(turn.id);
    round.state = 'requesting';
    delete round.error;
    await this.h.repo.putRound(round);
    return true;
  }

  /** Steps 3–7: the coordinator's reply, extracted and recorded before anything is typed. */
  async stepCoordinator(p: LoopProject, round: LoopRound): Promise<void> {
    const launchProblem = launchIntentProblem(p, p.exactPoolLaunch ? await this.h.pool(p) : undefined);
    if (launchProblem) return this.h.block(p, launchProblem);
    const turn = await this.h.repo.getTurn(round.turnIds.at(-1)!);
    if (!turn) return this.h.block(p, 'The coordinator message is missing.');
    if (round.exact?.source === 'rollover' && !sameConversation(turn.url, p.config.coordinatorUrl)) {
      await this.rereadLatest(p, round);
      return;
    }
    if ((turn.kind === 'next' && turn.state === 'pending') || (round.exact?.source === 'prefetch' && !round.exact.recordedAt)) {
      // Never premature: every earlier assignment resolved, and nothing holds the coordinator.
      const detail = (await this.h.repo.detail(p.id))!;
      const open = detail.assignments.filter((a) => a.roundId !== round.id && !resolved(a));
      if (open.length) return this.h.block(p, `"${NEXT_MESSAGE}" was not sent: ${open.length} earlier assignment(s) are not finished and verified.`);
      const hold = await this.h.coordinatorHold(p);
      if (hold) return this.h.block(p, hold);
      const previous = detail.rounds.filter((r) => r.exact && r.seq < round.seq).sort((a, b) => b.seq - a.seq)[0];
      if (previous?.exact) {
        if (this.h.readWaiting(p)) return;
        const unanswered = new Set<string>();
        const problems = await this.deliveryProblems(p, detail, previous, unanswered);
        previous.exact.register = { at: this.h.now(), ok: !problems.length, problems };
        await this.h.repo.putRound(previous);
        if (problems.length) return this.h.waitOrBlock(p, this.gateMessage(previous, problems), problems.every((x) => unanswered.has(x)));
        await this.h.readAnswered(p);
      }
    }
    await this.h.stepTurn(p, turn);
    if (turn.state === 'blocked' || turn.state === 'uncertain' || turn.state === 'failed' || turn.state === 'timed_out') return this.h.coordinatorProblem(p, turn);
    if (turn.state !== 'replied' || turn.error) return;
    const changed = launchIntentProblem(p, p.exactPoolLaunch ? await this.h.pool(p) : undefined);
    if (changed) return this.h.block(p, changed);
    if (round.exact?.recordedAt) return this.toResearch(p, round);

    const reply = turn.reply ?? '';
    const refuse = async (error: string) => {
      turn.error = error;
      turn.updatedAt = this.h.now();
      await this.h.repo.putTurn(turn);
      round.state = 'rejected';
      round.error = error;
      await this.h.repo.putRound(round);
      await this.h.event(p, 'warning', error, { session: 'coordinator', roundId: round.id });
      // Exact mode never types a correction: the owner looks at the reply in ChatGPT.
      return this.h.block(p, `${error} ${p.exactPoolLaunch ? 'Nothing was dispatched to researchers.' : 'Nothing was dispatched and nothing was typed.'} Fix it in the ChatGPT conversation if needed, then use "Ask coordinator again" to read its latest reply again.`);
    };
    const page = turn.replyPage;
    if (page && page.state !== 'complete') return refuse(`The coordinator page was not showing a finished reply (${page.evidence}).${page.manual ? ` ${page.manual}` : ''}`);
    const fp = promptFingerprint(reply);
    const detail = (await this.h.repo.detail(p.id))!;
    if (detail.rounds.some((r) => r.id !== round.id && r.exact?.replyFingerprint === fp)) return refuse('This coordinator reply was already dispatched in an earlier wave; it is not dispatched twice.');
    const roster = await this.roster(p);
    const ex = extractExactPrompts({ text: reply, ...(turn.replyBlocks?.length && { blocks: turn.replyBlocks }), ...(p.orchestration && { projectId: p.orchestration.registryProjectId }) }, roster);
    if (ex.error || !ex.prompts.length) return refuse(`Coordinator reply: ${ex.error ?? 'no research prompt was found.'}`);
    const finished = new Set(detail.rounds.filter(r => r.id !== round.id && r.state === 'completed').map(r => r.id));
    const earlier = new Map<string, Map<string, string>>();
    for (const assignment of detail.assignments) {
      const id = assignment.exact?.researcherId;
      if (!id || !assignment.exact?.submitVerified || !finished.has(assignment.roundId)) continue;
      let wave = earlier.get(assignment.roundId);
      if (!wave) earlier.set(assignment.roundId, wave = new Map());
      wave.set(id, assignment.prompt);
    }
    if ([...earlier.values()].some(wave => wave.size === ex.prompts.length && ex.prompts.every(prompt =>
      !prompt.problem && !!prompt.researcherId && wave.get(prompt.researcherId) === prompt.text))) {
      return refuse('[COORDINATOR_DUPLICATE_WAVE] The coordinator repeated the same assignments as a completed wave. Review the latest reply before dispatch.');
    }

    if (p.exactPoolLaunch) {
      const problem = fullWaveProblem(ex, p.exactPoolLaunch.requiredIds, roster.filter((r) => r.usable).map((r) => r.id));
      if (problem) return refuse(problem);
    }

    // Drive before dispatch: a document that already existed never counts as a delivery.
    const scope = await this.scope(p);
    const port = this.h.drive(p);
    if (!scope) return this.h.block(p, 'Exact mode needs the project\'s Google Drive research folder to verify deliveries. Nothing was dispatched.');
    if (!port) return this.h.block(p, 'Exact mode needs read-only Google Drive access to verify deliveries. Connect Google Drive, then resume. Nothing was dispatched.');
    const ex0 = round.exact ?? { source: 'next' as const };
    if (!ex0.baseline) {
      if (this.h.readWaiting(p)) return;
      try {
        const problem = await exactFolderScopeProblem(port, scope);
        if (problem) return this.h.block(p, `Google Drive: ${problem} Nothing was dispatched.`);
      } catch (e) {
        const error = toActionError(e);
        const diagnostic = driveAccessDiagnostic(error.code, error.details, 'The Google Drive submission folder metadata');
        return this.h.waitOrBlock(p, `Google Drive: ${diagnostic.message} Nothing was dispatched.`, temporaryReadFailure(error));
      }
      const b = await baselineFolder(port, baselineFolders(scope), this.h.now(), { excludedFolders: scope.excludedFolders });
      if (!b.ok) return this.h.waitOrBlock(p, `Google Drive: ${b.message} Nothing was dispatched.`, !!b.temporary);
      if (b.baseline.truncated) return this.h.block(p, 'Google Drive: the pre-dispatch folder listing is incomplete. Nothing was dispatched.');
      await this.h.readAnswered(p);
      ex0.baseline = b.baseline;
    }
    round.exact = { ...ex0, replyFingerprint: fp, format: ex.format, warnings: ex.warnings };
    round.coordinatorReply = reply;
    round.warnings = ex.warnings;
    round.researchId = `W${round.seq}`;
    round.round = round.seq;
    round.state = 'dispatching';
    delete round.error;
    await this.h.repo.putRound(round);

    // Step 7, the durable queue: every assignment and its exact research turn, recorded before anything is typed.
    const known = new Set(detail.assignments.filter((a) => a.roundId === round.id && a.exact).map((a) => a.exact!.index));
    let order = 0;
    for (const x of dispatchOrder(ex.prompts, roster)) {
      const pos = order++;
      if (known.has(x.index)) continue;
      const r = x.researcherId ? roster.find((y) => y.id === x.researcherId) : undefined;
      const agent: LoopAgent = r?.provider ?? (/gemini/i.test(x.identifier ?? '') ? 'gemini' : 'perplexity');
      const a: LoopAssignment = {
        id: this.h.newId(),
        projectId: p.id,
        roundId: round.id,
        agent,
        order: pos,
        researchId: round.researchId,
        round: round.seq,
        objective: x.identifier ?? '',
        prompt: x.text,
        deliverables: [],
        driveFolderId: '',
        expectedFile: '',
        completionRequirements: [],
        idempotencyKey: `${p.id}:${round.id}:exact:${x.index}`,
        status: x.problem ? 'manual_intervention' : 'prompt_prepared',
        turnIds: [],
        verification: { attempts: 0 },
        exact: { index: x.index, source: x.source, ...(x.identifier && { identifier: x.identifier }), ...(r && !x.problem && { researcherId: r.id, researcherLabel: r.label }) },
        ...(x.problem && { error: x.problem }),
        createdAt: this.h.now(),
        updatedAt: this.h.now(),
      };
      if (x.problem) a.exact!.hold = { kind: 'mapping', reason: x.problem, at: this.h.now() };
      else await this.queueTurn(p, a, r!.id);
      await this.h.repo.putAssignment(a);
    }
    round.exact.recordedAt = this.h.now();
    await this.h.repo.putRound(round);
    const mine = (await this.h.repo.detail(p.id))!.assignments.filter((a) => a.roundId === round.id);
    const held = mine.filter((a) => a.exact?.hold);
    const plan = mine
      .filter((a) => !a.exact?.hold)
      .sort((a, b) => a.order - b.order)
      .map((a) => a.exact!.researcherLabel)
      .join(', ');
    await this.h.event(p, 'success', `Wave ${round.seq}: ${ex.prompts.length} prompt(s) read from the coordinator reply (${ex.format}); dispatch order: ${plan || 'none'}.`, { session: 'coordinator', roundId: round.id });
    for (const w of ex.warnings) await this.h.event(p, 'warning', `Coordinator reply: ${w}`, { session: 'coordinator', roundId: round.id });
    if (held.length) {
      const msg = `${held.length} prompt(s) could not be mapped to a researcher and wait for you (the others proceed): ${held.map((a) => `#${a.exact!.index + 1} ${a.error}`).join(' ')}`;
      await this.h.event(p, 'warning', msg, { session: 'coordinator', roundId: round.id });
      this.h.notify?.(p, 'A research prompt needs you to choose its researcher.');
    }
    return this.toResearch(p, round);
  }

  private async queueTurn(p: LoopProject, a: LoopAssignment, researcherId: string): Promise<void> {
    // The prompt exactly: no marker, header or footer. Linked pools address researchers by stable ID.
    const t = await this.h.newTurn(p, a.agent, 'research', a.prompt, { roundId: a.roundId, assignmentId: a.id, noMarker: true, ...(p.orchestration && { researcherId }) });
    a.turnIds.push(t.id);
  }

  private async toResearch(p: LoopProject, round: LoopRound): Promise<void> {
    p.phase = 'researching';
    p.corrections = 0;
    await this.h.save(p);
    return this.stepResearch(p, round);
  }

  /* ---------------------------- steps 8–19: the wave ---------------------------- */

  async stepResearch(p: LoopProject, round: LoopRound): Promise<void> {
    const problem = launchIntentProblem(p, p.exactPoolLaunch ? await this.h.pool(p) : undefined);
    if (problem) return this.h.block(p, problem);
    let detail = (await this.h.repo.detail(p.id))!;
    const mine = detail.assignments.filter((a) => a.roundId === round.id && a.exact).sort((a, b) => a.order - b.order);
    const mode = dispatchModeOf(p);
    const turnOf = (a: LoopAssignment) => detail.turns.find((t) => t.id === a.turnIds.at(-1));
    // One Send at a time, each checked in its conversation after Send: no prompt is typed while another one's Send is unchecked.
    let unchecked = mine.some((a) => !a.exact!.hold && !a.exact!.skipped && !a.exact!.submitVerified && (turnOf(a)?.state === 'submitting' || SENT_STATES.has(turnOf(a)?.state ?? '') || (turnOf(a)?.state === 'blocked' && !!turnOf(a)?.submittedAt)));
    // Sequential and prefetch: strictly in dispatch order, so a prompt that cannot be typed yet holds every prompt after it.
    // Rolling: each researcher conversation is a lane; a prompt that cannot be typed yet holds only its own lane.
    let cursor = true;
    for (const a of mine) {
      if (a.exact!.skipped) continue;
      const turn = turnOf(a);
      if (!turn) continue;
      if (a.exact!.hold) {
        const ownerSettled = a.exact!.hold.kind === 'send_unconfirmed' && await this.releaseSendHold(p, a, turn);
        // Resume can reconcile a late-rendered message using the saved baseline.
        // Never send or reset a draft in this read-only path.
        const pageSettled = !ownerSettled && p.status === 'running' && await this.recheckHeldSubmission(p, a, turn);
        if (!ownerSettled && !pageSettled) {
          // An unconfirmed send keeps its place in the order; other holds (mapping, attribution) hold only their own assignment.
          if (mode !== 'rolling' && a.exact!.hold?.kind === 'send_unconfirmed') cursor = false;
          continue;
        }
      }
      // Held for the owner: its page is left alone. Until its prompt is sent and verified it keeps its
      // place in the order (sequential); a sent but unverified prompt keeps every other one from being typed (`unchecked`).
      if (sessionHeld(p, turn)) {
        if (mode !== 'rolling' && !a.exact!.submitVerified) cursor = false;
        continue;
      }
      if (IN_FLIGHT.has(turn.state)) {
        if (p.status !== 'running') continue;
        if (mode !== 'rolling' && !cursor) continue;
        // One conversation takes one prompt at a time: sequential waits for the earlier reply; rolling for the earlier delivery, verified.
        const lane = mine.filter((b) => b !== a && b.order < a.order && !b.exact!.skipped && b.exact!.researcherId === a.exact!.researcherId);
        if (mode === 'rolling' ? lane.some((b) => !resolved(b)) : lane.some((b) => !b.researchDoneAt && !resolved(b))) continue;
        if (turn.state === 'pending') {
          if (unchecked) {
            cursor = false;
            continue;
          }
          // A paused researcher's prompt waits; so does its wave (nothing is skipped).
          if (await this.pausedResearcher(p, a, round)) {
            if (mode !== 'rolling') cursor = false;
            continue;
          }
          let wroteIntent = false;
          await this.h.stepTurn(p, turn, async () => {
            wroteIntent = (await this.writeAhead(p, a, turn)) === 'go';
            return wroteIntent;
          });
          if (wroteIntent) await this.recordOutcome(p, a, turn);
        } else {
          // `submitting`: interrupted mid-send. The engine reconciles it from the page and never types it again.
          await this.h.stepTurn(p, turn);
          await this.recordOutcome(p, a, turn);
        }
        await this.h.syncAssignment(turn, a);
        if (a.exact!.hold) {
          cursor = false;
          continue;
        }
        if (turn.state !== 'submitted') {
          if (mode !== 'rolling') cursor = false;
          continue;
        }
        if (!a.exact!.submitVerified) unchecked = true;
      }
      if (SENT_STATES.has(turn.state) && !a.exact!.submitVerified) {
        if (!(await this.verifySubmitted(p, a, turn))) {
          cursor = false;
          continue;
        }
        unchecked = false;
      }
      if (turn.state === 'submitted') {
        await this.h.stepTurn(p, turn);
        await this.h.syncAssignment(turn, a);
      } else if (turn.state === 'replied' && (a.status === 'prompt_submitted' || a.status === 'research_in_progress' || a.status === 'prompt_prepared')) {
        await this.h.syncAssignment(turn, a);
      }
    }
    detail = (await this.h.repo.detail(p.id))!;
    await this.h.finishDispatch?.(p, detail.turns.filter((t) => t.roundId === round.id && t.kind === 'research' && t.state !== 'submitted' && t.state !== 'submitting'));
    const now = detail.assignments.filter((a) => a.roundId === round.id && a.exact);
    const live = now.filter((a) => !a.exact!.skipped && !(a.exact!.hold?.kind === 'mapping'));
    if (round.exact && !round.exact.allSubmittedAt && live.length && now.every((a) => !!a.exact!.skipped || !!a.exact!.submitVerified)) {
      round.exact.allSubmittedAt = this.h.now();
      await this.h.repo.putRound(round);
      await this.h.event(p, 'success', `All ${live.length} prompt(s) of wave ${round.seq} were submitted exactly once and verified in their conversations.`, { roundId: round.id });
    }
    await this.verify(p, false);
    // The barrier: every assignment of the wave resolved (verified in Drive, or skipped by the owner).
    const latest = (await this.h.repo.detail(p.id))!;
    const after = latest.assignments.filter((a) => a.roundId === round.id);
    if (!after.length || after.some((a) => !resolved(a))) return;
    if (this.h.readWaiting(p)) return;
    const unanswered = new Set<string>();
    const problems = await this.deliveryProblems(p, latest, round, unanswered);
    round.exact = { ...round.exact!, register: { at: this.h.now(), ok: !problems.length, problems } };
    if (problems.length) {
      await this.h.repo.putRound(round);
      return this.h.waitOrBlock(p, this.gateMessage(round, problems), problems.every((x) => unanswered.has(x)));
    }
    await this.h.readAnswered(p);
    round.state = 'completed';
    round.finishedAt = this.h.now();
    await this.h.repo.putRound(round);
    await this.h.event(p, 'success', `Wave ${round.seq} complete: ${after.filter((a) => a.artifact).length} document(s) verified independently in Google Drive.`, { roundId: round.id });
    await this.h.afterRound(p);
  }

  /** Step 12: the conversation shows the prompt as the newest user message. Holds the assignment (never resends) when not. */
  private async verifySubmitted(p: LoopProject, a: LoopAssignment, turn: ChatTurn, recheck = false): Promise<boolean> {
    let ok = false;
    let shown = '';
    try {
      const known = turn.researcherId ? p.researcherTabs?.[turn.researcherId] : p.tabs[turn.session];
      const tabId = await this.h.chat.open(turn.url, known);
      // The submitted bubble can hydrate shortly after the Send receipt;
      // bound the read-only settling window before asking the owner.
      for (let attempt = 0; attempt < (recheck ? 1 : 4); attempt++) {
        const ins = await this.h.chat.inspect(tabId, SESSION_PLATFORM[turn.session]);
        shown = ins.lastUserText;
        if (!sameConversation(ins.url, turn.url) || ins.blocker?.kind === 'login' || ins.blocker?.kind === 'captcha') break;
        ok = !!turn.baseline && ins.userCount === turn.baseline.userCount + 1 &&
          previousUserMatches(turn.baseline, ins) && submittedMatches(ins.lastUserText, turn.text, ins.lastUserFingerprint);
        if (ok || recheck) break;
        if (attempt < 3) await (this.h.wait ?? defaultWait)(250);
      }
    } catch {
      return false; // The page could not be read now: checked again next step; nothing is typed meanwhile.
    }
    const who = a.exact!.researcherLabel ?? SESSION_LABEL[a.agent];
    if (ok) {
      a.exact!.submitVerified = { at: this.h.now(), via: 'page' };
      if (recheck) {
        delete a.exact!.hold;
        delete a.error;
        a.status = turn.state === 'timed_out' ? 'timed_out' : 'prompt_submitted';
      }
      a.updatedAt = this.h.now();
      await this.h.repo.putAssignment(a);
      await this.h.event(p, 'info', `${who}: prompt submitted once and verified in the conversation (${turn.text.length} characters, exact).`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
      return true;
    }
    if (recheck) return false;
    const reason = `${who}: after Send, the conversation's newest message does not match the prompt${shown ? '' : ' (no message read)'}. It is not sent again: check the conversation, then confirm it or stop the wave.`;
    a.exact!.hold = { kind: 'submitted_mismatch', reason, at: this.h.now() };
    a.status = 'manual_intervention';
    a.error = reason;
    a.updatedAt = this.h.now();
    await this.h.repo.putAssignment(a);
    await this.h.block(p, reason);
    return false;
  }

  /* ---------------------------- dispatch modes and duplicate-submission safety ---------------------------- */

  /**
   * A paused researcher (disabled in the pool or the loop, or without a
   * conversation): its prompt is not typed, nothing is skipped, and the wave
   * waits for it. Returns whether the assignment waits.
   */
  private async pausedResearcher(p: LoopProject, a: LoopAssignment, round: LoopRound): Promise<boolean> {
    // Read right before typing: a researcher paused while the wave runs is honoured at once.
    const r = (await this.roster(p)).find((y) => y.id === a.exact!.researcherId);
    const was = !!a.error?.endsWith(PAUSED_TAIL);
    if (r?.usable) {
      if (was) {
        delete a.error;
        a.updatedAt = this.h.now();
        await this.h.repo.putAssignment(a);
      }
      return false;
    }
    if (!was) {
      const who = a.exact!.researcherLabel ?? SESSION_LABEL[a.agent];
      a.error = `${who} is paused (disabled, or without a conversation): its prompt is not typed, and wave ${round.seq} waits for it${PAUSED_TAIL}`;
      a.updatedAt = this.h.now();
      await this.h.repo.putAssignment(a);
      await this.h.event(p, 'warning', a.error, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
    }
    return true;
  }

  /**
   * The write-ahead record, persisted before the prompt is handed to the
   * typing step. A record that says the prompt may already have been sent
   * (and no later owner decision) is never followed by a retype: the page is
   * read (`found`: it is there, recorded as sent), else the assignment waits
   * for the owner (`hold`).
   */
  private async writeAhead(p: LoopProject, a: LoopAssignment, turn: ChatTurn): Promise<'go' | 'hold' | 'found'> {
    const x = a.exact!;
    const fp = promptFingerprint(a.prompt);
    const rec = x.send;
    if (rec && rec.fingerprint === fp && MAY_BE_SENT.has(rec.state)) {
      const recTurn = rec.turnId === turn.id ? turn : await this.h.repo.getTurn(rec.turnId);
      const cleared = (rec.owner && !rec.owner.sent && rec.owner.at >= rec.at) || ownerCleared(recTurn, rec.at) || (rec.turnId !== turn.id && ownerCleared(turn, rec.at));
      if (!cleared) {
        if (await this.foundOnPage(p, a, turn)) return 'found';
        const who = x.researcherLabel ?? SESSION_LABEL[a.agent];
        const why = rec.state === 'sent' ? 'it was recorded as sent' : rec.state === 'unknown' ? 'its Send could not be confirmed' : 'the extension stopped while handing it to the conversation';
        await this.holdSend(p, a, `${who}: this prompt may already have been sent (${why}), and the conversation does not show it as the newest message. It is not typed again: check the conversation, then confirm whether it is there.`);
        return 'hold';
      }
    }
    if (this.h.readWaiting(p)) return 'hold';
    const driveProblem = await this.researchDestinationProblem(p, x.researcherId);
    if (driveProblem) {
      await this.h.waitOrBlock(p, `Google Drive: ${driveProblem.message} This prompt was not sent.`, !!driveProblem.temporary);
      return 'hold';
    }
    await this.h.readAnswered(p);
    x.send = { state: 'intent', turnId: turn.id, fingerprint: fp, ...(x.researcherId && { researcherId: x.researcherId }), at: this.h.now(), count: (rec?.count ?? 0) + 1, ...(rec?.owner && { owner: rec.owner }) };
    a.updatedAt = this.h.now();
    await this.h.repo.putAssignment(a);
    return 'go';
  }

  /** The queue can outlive a folder move, a permission change or a worker restart. */
  private async researchDestinationProblem(p: LoopProject, researcherId: string | undefined): Promise<{ message: string; temporary?: true } | undefined> {
    try {
      const scope = await this.scope(p);
      const port = this.h.drive(p);
      if (!scope || !port) return { message: 'Connect read-only Drive access to the authorized research destination.' };
      const folder = researcherId && scope.submissionFolders?.[researcherId];
      const otherFolders = Object.entries(scope.submissionFolders ?? {}).filter(([id]) => id !== researcherId).map(([, id]) => id);
      const problem = await exactFolderScopeProblem(port, {
        rootFolderId: scope.rootFolderId,
        submissionFolders: folder ? { [researcherId!]: folder } : undefined,
        excludedFolders: new Set([...(scope.excludedFolders ?? []), ...otherFolders]),
      });
      return problem ? { message: problem } : undefined;
    } catch (e) {
      const error = toActionError(e);
      return { message: driveAccessDiagnostic(error.code, error.details, 'The authorized research destination').message, ...(temporaryReadFailure(error) && { temporary: true as const }) };
    }
  }

  /** Records what the typing step did with the prompt (only for this step's write-ahead). */
  private async recordOutcome(p: LoopProject, a: LoopAssignment, turn: ChatTurn): Promise<void> {
    const rec = a.exact!.send;
    if (!rec || rec.turnId !== turn.id || rec.state !== 'intent') return;
    if (SENT_STATES.has(turn.state)) rec.state = 'sent';
    else if (turn.state === 'uncertain') {
      if (await this.foundOnPage(p, a, turn)) return;
      rec.state = 'unknown';
      await this.holdSend(p, a, `${a.exact!.researcherLabel ?? SESSION_LABEL[a.agent]}: ${turn.error ?? 'the Send could not be confirmed.'} It is not typed again until you confirm.`);
      return;
    } else if (turn.state === 'submitting') return;
    else if (!turn.submittedAt) rec.state = 'not_sent';
    a.updatedAt = this.h.now();
    await this.h.repo.putAssignment(a);
  }

  /**
   * Reads the researcher's conversation: when its newest user message is the
   * prompt (and newer than the turn's write-ahead counts, when known), the
   * prompt is recorded as sent and checked, and is never typed again.
   */
  private async foundOnPage(p: LoopProject, a: LoopAssignment, turn: ChatTurn): Promise<boolean> {
    let ins;
    try {
      const known = turn.researcherId ? p.researcherTabs?.[turn.researcherId] : p.tabs[turn.session];
      const tabId = await this.h.chat.open(turn.url, known);
      ins = await this.h.chat.inspect(tabId, SESSION_PLATFORM[turn.session]);
    } catch {
      return false;
    }
    if (!sameConversation(ins.url, turn.url) || ins.blocker || !ins.userCount || !submittedMatches(ins.lastUserText, turn.text, ins.lastUserFingerprint)) return false;
    if (turn.baseline && (ins.userCount !== turn.baseline.userCount + 1 || !previousUserMatches(turn.baseline, ins))) return false;
    const now = this.h.now();
    recordAttempt(turn, 'found_in_history', now, 'exact mode: the newest user message is the prompt');
    acknowledge(turn, 'found_in_history', now);
    turn.state = 'submitted';
    turn.baseline ??= { userCount: ins.userCount - 1, assistantCount: Math.min(ins.assistantCount, ins.userCount - 1) };
    turn.submittedAt ??= now;
    turn.deadline = now + p.config.researchTimeoutMs;
    delete turn.error;
    delete turn.blockKind;
    turn.updatedAt = now;
    await this.h.repo.putTurn(turn);
    const x = a.exact!;
    if (x.send) x.send.state = 'sent';
    x.submitVerified = { at: now, via: 'page' };
    if (x.hold?.kind === 'send_unconfirmed') delete x.hold;
    a.submittedAt ??= turn.submittedAt;
    a.status = 'prompt_submitted';
    delete a.error;
    a.updatedAt = now;
    await this.h.repo.putAssignment(a);
    await this.h.event(p, 'warning', `${x.researcherLabel ?? SESSION_LABEL[a.agent]}: the prompt is already the newest message in the conversation, so it was not typed again.`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
    return true;
  }

  private async recheckHeldSubmission(p: LoopProject, a: LoopAssignment, turn: ChatTurn): Promise<boolean> {
    const kind = a.exact?.hold?.kind;
    if (a.roundId !== p.currentRoundId || !turn.baseline || turn.assignmentId !== a.id || turn.text !== a.prompt) return false;
    if (kind === 'submitted_mismatch' && SENT_STATES.has(turn.state)) return this.verifySubmitted(p, a, turn, true);
    if (kind === 'send_unconfirmed' && (turn.state === 'uncertain' || turn.state === 'pending')) return this.foundOnPage(p, a, turn);
    return false;
  }

  private async holdSend(p: LoopProject, a: LoopAssignment, reason: string): Promise<void> {
    const x = a.exact!;
    if (x.send?.state === 'intent') x.send.state = 'unknown';
    x.hold = { kind: 'send_unconfirmed', reason, at: this.h.now() };
    a.status = 'manual_intervention';
    a.error = reason;
    a.updatedAt = this.h.now();
    await this.h.repo.putAssignment(a);
    this.h.notify?.(p, 'A research prompt may already have been sent: check it before it is sent again.');
    await this.h.block(p, reason);
  }

  /** A `send_unconfirmed` hold the owner settled on the turn itself (confirmed sent, or not sent). Returns whether it was released. */
  private async releaseSendHold(p: LoopProject, a: LoopAssignment, turn: ChatTurn): Promise<boolean> {
    const x = a.exact!;
    const rec = x.send;
    const since = rec?.at ?? x.hold!.at;
    const now = this.h.now();
    if (SENT_STATES.has(turn.state) && turn.attemptLog?.some((y) => y.at >= since && y.outcome === 'user_sent')) {
      if (rec) rec.state = 'sent';
      a.status = 'prompt_submitted';
      a.submittedAt ??= turn.submittedAt ?? now;
    } else if (turn.state === 'pending' && ownerCleared(turn, since)) {
      if (rec) {
        rec.state = 'not_sent';
        rec.owner = { at: now, sent: false };
      }
      a.status = 'prompt_prepared';
    } else return false;
    delete x.hold;
    delete a.error;
    a.updatedAt = now;
    await this.h.repo.putAssignment(a);
    await this.h.event(p, 'info', `${x.researcherLabel ?? SESSION_LABEL[a.agent]}: your decision on the unconfirmed send was recorded.`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
    return true;
  }

  /**
   * Prefetch mode: a held prefetch (or an early "Next" not used yet) is
   * discarded, with the reason recorded, when the coordinator it came from is
   * no longer the active one (a rollover). Nothing from it was dispatched; the
   * wave, its assignments and wave IDs are unchanged, and the next wave reads
   * the active coordinator's reply.
   */
  private async discardPrefetch(p: LoopProject, round: LoopRound, reason: string): Promise<void> {
    const x = round.exact;
    if (!x || x.prefetchDiscarded) return;
    const pf = x.prefetch && !x.prefetch.usedByRoundId ? x.prefetch : undefined;
    const early = x.prefetchNext && !x.prefetchNext.usedByRoundId ? x.prefetchNext : undefined;
    if (!pf && !early) return;
    const now = this.h.now();
    const turn = early ? await this.h.repo.getTurn(early.turnId) : undefined;
    if (turn && turn.state !== 'replied' && turn.state !== 'failed') {
      // Never typed anywhere else: a message not yet typed stays untyped; one that went to the old coordinator is not read.
      if (turn.state === 'pending' || (turn.state === 'blocked' && !turn.submittedAt)) recordAttempt(turn, 'not_sent', now, 'prefetch discarded: the coordinator was replaced');
      turn.state = 'failed';
      turn.error = `Prefetch discarded: ${reason}.`;
      turn.updatedAt = now;
      await this.h.repo.putTurn(turn);
    }
    delete x.prefetch;
    x.prefetchDiscarded = { at: now, reason, ...(pf && { fingerprint: pf.fingerprint }) };
    await this.h.repo.putRound(round);
    await this.h.event(p, 'warning', `Prefetch discarded for wave ${round.seq}: ${reason}. Nothing from it was dispatched; wave ${round.seq} and its IDs are unchanged, and the next wave reads the active coordinator's reply ("${NEXT_MESSAGE}" is not typed again for this wave).`, { session: 'coordinator', roundId: round.id });
  }

  /**
   * EXACT ROLLOVER: the new coordinator is active. A wave whose prompts were
   * not read yet reads the new coordinator's latest finished reply (its reply
   * to the master prompt) instead of anything queued for the old one; a
   * message never typed to the old coordinator is not typed anywhere.
   */
  async afterRollover(p: LoopProject): Promise<void> {
    const round = p.currentRoundId ? await this.h.repo.getRound(p.currentRoundId) : undefined;
    // Prefetch: a reply held from (or an early "Next" sent to) the old coordinator is discarded, with the reason.
    if (round?.exact?.recordedAt) await this.discardPrefetch(p, round, 'the coordinator was replaced by a rollover while the next prompts were held');
    if (!round?.exact || round.exact.recordedAt || round.state === 'completed' || round.state === 'stopped') return;
    const turn = await this.h.repo.getTurn(round.turnIds.at(-1)!);
    if (!turn || sameConversation(turn.url, p.config.coordinatorUrl)) return;
    if (turn.state !== 'replied') {
      recordAttempt(turn, 'not_sent', this.h.now(), 'superseded by the coordinator rollover');
      turn.state = 'failed';
      turn.error = 'Superseded by the coordinator rollover: the new coordinator\'s reply is read instead.';
      turn.updatedAt = this.h.now();
      await this.h.repo.putTurn(turn);
    }
    round.exact.source = 'rollover';
    await this.h.repo.putRound(round);
    await this.rereadLatest(p, round);
  }

  /* ---------------------------- step 18: Drive ---------------------------- */

  /** Checks Drive for every exact assignment whose research finished and whose document is not verified yet. */
  async verify(p: LoopProject, force: boolean): Promise<void> {
    const detail = (await this.h.repo.detail(p.id))!;
    const now = this.h.now();
    const waiting = detail.assignments.filter((a) => a.exact && !a.artifact && !a.exact.hold && !a.exact.skipped && (a.status === 'waiting_for_publication' || a.status === 'publication_reported'));
    const due = waiting.filter((a) => force || !a.verification.nextAt || a.verification.nextAt <= now);
    if (!due.length) return;
    const scope = await this.scope(p);
    const port = this.h.drive(p);
    if (!scope || !port) return this.h.block(p, 'Exact mode needs the project\'s Google Drive research folder and read-only Drive access to verify deliveries.');
    for (const roundId of new Set(due.map((a) => a.roundId))) {
      const round = detail.rounds.find((r) => r.id === roundId);
      // Every submitted, unverified assignment of the wave counts for the overlap test, finished or not.
      const outstanding: ExactOutstanding[] = detail.assignments
        .filter((a) => a.roundId === roundId && a.exact?.researcherId && a.submittedAt && !a.artifact && !a.exact.skipped)
        .map((a) => ({ assignmentId: a.id, researcherId: a.exact!.researcherId!, dispatchedAt: a.submittedAt!, deliveryId: deliveryIdFromPrompt(a.prompt), ...(a.researchDoneAt !== undefined && due.includes(a) && { doneAt: a.researchDoneAt }) }));
      const results = await attributeDeliveries(port, {
        scope,
        outstanding,
        deliveryIds: detail.assignments.filter((a) => a.roundId === roundId && !a.exact?.skipped).map((a) => deliveryIdFromPrompt(a.prompt)),
        ...(round?.exact?.baseline && { baseline: round.exact.baseline }),
        claimed: await this.h.claimed(p),
        now,
        content: { minChars: p.config.verification.minChars },
      });
      for (const a of due.filter((x) => x.roundId === roundId)) {
        let res = results.get(a.id);
        // The verifier is read-only; only the separate opt-in publisher may repair
        // a marked delivery. An uncertain intent must never be replaced by a
        // different document just because the name matches.
        if (res?.status === 'verified' && a.exact?.recoveryIntent &&
            (res.file.id !== a.exact.recoveryIntent.fileId || res.contentFingerprint !== a.exact.recoveryIntent.contentFingerprint)) {
          const f = res.file;
          res = { status: 'ambiguous', message: `"${f.name}" is not the document the recovery recorded. Check it, then confirm that it is the document for this assignment.`, candidates: [{ id: f.id, name: f.name, ...(f.webViewLink && { link: f.webViewLink }) }] };
        }
        if (!force && res?.status === 'missing' && this.h.recovery && a.exact?.submitVerified && round?.exact?.baseline) {
          const o = outstanding.find((x) => x.assignmentId === a.id);
          const turn = await this.h.repo.getTurn(a.turnIds.at(-1)!);
          const recovery = o?.deliveryId && turn?.state === 'replied' && turn.projectId === p.id && turn.assignmentId === a.id &&
            turn.roundId === roundId && turn.researcherId === a.exact.researcherId && turn.text === a.prompt
            ? await this.h.recovery(p, scope) : undefined;
          if (recovery && o && turn) {
            const deliveryIds = detail.assignments.filter((b) => b.roundId === roundId && !b.exact?.skipped).map((b) => deliveryIdFromPrompt(b.prompt));
            const claimed = await this.h.claimed(p);
            const recovered = await recoverExactDelivery(recovery, { scope, outstanding: o, deliveryIds,
              baseline: round.exact.baseline, claimed, prompt: a.prompt, reply: turn.reply ?? '',
              hasProviderLink: !!turn.replyLinks?.length, minChars: p.config.verification.minChars, now,
              intent: a.exact.recoveryIntent,
              persist: async (intent) => { a.exact!.recoveryIntent = intent; await this.h.repo.putAssignment(a); },
            });
            if (recovered.status === 'placed') {
              const checked = (await attributeDeliveries(recovery.read, { scope, outstanding: [o], deliveryIds,
                baseline: round.exact.baseline, claimed, now, content: { minChars: p.config.verification.minChars } })).get(a.id);
              if (checked?.status === 'verified' && (!a.exact.recoveryIntent || (checked.file.id === a.exact.recoveryIntent.fileId &&
                  checked.contentFingerprint === a.exact.recoveryIntent.contentFingerprint))) res = checked;
              else res = { status: 'missing', message: 'Recovery has no current independent receipt.' };
            } else res = { status: 'missing', message: recovered.message };
          }
        }
        if (!res) continue;
        const who = a.exact!.researcherLabel ?? SESSION_LABEL[a.agent];
        a.verification.attempts += 1;
        a.verification.lastAt = now;
        a.updatedAt = now;
        if (res.status === 'verified') {
          const f = res.file;
          a.artifact = { fileId: f.id, name: f.name, mimeType: f.mimeType ?? '', webViewLink: f.webViewLink ?? `https://drive.google.com/file/d/${f.id}/view`, modifiedTime: f.modifiedTime ?? '', method: 'drive_api', content: res.contentChars !== undefined ? 'checked' : 'metadata_only', ...(res.contentChars !== undefined && { contentChars: res.contentChars }), verifiedAt: now, ...(f.parents && { parents: f.parents }) };
          a.exact!.attribution = res.via;
          a.exact!.deliveryFingerprint = res.contentFingerprint;
          delete a.verification.readOutage;
          this.complete(a);
          await this.h.repo.putAssignment(a);
          await this.h.event(p, 'success', `${who}: document "${f.name}" found and verified in Google Drive (${res.via === 'researcher_folder' ? 'its submission folder' : res.via === 'delivery_marker' ? 'its exact delivery ID' : 'the research folder, by time window'}).`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
          continue;
        }
        const outage = res.status === 'inaccessible' && res.temporary ? nextReadOutage(a.verification.readOutage, now) : undefined;
        if (outage) a.verification.readOutage = outage;
        else delete a.verification.readOutage;
        if (res.status === 'inaccessible' && outage) {
          // Google did not answer: nothing is known about the document. Checked again shortly.
          a.verification.lastMessage = res.message;
          a.verification.nextAt = Math.min(outage.nextAt, now + this.h.verifyMaxIntervalMs);
          await this.h.repo.putAssignment(a);
          if (outage.attempts === 1) await this.h.event(p, 'info', `${who}: ${res.message} Google may be unreachable for a moment; checking again automatically.`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
          continue;
        }
        if (res.status === 'inaccessible') {
          a.verification.lastMessage = res.message;
          a.verification.nextAt = now + this.h.verifyMaxIntervalMs;
          await this.h.repo.putAssignment(a);
          return this.h.block(p, `Google Drive: ${res.message}`);
        }
        if (res.status === 'ambiguous') {
          a.exact!.hold = { kind: 'attribution', reason: res.message, at: now, candidates: res.candidates };
          a.status = 'manual_intervention';
          a.error = res.message;
          await this.h.repo.putAssignment(a);
          await this.h.event(p, 'warning', `${who}: ${res.message}`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
          this.h.notify?.(p, 'A research document needs you to confirm which one it is.');
          continue;
        }
        a.verification.lastMessage = res.message;
        a.verification.startedAt ??= now;
        const backoff = Math.min(this.h.verifyMaxIntervalMs, this.h.verifyIntervalMs * 2 ** Math.min(6, a.verification.attempts - 1));
        a.verification.nextAt = now + backoff;
        if (now - a.verification.startedAt >= p.config.verification.publicationTimeoutMs) {
          // No follow-up is typed in exact mode: the owner decides.
          a.status = 'timed_out';
          a.error = `No new document found in Google Drive after ${Math.round(p.config.verification.publicationTimeoutMs / 60_000)} min: ${res.message}`;
          await this.h.repo.putAssignment(a);
          await this.h.event(p, 'error', `${who}: ${a.error} The wave does not advance. Check the researcher's conversation, then use "Check Drive" or confirm the document.`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
          this.h.notify?.(p, `${who}: document not verified.`);
          continue;
        }
        await this.h.repo.putAssignment(a);
      }
    }
  }

  private complete(a: LoopAssignment): void {
    a.status = 'completed';
    a.completedAt = this.h.now();
    delete a.error;
    a.updatedAt = this.h.now();
  }

  /** Records (or clears) that an assignment's verified document no longer passes, so the owner can settle it. */
  private async noteDocument(a: LoopAssignment, problem: Omit<NonNullable<NonNullable<LoopAssignment['exact']>['documentProblem']>, 'at'> | undefined): Promise<void> {
    const cur = a.exact!.documentProblem;
    if (cur?.reason === problem?.reason && cur?.fileId === problem?.fileId) return;
    if (problem) a.exact!.documentProblem = { ...problem, at: this.h.now() };
    else delete a.exact!.documentProblem;
    a.updatedAt = this.h.now();
    await this.h.repo.putAssignment(a);
  }

  /** Whether `round` is finished but still checked before the next wave: its documents gate a "Next" that was not typed (or a held reply not used) yet. */
  private async gatesNext(p: LoopProject, round: LoopRound): Promise<boolean> {
    const next = p.currentRoundId && p.currentRoundId !== round.id ? await this.h.repo.getRound(p.currentRoundId) : undefined;
    if (round.state !== 'completed' || !next?.exact || next.exact.recordedAt || next.seq !== round.seq + 1) return false;
    if (next.exact.source === 'prefetch') return true;
    const turn = await this.h.repo.getTurn(next.turnIds.at(-1)!);
    return turn?.kind === 'next' && turn.state === 'pending';
  }

  private gateMessage(round: LoopRound, problems: string[]): string {
    return `"${NEXT_MESSAGE}" was not sent: wave ${round.seq} did not pass delivery verification. ${problems.slice(0, 3).join(' ')}${problems.length > 3 ? ` (+${problems.length - 3} more)` : ''} Resume to check again.`;
  }

  /** `unanswered` collects the problems that are only a read Google did not answer. */
  private async deliveryProblems(p: LoopProject, detail: LoopProjectDetail, round: LoopRound, unanswered: Set<string>): Promise<string[]> {
    const current = detail.assignments.filter((a) => a.roundId === round.id && !a.exact?.skipped);
    const history = detail.assignments.filter((a) => a.exact && a.roundId !== round.id && a.artifact && detail.rounds.some((r) => r.id === a.roundId && r.seq < round.seq && r.state === 'completed'));
    const claimed = await this.h.claimed(p, round.id);
    const registered = new Set(history.map((a) => a.artifact!.fileId));
    const problems: string[] = [];
    const scope = await this.scope(p).catch((error: unknown) => {
      problems.push(error instanceof Error ? error.message : 'The project verification scope could not be checked.');
      return undefined;
    });
    const port = this.h.drive(p);
    if (!scope || !port) return problems.length ? problems : ['Read-only Google Drive access is required to check the wave.'];
    const marked = current.filter((a) => deliveryIdFromPrompt(a.prompt) !== undefined);
    if (marked.length) {
      // Detect duplicates that appeared after the first receipt, and refuse a
      // file that was replaced, even when it still has the correct marker.
      const markedResults = await attributeDeliveries(port, {
        scope,
        outstanding: marked.filter((a) => a.submittedAt && a.exact?.researcherId && a.researchDoneAt !== undefined)
          .map((a) => ({ assignmentId: a.id, researcherId: a.exact!.researcherId!, dispatchedAt: a.submittedAt!, doneAt: a.researchDoneAt!, deliveryId: deliveryIdFromPrompt(a.prompt) })),
        deliveryIds: current.map((a) => deliveryIdFromPrompt(a.prompt)),
        baseline: round.exact?.baseline, claimed, now: this.h.now(), content: { minChars: p.config.verification.minChars },
      });
      for (const a of marked) {
        const found = markedResults.get(a.id);
        if (!found || found.status !== 'verified' || found.file.id !== a.artifact?.fileId) {
          problems.push(found && found.status !== 'verified' ? found.message : 'The marked delivery has no matching current receipt.');
          if (found?.status === 'inaccessible' && found.temporary) unanswered.add(found.message);
        }
      }
    }
    for (const a of current) {
      const file = a.artifact;
      if (!file || file.method !== 'drive_api' || !a.submittedAt || !a.exact?.researcherId) {
        problems.push(`Assignment ${a.id} has no independently verified Drive document.`);
        continue;
      }
      const c = await checkOwnerPick(port, file.fileId, { scope, researcherId: a.exact.researcherId, dispatchedAt: a.submittedAt, claimed, baseline: round.exact?.baseline, minChars: p.config.verification.minChars, deliveryId: deliveryIdFromPrompt(a.prompt) });
      claimed.add(file.fileId);
      registered.add(file.fileId);
      // A read that failed says nothing about the document: what was recorded about it stays.
      if (!c.ok && c.failure) {
        problems.push(c.message);
        if (c.failure.temporary) unanswered.add(c.message);
        continue;
      }
      const changed = c.ok && !!a.exact.deliveryFingerprint && c.contentFingerprint !== a.exact.deliveryFingerprint;
      const reason = !c.ok ? `"${file.name}": ${c.message}` : changed ? `"${file.name}" changed after verification. Restore the verified content, or accept the current version on its prompt, before continuing.` : undefined;
      if (reason) problems.push(reason);
      await this.noteDocument(a, reason ? { fileId: file.fileId, reason, ...(changed && { changed: true as const }) } : undefined);
    }
    if (problems.length) return problems;
    return this.registerProblems(p, registered, unanswered);
  }

  /** Verify current and historical file IDs in the configured read-only register range. */
  private async registerProblems(p: LoopProject, expected: ReadonlySet<string>, unanswered: Set<string>): Promise<string[]> {
    const rp = p.orchestration ? await this.h.pool(p) : undefined;
    const reg = rp?.drive.registerSpreadsheetId && rp.drive.registerRange ? { spreadsheetId: rp.drive.registerSpreadsheetId, range: rp.drive.registerRange } : p.config.deliveryGate?.register;
    if (!reg) return [];
    const sheets = this.h.sheets(p);
    if (!sheets) return ['The Master Register is configured but Google Sheets read access is not set up.'];
    let rows: string[][];
    try {
      rows = await sheets.getValues(reg.spreadsheetId, reg.range);
    } catch (e) {
      const message = `The Master Register could not be read: ${e instanceof Error ? e.message : String(e)}`;
      if (temporaryReadFailure(toActionError(e))) unanswered.add(message);
      return [message];
    }
    const [header = [], ...records] = rows.filter((row) => row.some((cell) => cell.trim()));
    if (records.length > REGISTER_MAX_ROWS) return ['The Master Register range exceeds its row limit.'];
    const names = header.map((cell) => cell.trim().toLowerCase().replace(/[\s-]+/g, '_'));
    const column = names.indexOf('file_id');
    if (column < 0 || names.lastIndexOf('file_id') !== column) return ['The Master Register must have exactly one file_id column.'];
    const status = names.indexOf('status');
    const project = names.indexOf('project_id');
    if (names.lastIndexOf('status') !== status || names.lastIndexOf('project_id') !== project) return ['The Master Register has duplicate status or project_id columns.'];
    const projectId = rp?.id ?? p.id;
    const integrated = new Set<string>(INTEGRATED_STATUSES);
    const matches = new Map<string, string[][]>();
    for (const row of records) {
      if (project >= 0 && row[project]?.trim() !== projectId) continue;
      const value = row[column]?.trim();
      if (!value) continue;
      const id = parseDriveFileId(value);
      if (!id || !expected.has(id)) continue;
      const list = matches.get(id) ?? [];
      list.push(row);
      matches.set(id, list);
    }
    const problems: string[] = [];
    for (const id of expected) {
      const list = matches.get(id) ?? [];
      if (!list.length) problems.push(`Drive file ${id} is missing from the Master Register file_id column.`);
      else if (list.length > 1) problems.push(`Drive file ${id} is recorded more than once in the Master Register.`);
      else if (status >= 0 && !integrated.has(list[0]![status]?.trim().toLowerCase() ?? '')) problems.push(`Drive file ${id} has no integrated status in the Master Register.`);
    }
    return problems;
  }

  /* ---------------------------- owner actions ---------------------------- */

  async resolve(p: LoopProject, a: LoopAssignment, action: ExactOwnerAction): Promise<void> {
    const x = a.exact;
    if (!x) throw new AgentError('INVALID_STATE', 'This assignment is not an exact-mode assignment.');
    const round = await this.h.repo.getRound(a.roundId);
    const replacing = action.kind === 'pick' && !!a.artifact && !!x.documentProblem;
    if (!round || round.state === 'stopped' || (round.state === 'completed' && !(replacing && (await this.gatesNext(p, round))))) throw new AgentError('INVALID_STATE', 'This wave is no longer open.');
    const now = this.h.now();
    switch (action.kind) {
      case 'assign': {
        if (x.hold?.kind !== 'mapping' || a.turnIds.length) throw new AgentError('INVALID_STATE', 'Only a prompt that was never dispatched can be given a researcher.');
        const r = (await this.roster(p)).find((y) => y.id === action.researcherId);
        if (!r) throw new AgentError('INVALID_ACTION', 'No such researcher in this project.');
        if (!r.usable) throw new AgentError('INVALID_ACTION', `${r.label} is disabled or has no conversation.`);
        const detail = (await this.h.repo.detail(p.id))!;
        const order = Math.max(0, ...detail.assignments.filter((b) => b.roundId === a.roundId).map((b) => b.order)) + 1;
        a.agent = r.provider;
        a.order = order;
        x.researcherId = r.id;
        x.researcherLabel = r.label;
        delete x.hold;
        delete a.error;
        a.status = 'prompt_prepared';
        await this.queueTurn(p, a, r.id);
        a.updatedAt = now;
        await this.h.repo.putAssignment(a);
        await this.h.event(p, 'info', `You assigned prompt #${x.index + 1} to ${r.label}; it is dispatched unchanged, after the prompts already queued.`, { assignmentId: a.id, roundId: a.roundId });
        return;
      }
      case 'skip': {
        if (x.hold?.kind !== 'mapping' || a.turnIds.length) throw new AgentError('INVALID_STATE', 'Only a prompt that was never dispatched can be skipped.');
        x.skipped = { at: now };
        delete x.hold;
        a.status = 'failed';
        a.error = 'Skipped by you: not dispatched.';
        a.updatedAt = now;
        await this.h.repo.putAssignment(a);
        await this.h.event(p, 'warning', `You chose not to dispatch prompt #${x.index + 1}.`, { assignmentId: a.id, roundId: a.roundId });
        return;
      }
      case 'recheck_submission': {
        if (a.roundId !== p.currentRoundId || (x.hold?.kind !== 'submitted_mismatch' && x.hold?.kind !== 'send_unconfirmed')) throw new AgentError('INVALID_STATE', 'This assignment does not wait for a submitted-message check.');
        const turn = await this.h.repo.getTurn(a.turnIds.at(-1)!);
        if (!turn || !turn.baseline || turn.assignmentId !== a.id || turn.text !== a.prompt) throw new AgentError('INVALID_STATE', 'A saved submission baseline is required to recheck this message.');
        const confirmed = await this.recheckHeldSubmission(p, a, turn);
        if (!confirmed) throw new AgentError('INVALID_STATE', 'The complete prompt could not be confirmed in the configured conversation. Nothing was typed or sent.');
        return;
      }
      case 'accept_submitted': {
        if (x.hold?.kind !== 'submitted_mismatch') throw new AgentError('INVALID_STATE', 'This assignment does not wait for a submitted-message check.');
        x.submitVerified = { at: now, via: 'owner' };
        delete x.hold;
        delete a.error;
        a.status = 'prompt_submitted';
        a.updatedAt = now;
        await this.h.repo.putAssignment(a);
        await this.h.event(p, 'info', `You confirmed the prompt is in ${x.researcherLabel ?? SESSION_LABEL[a.agent]}'s conversation as written.`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
        return;
      }
      case 'pick': {
        if (a.artifact && !replacing) throw new AgentError('INVALID_STATE', 'This document is already verified.');
        if (!a.researchDoneAt || !a.submittedAt || !x.researcherId) throw new AgentError('INVALID_STATE', 'The researcher has not finished yet.');
        const scope = await this.scope(p);
        const port = this.h.drive(p);
        if (!scope || !port) throw new AgentError('INVALID_STATE', 'Google Drive is not available to check the document.');
        // Every other delivery stays claimed; only this assignment's own document may be replaced or taken again.
        const claimed = await this.h.claimed(p, round.id);
        for (const b of (await this.h.repo.detail(p.id))!.assignments) if (b.roundId === round.id && b.id !== a.id && b.artifact) claimed.add(b.artifact.fileId);
        const c = await checkOwnerPick(port, action.fileId, { scope, researcherId: x.researcherId, dispatchedAt: a.submittedAt, claimed, baseline: round.exact?.baseline, minChars: p.config.verification.minChars, deliveryId: deliveryIdFromPrompt(a.prompt) });
        if (!c.ok) throw new AgentError('INVALID_ACTION', c.message);
        if (x.recoveryIntent && !(await ownerPickSettlesIntent(port, x.recoveryIntent, c.file.id))) {
          throw new AgentError('INVALID_ACTION', 'The document placed by the recovery is still in Drive, or could not be checked. Pick that one, or move it to the trash first.');
        }
        const f = c.file;
        a.artifact = { fileId: f.id, name: f.name, mimeType: f.mimeType ?? '', webViewLink: f.webViewLink ?? `https://drive.google.com/file/d/${f.id}/view`, modifiedTime: f.modifiedTime ?? '', method: 'drive_api', content: 'checked', contentChars: c.contentChars, verifiedAt: now, ...(f.parents && { parents: f.parents }) };
        x.attribution = 'owner_pick';
        x.deliveryFingerprint = c.contentFingerprint;
        const again = x.documentProblem?.fileId === f.id;
        delete x.documentProblem;
        delete x.hold;
        this.complete(a);
        await this.h.repo.putAssignment(a);
        await this.h.event(p, 'success', `You ${again ? `accepted the current version of "${f.name}"` : `picked "${f.name}"`} for ${x.researcherLabel ?? SESSION_LABEL[a.agent]}; it was checked in Google Drive.`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
        await this.recheckHeldAttributions(p, a.roundId);
        return;
      }
      case 'confirm_sent':
      case 'confirm_not_sent': {
        if (x.hold?.kind !== 'send_unconfirmed') throw new AgentError('INVALID_STATE', 'This prompt does not wait for you to confirm a send.');
        const turn = await this.h.repo.getTurn(a.turnIds.at(-1)!);
        if (!turn) throw new AgentError('INVALID_STATE', 'The prompt\'s message record is missing.');
        const who = x.researcherLabel ?? SESSION_LABEL[a.agent];
        const rec = x.send ?? { state: 'unknown' as const, turnId: turn.id, fingerprint: promptFingerprint(a.prompt), ...(x.researcherId && { researcherId: x.researcherId }), at: x.hold.at, count: 0 };
        if (action.kind === 'confirm_sent') {
          if (!SENT_STATES.has(turn.state)) {
            // The reply is recognised from the counts before the prompt: read them from the page when the turn has none.
            let base = turn.baseline;
            try {
              const known = turn.researcherId ? p.researcherTabs?.[turn.researcherId] : p.tabs[turn.session];
              const ins = await this.h.chat.inspect(await this.h.chat.open(turn.url, known), SESSION_PLATFORM[turn.session]);
              if (!base || ins.userCount <= base.userCount) base = { userCount: Math.max(0, ins.userCount - 1), assistantCount: Math.min(ins.assistantCount, Math.max(0, ins.userCount - 1)) };
            } catch (e) {
              if (!base) throw new AgentError('INVALID_STATE', `${who}'s conversation could not be read (${e instanceof Error ? e.message : String(e)}); open it, then confirm again.`);
            }
            recordAttempt(turn, 'user_sent', now);
            acknowledge(turn, 'user_confirmed', now);
            turn.state = 'submitted';
            turn.baseline = base;
            turn.submittedAt ??= now;
            turn.deadline = now + p.config.researchTimeoutMs;
            delete turn.error;
            delete turn.blockKind;
            turn.updatedAt = now;
            await this.h.repo.putTurn(turn);
          }
          x.send = { ...rec, state: 'sent', owner: { at: now, sent: true } };
          x.submitVerified = { at: now, via: 'owner' };
          a.status = 'prompt_submitted';
          a.submittedAt ??= turn.submittedAt ?? now;
        } else {
          if (turn.state !== 'pending' && turn.state !== 'uncertain') throw new AgentError('INVALID_STATE', `The message record says the prompt reached ${who}'s conversation; it cannot be marked as not sent.`);
          recordAttempt(turn, 'user_not_sent', now);
          turn.state = 'pending';
          turn.attempts = 0;
          delete turn.error;
          turn.updatedAt = now;
          await this.h.repo.putTurn(turn);
          x.send = { ...rec, state: 'not_sent', owner: { at: now, sent: false } };
          a.status = 'prompt_prepared';
        }
        delete x.hold;
        delete a.error;
        a.updatedAt = now;
        await this.h.repo.putAssignment(a);
        await this.h.event(p, 'info', action.kind === 'confirm_sent' ? `You confirmed the prompt is in ${who}'s conversation; it is not typed again.` : `You confirmed the prompt is not in ${who}'s conversation; it is typed once.`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
        return;
      }
    }
  }

  /**
   * The owner's pick claims one candidate: the wave's other attribution holds
   * are checked again (a hold whose only other candidate was that document is
   * now unambiguous). One that is still ambiguous is held again.
   */
  private async recheckHeldAttributions(p: LoopProject, roundId: string): Promise<void> {
    const detail = (await this.h.repo.detail(p.id))!;
    const held = detail.assignments.filter((b) => b.roundId === roundId && b.exact?.hold?.kind === 'attribution' && !b.artifact);
    if (!held.length) return;
    for (const b of held) {
      delete b.exact!.hold;
      delete b.error;
      b.status = 'waiting_for_publication';
      b.verification.nextAt = 0;
      b.updatedAt = this.h.now();
      await this.h.repo.putAssignment(b);
    }
    await this.verify(p, true);
  }
}

/** Resolved for the wave barrier: verified (completed), or skipped by the owner. */
export function resolved(a: LoopAssignment): boolean {
  return a.status === 'completed' || !!a.exact?.skipped;
}
