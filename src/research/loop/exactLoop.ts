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
 * prompt (exactly), and "Next" (exactly). Never the setup message, briefing,
 * nonce, prompt wrapper, correction, receipts message, publication follow-up
 * or rollover handoff: where the structured protocol would type one of those,
 * exact mode pauses for the owner instead.
 *
 * Only the `sequential` dispatch mode is implemented (types.ts
 * EXACT_DISPATCH_MODES). The engine calls into this module through a few
 * marked hooks and gives it the `ExactHost` capabilities below.
 */
import type { ChatDriver } from './ChatDriver';
import type { LoopRepository } from './LoopRepository';
import { promptFingerprint } from './dispatch';
import { sameConversation } from './identity';
import { NEXT_MESSAGE } from './protocol';
import { dispatchOrder, extractExactPrompts, type ExactRosterEntry } from './exactExtract';
import { attributeDeliveries, checkOwnerPick, type ExactDeliveryScope, type ExactOutstanding } from './exactDelivery';
import { baselineFolder, type DriveReadPort } from '../orchestration/deliveryReceipt';
import type { SheetsReadPort } from '../orchestration/registerGate';
import type { RegistryProject } from '../orchestration/registry';
import { AgentError } from '../../shared/types/results';
import {
  SESSION_LABEL,
  SESSION_PLATFORM,
  type ChatTurn,
  type LoopAgent,
  type LoopAssignment,
  type LoopEventLevel,
  type LoopProject,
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
  stepTurn(p: LoopProject, turn: ChatTurn): Promise<void>;
  syncAssignment(turn: ChatTurn, a: LoopAssignment): Promise<void>;
  coordinatorProblem(p: LoopProject, turn: ChatTurn): Promise<void>;
  afterRound(p: LoopProject): Promise<void>;
  event(p: LoopProject, level: LoopEventLevel, message: string, extra?: { session?: LoopSessionKey; roundId?: string; assignmentId?: string }): Promise<void>;
  block(p: LoopProject, reason: string): Promise<void>;
  save(p: LoopProject): Promise<void>;
  notify?(p: LoopProject, message: string): void;
  /** The linked researcher pool, when there is one. */
  pool(p: LoopProject): Promise<RegistryProject | undefined>;
  /** Read-only Drive for the loop (the pool's port for linked loops). */
  drive(p: LoopProject): DriveReadPort | undefined;
  sheets(p: LoopProject): SheetsReadPort | undefined;
  /** Per-researcher submission folders from the project's verification profile (Session 03), when one exists. */
  submissionFolders(p: LoopProject): Promise<Readonly<Record<string, string>> | undefined>;
  /** Drive files already counted for an assignment, in this and every other loop. */
  claimed(p: LoopProject): Promise<Set<string>>;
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
  /** Hold `attribution` (or a missing document): this Drive document is the delivery; it is still checked in Drive. */
  | { kind: 'pick'; fileId: string };

const IN_FLIGHT = new Set(['pending', 'submitting']);
const collapse = (s: string) => s.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();

/**
 * The submitted message check (step 12): the conversation's newest user
 * message must equal the prompt. The page reports at most 500 characters of
 * it, whitespace-collapsed (rich editors re-flow line breaks into
 * paragraphs), so both sides are compared that way: equal over the first 500
 * characters after collapsing whitespace runs, case and punctuation kept.
 */
export function submittedMatches(lastUserText: string, prompt: string): boolean {
  const shown = collapse(lastUserText).slice(0, 500);
  const want = collapse(prompt).slice(0, 500);
  return want.length > 0 && shown === want;
}

/** How long the first read of the coordinator waits for a freshly loaded page to render its messages. */
export const EXACT_PAGE_SETTLE = { attempts: 10, intervalMs: 500 } as const;
const defaultWait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class ExactLoop {
  constructor(private readonly h: ExactHost) {}

  /* ---------------------------- roster ---------------------------- */

  /** Researchers the coordinator can address: the pool's (by provider, in pool order), or the loop's two agents. */
  async roster(p: LoopProject): Promise<ExactRosterEntry[]> {
    const rp = p.orchestration ? await this.h.pool(p) : undefined;
    if (rp) {
      const n = { perplexity: 0, gemini: 0 };
      return rp.researchers.map((r) => ({ id: r.id, provider: r.provider, ordinal: ++n[r.provider], label: r.label, usable: r.enabled && !!r.conversationUrl }));
    }
    return (['perplexity', 'gemini'] as const).map((a) => ({ id: a, provider: a, ordinal: 1, label: SESSION_LABEL[a], usable: p.config.agents[a].enabled && !!p.config.agents[a].url }));
  }

  async scope(p: LoopProject): Promise<ExactDeliveryScope | undefined> {
    const root = p.orchestration ? (await this.h.pool(p))?.drive.folderId : p.config.driveFolderId;
    if (!root) return undefined;
    const folders = await this.h.submissionFolders(p);
    return { rootFolderId: root, ...(folders && Object.keys(folders).length && { submissionFolders: folders }) };
  }

  /* ---------------------------- steps 3 and 21: the coordinator ---------------------------- */

  /**
   * Starts a wave. The project's first exact wave reads the coordinator's
   * latest finished reply (nothing typed); every later one types exactly "Next".
   */
  async newRound(p: LoopProject): Promise<void> {
    const detail = (await this.h.repo.detail(p.id))!;
    const rp = p.orchestration ? await this.h.pool(p) : undefined;
    if (rp && !sameConversation(rp.coordinator.active.conversationUrl, p.config.coordinatorUrl)) {
      p.config.coordinatorUrl = rp.coordinator.active.conversationUrl;
      await this.h.event(p, 'warning', `The coordinator is now generation ${rp.coordinator.active.generation}; the loop follows the active coordinator conversation.`, { session: 'coordinator' });
    }
    const first = !detail.rounds.some((r) => r.exact);
    const round: LoopRound = { id: this.h.newId(), projectId: p.id, seq: detail.rounds.length + 1, state: 'requesting', turnIds: [], warnings: [], startedAt: this.h.now(), exact: { source: first ? 'latest' : 'next' } };
    const turn = first ? await this.adoptTurn(p, round.id) : await this.h.newTurn(p, 'coordinator', 'next', NEXT_MESSAGE, { roundId: round.id, noMarker: true });
    if (!turn) return;
    round.turnIds.push(turn.id);
    await this.h.repo.putRound(round);
    p.currentRoundId = round.id;
    p.phase = 'requesting_next';
    p.corrections = 0;
    await this.h.event(p, 'info', first ? 'Reading the coordinator\'s latest finished reply (nothing is typed).' : `Requesting the next prompts from ChatGPT ("${NEXT_MESSAGE}").`, { session: 'coordinator', roundId: round.id });
  }

  /**
   * A turn that types nothing: created `submitted`, with a baseline one reply
   * short of the page, so the engine's completion rule reads the latest
   * finished reply (or waits for the one being written).
   */
  private async adoptTurn(p: LoopProject, roundId: string): Promise<ChatTurn | undefined> {
    let ins;
    try {
      const tabId = await this.h.chat.open(p.config.coordinatorUrl, p.tabs.coordinator);
      p.tabs.coordinator = tabId;
      ins = await this.h.chat.inspect(tabId, 'chatgpt');
      // A conversation page that just loaded may not have rendered its messages yet: look again briefly before concluding it has no reply.
      for (let i = 0; i < EXACT_PAGE_SETTLE.attempts && !ins.assistantCount && !ins.generating; i++) {
        await (this.h.wait ?? defaultWait)(EXACT_PAGE_SETTLE.intervalMs);
        ins = await this.h.chat.inspect(tabId, 'chatgpt');
      }
    } catch (e) {
      await this.h.block(p, `The coordinator conversation could not be read: ${e instanceof Error ? e.message : String(e)} Nothing was typed.`);
      return undefined;
    }
    if (!ins.assistantCount && !ins.generating) {
      await this.h.block(p, 'The coordinator conversation has no reply yet. Ask ChatGPT for the research prompts there, then start again. Nothing was typed.');
      return undefined;
    }
    const pendingReply = ins.generating || ins.userCount > ins.assistantCount;
    const turn = await this.h.newTurn(p, 'coordinator', 'adopt', '', { roundId, noMarker: true });
    turn.state = 'submitted';
    turn.baseline = { userCount: ins.userCount, assistantCount: pendingReply ? ins.assistantCount : ins.assistantCount - 1 };
    turn.submittedAt = this.h.now();
    turn.deadline = this.h.now() + p.config.coordinatorTimeoutMs;
    turn.updatedAt = this.h.now();
    await this.h.repo.putTurn(turn);
    return turn;
  }

  /** Again after an unusable reply: reads the coordinator's latest finished reply again (the owner fixed it there). Types nothing. */
  async rereadLatest(p: LoopProject, round: LoopRound): Promise<void> {
    const turn = await this.adoptTurn(p, round.id);
    if (!turn) return;
    round.turnIds.push(turn.id);
    round.state = 'requesting';
    delete round.error;
    await this.h.repo.putRound(round);
  }

  /** Steps 3–7: the coordinator's reply, extracted and recorded before anything is typed. */
  async stepCoordinator(p: LoopProject, round: LoopRound): Promise<void> {
    const turn = await this.h.repo.getTurn(round.turnIds.at(-1)!);
    if (!turn) return this.h.block(p, 'The coordinator message is missing.');
    if (turn.kind === 'next' && turn.state === 'pending') {
      // Never premature: every earlier assignment resolved, and nothing holds the coordinator.
      const detail = (await this.h.repo.detail(p.id))!;
      const open = detail.assignments.filter((a) => a.roundId !== round.id && !resolved(a));
      if (open.length) return this.h.block(p, `"${NEXT_MESSAGE}" was not sent: ${open.length} earlier assignment(s) are not finished and verified.`);
      const hold = await this.h.coordinatorHold(p);
      if (hold) return this.h.block(p, hold);
    }
    await this.h.stepTurn(p, turn);
    if (turn.state === 'blocked' || turn.state === 'uncertain' || turn.state === 'failed' || turn.state === 'timed_out') return this.h.coordinatorProblem(p, turn);
    if (turn.state !== 'replied' || turn.error) return;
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
      return this.h.block(p, `${error} Nothing was dispatched and nothing was typed. Fix it in the ChatGPT conversation if needed, then use "Ask coordinator again" to read its latest reply again.`);
    };
    const page = turn.replyPage;
    if (page && page.state !== 'complete') return refuse(`The coordinator page was not showing a finished reply (${page.evidence}).${page.manual ? ` ${page.manual}` : ''}`);
    const fp = promptFingerprint(reply);
    const detail = (await this.h.repo.detail(p.id))!;
    if (detail.rounds.some((r) => r.id !== round.id && r.exact?.replyFingerprint === fp)) return refuse('This coordinator reply was already dispatched in an earlier wave; it is not dispatched twice.');
    const roster = await this.roster(p);
    const ex = extractExactPrompts({ text: reply, ...(turn.replyBlocks?.length && { blocks: turn.replyBlocks }) }, roster);
    if (ex.error || !ex.prompts.length) return refuse(`Coordinator reply: ${ex.error ?? 'no research prompt was found.'}`);

    // Drive before dispatch: a document that already existed never counts as a delivery.
    const scope = await this.scope(p);
    const port = this.h.drive(p);
    if (!scope) return this.h.block(p, 'Exact mode needs the project\'s Google Drive research folder to verify deliveries. Nothing was dispatched.');
    if (!port) return this.h.block(p, 'Exact mode needs read-only Google Drive access to verify deliveries. Connect Google Drive, then resume. Nothing was dispatched.');
    const ex0 = round.exact ?? { source: 'next' as const };
    if (!ex0.baseline) {
      const b = await baselineFolder(port, [scope.rootFolderId, ...Object.values(scope.submissionFolders ?? {})], this.h.now());
      if (!b.ok) return this.h.block(p, `Google Drive: ${b.message} Nothing was dispatched.`);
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
    let detail = (await this.h.repo.detail(p.id))!;
    const mine = detail.assignments.filter((a) => a.roundId === round.id && a.exact).sort((a, b) => a.order - b.order);
    // Sequential dispatch: the next prompt is typed only once the one before it is submitted and verified.
    let cursor = true;
    for (const a of mine) {
      if (a.exact!.hold || a.exact!.skipped) continue;
      const turn = detail.turns.find((t) => t.id === a.turnIds.at(-1));
      if (!turn) continue;
      if (IN_FLIGHT.has(turn.state)) {
        if (!cursor || p.status !== 'running') continue;
        // One conversation takes one prompt at a time.
        const busy = mine.some((b) => b !== a && b.order < a.order && b.exact!.researcherId === a.exact!.researcherId && !b.researchDoneAt && !resolved(b));
        if (busy) continue;
        await this.h.stepTurn(p, turn);
        await this.h.syncAssignment(turn, a);
        if (turn.state !== 'submitted') {
          cursor = false;
          continue;
        }
      }
      if (turn.state === 'submitted' && !a.exact!.submitVerified) {
        if (!(await this.verifySubmitted(p, a, turn))) {
          cursor = false;
          continue;
        }
      }
      if (turn.state === 'submitted') {
        await this.h.stepTurn(p, turn);
        await this.h.syncAssignment(turn, a);
      } else if (turn.state === 'replied' && (a.status === 'prompt_submitted' || a.status === 'research_in_progress' || a.status === 'prompt_prepared')) {
        await this.h.syncAssignment(turn, a);
      }
    }
    detail = (await this.h.repo.detail(p.id))!;
    const now = detail.assignments.filter((a) => a.roundId === round.id && a.exact);
    const live = now.filter((a) => !a.exact!.skipped && !(a.exact!.hold?.kind === 'mapping'));
    if (round.exact && !round.exact.allSubmittedAt && live.length && now.every((a) => !!a.exact!.skipped || !!a.exact!.submitVerified)) {
      round.exact.allSubmittedAt = this.h.now();
      await this.h.repo.putRound(round);
      await this.h.event(p, 'success', `All ${live.length} prompt(s) of wave ${round.seq} were submitted exactly once and verified in their conversations.`, { roundId: round.id });
    }
    await this.verify(p, false);
    // The barrier: every assignment of the wave resolved (verified in Drive, or skipped by the owner).
    const after = (await this.h.repo.detail(p.id))!.assignments.filter((a) => a.roundId === round.id);
    if (!after.length || after.some((a) => !resolved(a))) return;
    // Step 19: the Master Register, when one is configured.
    const problems = await this.registerProblems(p, after);
    round.exact = { ...round.exact!, register: { at: this.h.now(), ok: !problems.length, problems } };
    if (problems.length) {
      await this.h.repo.putRound(round);
      return this.h.block(p, `"${NEXT_MESSAGE}" was not sent: the Master Register does not record wave ${round.seq} yet. ${problems.slice(0, 3).join(' ')}${problems.length > 3 ? ` (+${problems.length - 3} more)` : ''} Resume to check again.`);
    }
    round.state = 'completed';
    round.finishedAt = this.h.now();
    await this.h.repo.putRound(round);
    await this.h.event(p, 'success', `Wave ${round.seq} complete: ${after.filter((a) => a.artifact).length} document(s) verified independently in Google Drive.`, { roundId: round.id });
    await this.h.afterRound(p);
  }

  /** Step 12: the conversation shows the prompt as the newest user message. Holds the assignment (never resends) when not. */
  private async verifySubmitted(p: LoopProject, a: LoopAssignment, turn: ChatTurn): Promise<boolean> {
    let ok = false;
    let shown = '';
    try {
      const known = turn.researcherId ? p.researcherTabs?.[turn.researcherId] : p.tabs[turn.session];
      const tabId = await this.h.chat.open(turn.url, known);
      const ins = await this.h.chat.inspect(tabId, SESSION_PLATFORM[turn.session]);
      shown = ins.lastUserText;
      ok = ins.userCount > (turn.baseline?.userCount ?? 0) && submittedMatches(ins.lastUserText, turn.text);
    } catch {
      return false; // The page could not be read now: checked again next step; nothing is typed meanwhile.
    }
    const who = a.exact!.researcherLabel ?? SESSION_LABEL[a.agent];
    if (ok) {
      a.exact!.submitVerified = { at: this.h.now(), via: 'page' };
      a.updatedAt = this.h.now();
      await this.h.repo.putAssignment(a);
      await this.h.event(p, 'info', `${who}: prompt submitted once and verified in the conversation (${turn.text.length} characters, exact).`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
      return true;
    }
    const reason = `${who}: after Send, the conversation's newest message does not match the prompt${shown ? '' : ' (no message read)'}. It is not sent again: check the conversation, then confirm it or stop the wave.`;
    a.exact!.hold = { kind: 'submitted_mismatch', reason, at: this.h.now() };
    a.status = 'manual_intervention';
    a.error = reason;
    a.updatedAt = this.h.now();
    await this.h.repo.putAssignment(a);
    await this.h.block(p, reason);
    return false;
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
        .map((a) => ({ assignmentId: a.id, researcherId: a.exact!.researcherId!, dispatchedAt: a.submittedAt!, ...(a.researchDoneAt !== undefined && due.includes(a) && { doneAt: a.researchDoneAt }) }));
      const results = await attributeDeliveries(port, {
        scope,
        outstanding,
        ...(round?.exact?.baseline && { baseline: round.exact.baseline }),
        claimed: await this.h.claimed(p),
        now,
        ...(p.config.verification.mode === 'content' && { content: { minChars: p.config.verification.minChars } }),
      });
      for (const a of due.filter((x) => x.roundId === roundId)) {
        const res = results.get(a.id);
        if (!res) continue;
        const who = a.exact!.researcherLabel ?? SESSION_LABEL[a.agent];
        a.verification.attempts += 1;
        a.verification.lastAt = now;
        a.updatedAt = now;
        if (res.status === 'verified') {
          const f = res.file;
          a.artifact = { fileId: f.id, name: f.name, mimeType: f.mimeType ?? '', webViewLink: f.webViewLink ?? `https://drive.google.com/file/d/${f.id}/view`, modifiedTime: f.modifiedTime ?? '', method: 'drive_api', content: res.contentChars !== undefined ? 'checked' : 'metadata_only', ...(res.contentChars !== undefined && { contentChars: res.contentChars }), verifiedAt: now, ...(f.parents && { parents: f.parents }) };
          a.exact!.attribution = res.via;
          this.complete(a);
          await this.h.repo.putAssignment(a);
          await this.h.event(p, 'success', `${who}: document "${f.name}" found and verified in Google Drive (${res.via === 'researcher_folder' ? 'its submission folder' : 'the research folder, by time window'}).`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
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

  /**
   * Step 19, read-only: when a Master Register is configured (the pool's
   * register, or the loop's delivery gate register), every verified document
   * of the wave must appear in it (its Drive file ID, alone or inside a link).
   */
  private async registerProblems(p: LoopProject, list: LoopAssignment[]): Promise<string[]> {
    const rp = p.orchestration ? await this.h.pool(p) : undefined;
    const reg = rp?.drive.registerSpreadsheetId && rp.drive.registerRange ? { spreadsheetId: rp.drive.registerSpreadsheetId, range: rp.drive.registerRange } : p.config.deliveryGate?.register;
    if (!reg) return [];
    const sheets = this.h.sheets(p);
    if (!sheets) return ['The Master Register is configured but Google Sheets read access is not set up.'];
    let cells: string;
    try {
      cells = (await sheets.getValues(reg.spreadsheetId, reg.range)).flat().join('\n');
    } catch (e) {
      return [`The Master Register could not be read: ${e instanceof Error ? e.message : String(e)}`];
    }
    return list.filter((a) => a.artifact && !cells.includes(a.artifact.fileId)).map((a) => `"${a.artifact!.name}" (${a.exact?.researcherLabel ?? SESSION_LABEL[a.agent]}) is not in the register.`);
  }

  /* ---------------------------- owner actions ---------------------------- */

  async resolve(p: LoopProject, a: LoopAssignment, action: ExactOwnerAction): Promise<void> {
    const x = a.exact;
    if (!x) throw new AgentError('INVALID_STATE', 'This assignment is not an exact-mode assignment.');
    const round = await this.h.repo.getRound(a.roundId);
    if (!round || round.state === 'completed' || round.state === 'stopped') throw new AgentError('INVALID_STATE', 'This wave is no longer open.');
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
        if (a.artifact) throw new AgentError('INVALID_STATE', 'This document is already verified.');
        if (!a.researchDoneAt || !a.submittedAt || !x.researcherId) throw new AgentError('INVALID_STATE', 'The researcher has not finished yet.');
        const scope = await this.scope(p);
        const port = this.h.drive(p);
        if (!scope || !port) throw new AgentError('INVALID_STATE', 'Google Drive is not available to check the document.');
        const c = await checkOwnerPick(port, action.fileId, { scope, researcherId: x.researcherId, dispatchedAt: a.submittedAt, claimed: await this.h.claimed(p) });
        if (!c.ok) throw new AgentError('INVALID_ACTION', c.message);
        const f = c.file;
        a.artifact = { fileId: f.id, name: f.name, mimeType: f.mimeType ?? '', webViewLink: f.webViewLink ?? `https://drive.google.com/file/d/${f.id}/view`, modifiedTime: f.modifiedTime ?? '', method: 'drive_api', content: 'metadata_only', verifiedAt: now, ...(f.parents && { parents: f.parents }) };
        x.attribution = 'owner_pick';
        delete x.hold;
        this.complete(a);
        await this.h.repo.putAssignment(a);
        await this.h.event(p, 'success', `You picked "${f.name}" for ${x.researcherLabel ?? SESSION_LABEL[a.agent]}; it was checked in Google Drive.`, { session: a.agent, assignmentId: a.id, roundId: a.roundId });
        await this.recheckHeldAttributions(p, a.roundId);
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
