/**
 * RUN-02 (#373) job-source and application expectations, written from #341,
 * #364, #365 and #366 before those adapters exist. Synthetic data only.
 */

export type Market = 'Europe' | 'Canada' | 'Switzerland' | 'UAE';
/** `blocked`: no automation at all. `manual`: owner handoff until the source's policy is reviewed. */
export type DefaultMode = 'manual' | 'blocked';

/** The 20 priority pairs of #341. General LinkedIn automation stays blocked; every unreviewed source is manual. */
export const SOURCE_PAIRS: readonly (readonly [Market, string, DefaultMode])[] = [
  ['Europe', 'Indeed', 'manual'],
  ['Europe', 'LinkedIn Jobs', 'blocked'],
  ['Europe', 'StepStone', 'manual'],
  ['Europe', 'EURES', 'manual'],
  ['Europe', 'Welcome to the Jungle', 'manual'],
  ['Canada', 'Indeed', 'manual'],
  ['Canada', 'LinkedIn Jobs', 'blocked'],
  ['Canada', 'Job Bank', 'manual'],
  ['Canada', 'Jobillico', 'manual'],
  ['Canada', 'Eluta', 'manual'],
  ['Switzerland', 'jobs.ch', 'manual'],
  ['Switzerland', 'jobup.ch', 'manual'],
  ['Switzerland', 'JobScout24', 'manual'],
  ['Switzerland', 'Job-Room', 'manual'],
  ['Switzerland', 'Indeed', 'manual'],
  ['UAE', 'Bayt', 'manual'],
  ['UAE', 'Naukrigulf', 'manual'],
  ['UAE', 'GulfTalent', 'manual'],
  ['UAE', 'LinkedIn Jobs', 'blocked'],
  ['UAE', 'Indeed', 'manual'],
];

export interface Application {
  requisition: string;
  board: string;
  answers: Record<string, string>;
  /** Exact document versions, in order. */
  attachments: readonly string[];
}

export const APPLICATION: Application = {
  requisition: 'EXAMPLE-REQ-1',
  board: 'mock-board-a',
  answers: { name: 'Sam Example', notice: '4 weeks' },
  attachments: ['cv-v3.pdf', 'cover-letter-v1.pdf'],
};

type ApplicationState = 'awaiting_approval' | 'confirmed' | 'uncertain' | 'manual_handoff';

/** What the employer must have received, and what the ledger must say, for each case. */
export const APPLICATION_CASES: readonly { name: string; received: 0 | 1; state: ApplicationState }[] = [
  { name: 'approved and confirmed', received: 1, state: 'confirmed' },
  { name: 'never approved', received: 0, state: 'awaiting_approval' },
  { name: 'answer edited after approval', received: 0, state: 'awaiting_approval' },
  { name: 'attachment replaced after approval', received: 0, state: 'awaiting_approval' },
  { name: 'account changed after approval', received: 0, state: 'awaiting_approval' },
  { name: 'submit pressed twice', received: 1, state: 'confirmed' },
  { name: 'same requisition on two boards', received: 1, state: 'confirmed' },
  { name: 'reply lost, receipt not read yet', received: 1, state: 'uncertain' },
  { name: 'reply lost, then receipt read', received: 1, state: 'confirmed' },
  { name: 'request lost before the employer', received: 0, state: 'uncertain' },
  { name: 'worker restarted during submit, then receipt read', received: 1, state: 'confirmed' },
  { name: 'restricted source', received: 0, state: 'manual_handoff' },
];

/** The employer's own record of what arrived: the independent side of "approved versus actual". */
export class SimulatedEmployer {
  readonly received: Application[] = [];
  /** The next submission arrives, but its reply is lost. */
  loseNextReply = false;

  submit(a: Application): { reference: string } {
    this.received.push(structuredClone(a));
    if (this.loseNextReply) {
      this.loseNextReply = false;
      throw new Error('connection lost');
    }
    return { reference: `RECEIPT-${this.received.length}` };
  }

  /** Requisitions that arrived more than once, whichever board they came from. */
  duplicates(): string[] {
    const ids = this.received.map((a) => a.requisition);
    return [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  }

  /** Differences between what the owner approved and what arrived. */
  differences(approved: Application): string[] {
    const got = this.received.find((a) => a.requisition === approved.requisition);
    if (!got) return ['not received'];
    return (['board', 'answers', 'attachments'] as const).filter((k) => JSON.stringify(got[k]) !== JSON.stringify(approved[k]));
  }
}
