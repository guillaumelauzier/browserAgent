import { AgentError } from '../shared/types/results';
import { checkManualAnswer } from './adapters/ManualAdapter';
import { SessionGate } from './adapters/SessionGate';
import { coordinatorMessages, researcherMessages, type PriorExchange } from './prompts';
import { priorExchanges, recapRelayText, unseenBy, type ContextExchange } from './context';
import { contextOverflow, overflowMessage } from './limits';
import type { ResearchRepository } from './ResearchRepository';
import type { SessionRegistry } from './SessionRegistry';
import type { AssignmentState, DispatchOutcome, DispatchRequest, ResearchAssignment, ResearchPlatformAdapter, ResearchProject, ResearchResponse, ResearchSession, ResponseVia, SessionTransport, UncertainCause } from './types';

export interface DispatcherDeps {
  repo: ResearchRepository;
  sessions: Pick<SessionRegistry, 'record'>;
  adapters: Record<SessionTransport, ResearchPlatformAdapter>;
  gate?: SessionGate;
  now?: () => number;
  newId?: () => string;
  onChange?: (a: ResearchAssignment) => void;
  /** Asked right before a request leaves (after any queueing). false: leave it pending, unsent. */
  mayStart?: (a: ResearchAssignment) => Promise<boolean>;
}

const RESENDABLE: AssignmentState[] = ['uncertain', 'failed', 'incomplete', 'needs_user'];
const PASTEABLE: AssignmentState[] = ['pending', 'needs_user', 'uncertain', 'failed', 'incomplete'];

export const RESTART_MESSAGE = 'The extension stopped while waiting for this answer. The platform may have received the prompt; send it again only if you are sure, or paste the answer.';

/**
 * Sends one assignment to its session and records the outcome.
 *
 * Idempotency: the assignment is saved as `sending` (attempt counted) before
 * the request leaves, and answer + assignment are saved together after. An
 * assignment found in `sending` after a restart becomes `uncertain`, and an
 * uncertain assignment is sent again only with an explicit confirmation.
 */
export class AssignmentDispatcher {
  private readonly inFlight = new Map<string, AbortController>();
  /** Why an in-flight request was cancelled, when the caller said (e.g. the round deadline). */
  private readonly cancelReasons = new Map<string, { cause: UncertainCause; message: string }>();
  private readonly gate: SessionGate;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly d: DispatcherDeps) {
    this.gate = d.gate ?? new SessionGate();
    this.now = d.now ?? Date.now;
    this.newId = d.newId ?? (() => crypto.randomUUID());
  }

  isInFlight(id: string): boolean {
    return this.inFlight.has(id);
  }

  /**
   * Claims the assignment synchronously, before any await, so two callers can
   * never both act on it. Every mutating operation goes through here.
   */
  private async claimed<T>(id: string, busyMessage: string, fn: (ctrl: AbortController) => Promise<T>): Promise<T> {
    if (this.inFlight.has(id)) throw new AgentError('INVALID_STATE', busyMessage);
    const ctrl = new AbortController();
    this.inFlight.set(id, ctrl);
    try {
      return await fn(ctrl);
    } finally {
      this.inFlight.delete(id);
      this.cancelReasons.delete(id);
    }
  }

  dispatch(id: string): Promise<ResearchAssignment> {
    return this.claimed(id, 'This assignment is already being sent.', async (ctrl) => {
      const a = await this.load(id);
      if (a.state === 'sending') throw new AgentError('INVALID_STATE', 'This assignment is already being sent.');
      if (a.state !== 'pending') throw new AgentError('INVALID_STATE', `This assignment is ${a.state.replace('_', ' ')}; it is not sent again automatically.`);
      return this.send(a, ctrl);
    });
  }

  /** Sends again after a failed, cut-off or uncertain attempt. Uncertain needs `confirmDuplicate`. */
  resend(id: string, opts: { confirmDuplicate?: boolean } = {}): Promise<ResearchAssignment> {
    return this.claimed(id, 'This assignment is already being sent.', async (ctrl) => {
      const a = await this.load(id);
      if (a.state === 'sending') throw new AgentError('INVALID_STATE', 'This assignment is already being sent.');
      if (!RESENDABLE.includes(a.state)) throw new AgentError('INVALID_STATE', `A ${a.state} assignment cannot be sent again.`);
      if (a.state === 'uncertain' && !opts.confirmDuplicate) {
        throw new AgentError('INVALID_STATE', 'The platform may already have received this prompt. Confirm to send it again (it may be answered twice), or paste the answer instead.');
      }
      return this.send(a, ctrl);
    });
  }

  private async send(a: ResearchAssignment, ctrl: AbortController): Promise<ResearchAssignment> {
    const project = await this.d.repo.getProject(a.projectId);
    if (!project) throw new AgentError('NOT_FOUND', 'Research project not found.');
    let session;
    try {
      session = await this.d.sessions.record(a.sessionId);
    } catch {
      return this.apply(a, { status: 'failed', message: 'This research session no longer exists.', retryable: false });
    }
    if (!session.enabled) return this.apply(a, { status: 'needs_user', reason: `${session.name} is disabled. Enable it in Settings, or paste the answer.` });

    const adapter = this.d.adapters[session.transport];
    const messages = this.messages(project, a, await this.prior(a));
    const req = { assignmentId: a.id, idempotencyKey: a.idempotencyKey, messages, signal: ctrl.signal };
    const via = viaOf(session);
    if (session.transport === 'manual') return this.apply(a, await adapter.dispatch(session, req), via);

    // Context budget (#6, #133: characters and/or estimated tokens): an over-long request is refused here, before anything leaves. Nothing is shortened.
    const overflow = contextOverflow(messages, session.api, session.platform, this.now());
    if (overflow) {
      a.state = 'needs_user';
      a.overflow = overflow;
      a.error = overflowMessage(overflow, session.name);
      delete a.uncertainCause;
      a.updatedAt = this.now();
      await this.save(a);
      return a;
    }

    // PERF-14: the base URL's origin lets the gate cap a local model server (localhost, *.local) on its own.
    const outcome = await this.gate.run(session.id, async (): Promise<DispatchOutcome | null> => {
      // Paused, stopped or cancelled while queued: nothing was sent, so it stays pending.
      if (ctrl.signal.aborted || (this.d.mayStart && !(await this.d.mayStart(a)))) return null;
      // Write-ahead: from here on the platform may receive the prompt.
      a.state = 'sending';
      a.attempts += 1;
      delete a.error;
      delete a.uncertainCause;
      delete a.overflow;
      delete a.providerReply;
      a.updatedAt = this.now();
      await this.save(a);
      try {
        return await adapter.dispatch(session, req);
      } catch (err) {
        return { status: 'uncertain', message: `Sending failed unexpectedly (${err instanceof Error ? err.message : String(err)}); the platform may have received the prompt.`, cause: 'unexpected' };
      }
    }, session.api?.baseUrl);
    // Cancelled by the round deadline (or another stated reason): say so, keep it uncertain.
    const why = this.cancelReasons.get(a.id);
    if (why && outcome?.status === 'uncertain' && outcome.cause === 'cancelled') {
      outcome.cause = why.cause;
      outcome.message = `${why.message} ${outcome.message}`;
    }
    if (!outcome) {
      if (a.state !== 'pending') {
        // A re-send that did not start: back to pending so it can be sent (or pasted) later.
        a.state = 'pending';
        a.updatedAt = this.now();
        await this.save(a);
      }
      return a;
    }
    return this.apply(a, outcome, via);
  }

  /** Stores an answer the user copied from the platform (manual relay, or instead of a re-send). */
  submitManual(id: string, text: string): Promise<ResearchAssignment> {
    return this.claimed(id, 'Wait for the current attempt to finish, or cancel it, before pasting an answer.', async () => {
      const a = await this.load(id);
      if (!PASTEABLE.includes(a.state)) throw new AgentError('INVALID_STATE', `A ${a.state} assignment does not take an answer.`);
      const checked = checkManualAnswer(text);
      if ('error' in checked) throw new AgentError('INVALID_ACTION', checked.error);
      const r: ResearchResponse = { id: this.newId(), projectId: a.projectId, assignmentId: a.id, sessionId: a.sessionId, text: checked.text, finishReason: 'manual', receivedAt: this.now() };
      // A pasted answer came from the session's chat (manual relay) or, for an API session, from outside any chat we track.
      const session = await this.d.sessions.record(a.sessionId).catch(() => undefined);
      if (session) r.via = viaOf(session);
      a.state = 'completed';
      a.responseId = r.id;
      delete a.error;
      delete a.uncertainCause;
      delete a.overflow;
      a.updatedAt = this.now();
      await this.d.repo.putAssignmentWithResponse(a, r);
      this.d.onChange?.(a);
      return a;
    });
  }

  skip(id: string): Promise<ResearchAssignment> {
    return this.claimed(id, 'Cancel the current attempt before skipping.', async () => {
      const a = await this.load(id);
      if (a.state === 'sending') throw new AgentError('INVALID_STATE', 'Cancel the current attempt before skipping.');
      if (a.state === 'completed' || a.state === 'skipped') throw new AgentError('INVALID_STATE', `This assignment is already ${a.state}.`);
      a.state = 'skipped';
      a.updatedAt = this.now();
      await this.save(a);
      return a;
    });
  }

  /**
   * The text the user pastes into the platform's own chat for a manual relay.
   * The first message to a session carries its instructions (web chats have
   * no system prompt); later ones only the request, since the chat keeps history.
   */
  async relayText(id: string): Promise<{ text: string; openUrl?: string; firstMessage: boolean; recapped?: number }> {
    const a = await this.load(id);
    const project = await this.d.repo.getProject(a.projectId);
    if (!project) throw new AgentError('NOT_FOUND', 'Research project not found.');
    const prior = await this.prior(a);
    const messages = this.messages(project, a, prior);
    const system = messages[0]?.role === 'system' ? (messages[0].content as string) : '';
    const session = await this.d.sessions.record(a.sessionId).catch(() => undefined);
    const openUrl = session?.conversationUrl;
    const firstMessage = prior.length === 0;
    if (firstMessage) return { text: system ? `${system}\n\n---\n\n${a.prompt}` : a.prompt, firstMessage, ...(openUrl && { openUrl }) };
    // Earlier rounds the chat receiving this message has not seen are carried in full (#23).
    const chat = { transport: 'manual' as const, ...(openUrl && { conversationUrl: openUrl }) };
    const { unseen, fresh: includeSystem } = unseenBy(prior, chat);
    if (!unseen.length) return { text: a.prompt, firstMessage, ...(openUrl && { openUrl }) };
    return { text: recapRelayText({ system, unseen, prompt: a.prompt, includeSystem }), firstMessage: includeSystem, recapped: unseen.length, ...(openUrl && { openUrl }) };
  }

  /**
   * Stops waiting. The outcome is recorded as uncertain: the prompt may have
   * been received. `reason` labels why (e.g. the round deadline passed).
   */
  cancel(id: string, reason?: { cause: UncertainCause; message: string }): boolean {
    const c = this.inFlight.get(id);
    if (c && reason) this.cancelReasons.set(id, reason);
    c?.abort();
    return !!c;
  }

  /** After a worker restart: nothing is in flight, so `sending` means the result is unknown. */
  async recover(): Promise<number> {
    const stuck = await this.d.repo.listAssignmentsByState('sending');
    for (const a of stuck) {
      if (this.inFlight.has(a.id)) continue;
      a.state = 'uncertain';
      a.uncertainCause = 'restart';
      a.error = RESTART_MESSAGE;
      a.updatedAt = this.now();
      await this.save(a);
    }
    return stuck.length;
  }

  private async load(id: string): Promise<ResearchAssignment> {
    const a = await this.d.repo.getAssignment(id);
    if (!a) throw new AgentError('NOT_FOUND', 'Assignment not found.');
    return a;
  }

  private async save(a: ResearchAssignment): Promise<void> {
    await this.d.repo.putAssignment(a);
    this.d.onChange?.(a);
  }

  /** The conversation to send: researcher or coordinator, with earlier exchanges replayed. */
  private messages(project: ResearchProject, a: ResearchAssignment, prior: PriorExchange[]): DispatchRequest['messages'] {
    if (a.kind !== 'coordinate') return researcherMessages(project, prior, a.prompt);
    const researchers = project.researcherIds.map((id) => ({ name: project.sessionNames[id] ?? id }));
    return coordinatorMessages({ title: project.title, question: project.question, maxRounds: project.maxRounds, researchers }, prior, a.prompt);
  }

  /** Completed exchanges of the same kind with the same session in this project, in round order (see context.ts). */
  private async prior(a: ResearchAssignment): Promise<ContextExchange[]> {
    const detail = await this.d.repo.detail(a.projectId);
    return detail ? priorExchanges(detail, a) : [];
  }

  private async apply(a: ResearchAssignment, o: DispatchOutcome, via?: ResponseVia): Promise<ResearchAssignment> {
    a.updatedAt = this.now();
    if (o.status === 'completed' || o.status === 'incomplete') {
      const r: ResearchResponse = { id: this.newId(), projectId: a.projectId, assignmentId: a.id, sessionId: a.sessionId, text: o.text, finishReason: o.finishReason, receivedAt: this.now(), ...(via && { via }) };
      if (o.status === 'completed') {
        if (o.citations?.length) r.citations = o.citations;
        if (o.usage) r.usage = o.usage;
        a.state = 'completed';
        delete a.error;
      } else {
        a.state = 'incomplete';
        a.error = o.finishReason === 'length' ? 'The answer was cut off (length limit).' : o.finishReason === 'content_filter' ? 'The platform filtered the answer.' : 'The answer did not finish normally.';
      }
      a.responseId = r.id;
      await this.d.repo.putAssignmentWithResponse(a, r);
      this.d.onChange?.(a);
      return a;
    }
    if ((o.status === 'uncertain' || o.status === 'failed' || o.status === 'context_overflow') && o.reply) a.providerReply = o.reply;
    if (o.status === 'context_overflow') {
      // Explicit overflow state (#6): not answered, nothing shortened; the user decides.
      const name = (await this.d.sessions.record(a.sessionId).catch(() => undefined))?.name ?? 'The platform';
      a.state = 'needs_user';
      a.overflow = { source: 'provider', measuredChars: o.measuredChars, messages: o.messages, at: this.now() };
      a.error = overflowMessage(a.overflow, name);
      await this.save(a);
      return a;
    }
    a.state = o.status;
    a.error = o.status === 'needs_user' ? o.reason : o.message;
    if (o.status === 'uncertain' && o.cause) a.uncertainCause = o.cause;
    await this.save(a);
    return a;
  }
}

function viaOf(session: Pick<ResearchSession, 'transport' | 'conversationUrl'>): ResponseVia {
  return session.transport === 'manual' && session.conversationUrl ? { transport: 'manual', conversationUrl: session.conversationUrl } : { transport: session.transport };
}
