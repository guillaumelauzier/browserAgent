import type { ApprovalRequest } from '../../shared/types/messages';
import { newId } from '../../shared/util/id';

export interface ApprovalOutcome {
  approved: boolean;
  reason: 'approved' | 'rejected' | 'timeout' | 'cancelled';
}

type Listener = (e: { type: 'requested'; approval: ApprovalRequest } | { type: 'resolved'; id: string; approved: boolean }) => void;

interface Pending {
  request: ApprovalRequest;
  resolve: (o: ApprovalOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Queues human approvals. An approval that is not answered before it expires
 * is treated as rejected — silence never means consent.
 *
 * Note: pending approvals are in-memory. If the service worker is terminated
 * the awaiting action is lost too (it never executed), which is the safe
 * failure mode. The M2 orchestrator persists task state so the step can be
 * re-proposed after restart.
 */
export class ApprovalManager {
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<Listener>();

  constructor(private readonly now: () => number = Date.now) {}

  onChange(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  list(): ApprovalRequest[] {
    this.expireDue();
    return [...this.pending.values()].map((p) => p.request);
  }

  request(input: Omit<ApprovalRequest, 'id' | 'createdAt' | 'expiresAt'>, timeoutMs: number): { id: string; outcome: Promise<ApprovalOutcome> } {
    const id = newId('apr_');
    const createdAt = this.now();
    const request: ApprovalRequest = { ...input, id, createdAt, expiresAt: createdAt + timeoutMs };
    const outcome = new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => this.settle(id, { approved: false, reason: 'timeout' }), timeoutMs);
      this.pending.set(id, { request, resolve, timer });
    });
    this.emit({ type: 'requested', approval: request });
    return { id, outcome };
  }

  /**
   * Returns false when the id is unknown (already resolved or expired), or
   * when the answer arrives at or after `expiresAt`: timers can fire late (a
   * suspended service worker, a busy event loop), but an expired request is
   * settled as a timeout, never approved.
   */
  resolve(id: string, approved: boolean): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    if (this.now() >= p.request.expiresAt) {
      this.settle(id, { approved: false, reason: 'timeout' });
      return false;
    }
    // Only a literal `true` approves: the answer crosses a message boundary, and
    // a malformed value ("false", 1, an object) must fail closed (#13).
    const yes = (approved as unknown) === true;
    return this.settle(id, { approved: yes, reason: yes ? 'approved' : 'rejected' });
  }

  /** Settles every request whose deadline has passed (call on wake-up or before listing). */
  expireDue(): number {
    let n = 0;
    for (const [id, p] of [...this.pending]) {
      if (this.now() >= p.request.expiresAt) {
        this.settle(id, { approved: false, reason: 'timeout' });
        n++;
      }
    }
    return n;
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, { approved: false, reason: 'cancelled' });
  }

  private settle(id: string, outcome: ApprovalOutcome): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.resolve(outcome);
    this.emit({ type: 'resolved', id, approved: outcome.approved });
    return true;
  }

  private emit(e: Parameters<Listener>[0]): void {
    for (const l of this.listeners) l(e);
  }
}
