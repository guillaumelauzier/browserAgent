import { AgentError } from '../shared/types/results';
import { checkManualAnswer } from './adapters/ManualAdapter';
import { SessionGate } from './adapters/SessionGate';
import { researcherMessages, type PriorExchange } from './prompts';
import type { ResearchRepository } from './ResearchRepository';
import type { SessionRegistry } from './SessionRegistry';
import type { AssignmentState, DispatchOutcome, ResearchAssignment, ResearchPlatformAdapter, ResearchResponse, SessionTransport } from './types';

export interface DispatcherDeps {
  repo: ResearchRepository;
  sessions: Pick<SessionRegistry, 'record'>;
  adapters: Record<SessionTransport, ResearchPlatformAdapter>;
  gate?: SessionGate;
  now?: () => number;
  newId?: () => string;
  onChange?: (a: ResearchAssignment) => void;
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

  async dispatch(id: string): Promise<ResearchAssignment> {
    const a = await this.load(id);
    if (this.inFlight.has(id) || a.state === 'sending') throw new AgentError('INVALID_STATE', 'This assignment is already being sent.');
    if (a.state !== 'pending') throw new AgentError('INVALID_STATE', `This assignment is ${a.state.replace('_', ' ')}; it is not sent again automatically.`);
    const ctrl = new AbortController();
    this.inFlight.set(id, ctrl);
    try {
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
      const messages = researcherMessages(project, await this.prior(a), a.prompt);
      const req = { assignmentId: a.id, idempotencyKey: a.idempotencyKey, messages, signal: ctrl.signal };
      if (session.transport === 'manual') return this.apply(a, await adapter.dispatch(session, req));

      // Write-ahead: from here on the platform may receive the prompt.
      a.state = 'sending';
      a.attempts += 1;
      delete a.error;
      a.updatedAt = this.now();
      await this.save(a);
      let outcome: DispatchOutcome;
      try {
        outcome = await this.gate.run(session.id, () => adapter.dispatch(session, req));
      } catch (err) {
        outcome = { status: 'uncertain', message: `Sending failed unexpectedly (${err instanceof Error ? err.message : String(err)}); the platform may have received the prompt.` };
      }
      return await this.apply(a, outcome);
    } finally {
      this.inFlight.delete(id);
    }
  }

  /** Sends again after a failed, cut-off or uncertain attempt. Uncertain needs `confirmDuplicate`. */
  async resend(id: string, opts: { confirmDuplicate?: boolean } = {}): Promise<ResearchAssignment> {
    const a = await this.load(id);
    if (this.inFlight.has(id) || a.state === 'sending') throw new AgentError('INVALID_STATE', 'This assignment is already being sent.');
    if (!RESENDABLE.includes(a.state)) throw new AgentError('INVALID_STATE', `A ${a.state} assignment cannot be sent again.`);
    if (a.state === 'uncertain' && !opts.confirmDuplicate) {
      throw new AgentError('INVALID_STATE', 'The platform may already have received this prompt. Confirm to send it again (it may be answered twice), or paste the answer instead.');
    }
    a.state = 'pending';
    a.updatedAt = this.now();
    await this.save(a);
    return this.dispatch(id);
  }

  /** Stores an answer the user copied from the platform (manual relay, or instead of a re-send). */
  async submitManual(id: string, text: string): Promise<ResearchAssignment> {
    const a = await this.load(id);
    if (this.inFlight.has(id) || a.state === 'sending') throw new AgentError('INVALID_STATE', 'Wait for the current attempt to finish, or cancel it, before pasting an answer.');
    if (!PASTEABLE.includes(a.state)) throw new AgentError('INVALID_STATE', `A ${a.state} assignment does not take an answer.`);
    const checked = checkManualAnswer(text);
    if ('error' in checked) throw new AgentError('INVALID_ACTION', checked.error);
    const r: ResearchResponse = { id: this.newId(), projectId: a.projectId, assignmentId: a.id, sessionId: a.sessionId, text: checked.text, finishReason: 'manual', receivedAt: this.now() };
    a.state = 'completed';
    a.responseId = r.id;
    delete a.error;
    a.updatedAt = this.now();
    await this.d.repo.putAssignmentWithResponse(a, r);
    this.d.onChange?.(a);
    return a;
  }

  async skip(id: string): Promise<ResearchAssignment> {
    const a = await this.load(id);
    if (this.inFlight.has(id) || a.state === 'sending') throw new AgentError('INVALID_STATE', 'Cancel the current attempt before skipping.');
    if (a.state === 'completed' || a.state === 'skipped') throw new AgentError('INVALID_STATE', `This assignment is already ${a.state}.`);
    a.state = 'skipped';
    a.updatedAt = this.now();
    await this.save(a);
    return a;
  }

  /** Stops waiting. The outcome is recorded as uncertain: the prompt may have been received. */
  cancel(id: string): boolean {
    const c = this.inFlight.get(id);
    c?.abort();
    return !!c;
  }

  /** After a worker restart: nothing is in flight, so `sending` means the result is unknown. */
  async recover(): Promise<number> {
    const stuck = await this.d.repo.listAssignmentsByState('sending');
    for (const a of stuck) {
      if (this.inFlight.has(a.id)) continue;
      a.state = 'uncertain';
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

  /** Completed exchanges with the same session in this project, oldest first. */
  private async prior(a: ResearchAssignment): Promise<PriorExchange[]> {
    const detail = await this.d.repo.detail(a.projectId);
    if (!detail) return [];
    const answers = new Map(detail.responses.map((r) => [r.id, r.text]));
    return detail.assignments
      .filter((x) => x.id !== a.id && x.sessionId === a.sessionId && x.state === 'completed' && x.responseId && answers.has(x.responseId))
      .map((x) => ({ prompt: x.prompt, answer: answers.get(x.responseId!)! }));
  }

  private async apply(a: ResearchAssignment, o: DispatchOutcome): Promise<ResearchAssignment> {
    a.updatedAt = this.now();
    if (o.status === 'completed' || o.status === 'incomplete') {
      const r: ResearchResponse = { id: this.newId(), projectId: a.projectId, assignmentId: a.id, sessionId: a.sessionId, text: o.text, finishReason: o.finishReason, receivedAt: this.now() };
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
    a.state = o.status;
    a.error = o.status === 'needs_user' ? o.reason : o.message;
    await this.save(a);
    return a;
  }
}
