/**
 * Evidence review of a loop wave (#62): reads the wave's verified documents
 * (read-only, on the owner's request) and compares them with the rules of
 * ../evidenceReview.ts. Returns the result to the dashboard; nothing is
 * stored, logged or sent to a conversation, and no gate, prompt or "Next"
 * depends on it.
 */
import { followUpQuestions, gapLines, reviewCounts, reviewEvidence, type MissingAnswer, type ReviewDocument } from '../evidenceReview';
import type { DriveReadPort } from '../orchestration/deliveryReceipt';
import { toActionError } from '../../shared/types/results';
import { driveAccessDiagnostic } from './driveAccessDiagnostic';
import { SESSION_LABEL, type LoopAssignment, type LoopProjectDetail, type LoopRound } from './types';

export interface WaveReviewDocument {
  researcher: string;
  /** Document name, or the expected name when there is none yet. */
  name: string;
  state: 'read' | 'unread';
  /** Why it was not read, or what to know about it. Never an ID or URL. */
  note?: string;
}

export interface WaveReview {
  round: number;
  at: number;
  documents: WaveReviewDocument[];
  counts: string[];
  /** Researcher text: shown as text only. */
  openPoints: string[];
  questions: string[];
  truncated: boolean;
}

const READ_AT_ONCE = 3;
const MAX_POINTS = 20;

/** The newest round with at least one document. */
export function reviewableRound(detail: Pick<LoopProjectDetail, 'rounds' | 'assignments'>): LoopRound | undefined {
  return detail.rounds.filter((r) => detail.assignments.some((a) => a.roundId === r.id && a.artifact)).sort((a, b) => b.seq - a.seq)[0];
}

/** Google's Markdown export: pictures are embedded as data, and punctuation is escaped. */
const fromExport = (s: string) => s.replace(/^\[[^\]\n]*\]:\s*<?data:[^\n]*$/gm, '').replace(/\\([\\`*_{}[\]()#+\-.!~<>|=&$])/g, '$1');

async function readDocument(port: DriveReadPort, a: LoopAssignment): Promise<{ text?: string; note?: string }> {
  const f = a.artifact!;
  if (f.method !== 'drive_api') return { note: 'You confirmed this document yourself, so it was not read.' };
  try {
    const meta = await port.fileMeta(f.fileId);
    if (meta.trashed) return { note: 'The document is in the trash.' };
    // Only where it was verified: a file moved elsewhere since is not read.
    if (f.parents?.length && !f.parents.some((id) => meta.parents?.includes(id))) return { note: 'The document was moved after it was verified.' };
    const file = { id: f.fileId, mimeType: meta.mimeType };
    let text: string;
    try {
      text = port.readMarkdown ? fromExport(await port.readMarkdown(file)) : await port.readText(file);
    } catch (e) {
      if (!port.readMarkdown || toActionError(e).code === 'AUTH_REQUIRED') throw e;
      text = await port.readText(file);
    }
    return { text, ...(meta.modifiedTime && meta.modifiedTime !== f.modifiedTime && { note: 'Changed after it was verified; the current version was read.' }) };
  } catch (e) {
    const err = toActionError(e);
    return { note: driveAccessDiagnostic(err.code, err.details, 'The document').message };
  }
}

export async function reviewWave(detail: LoopProjectDetail, round: LoopRound, d: { port: DriveReadPort; now: () => number; label: (a: LoopAssignment) => string | undefined }): Promise<WaveReview> {
  const mine = detail.assignments.filter((a) => a.roundId === round.id).sort((a, b) => a.order - b.order);
  const label = (a: LoopAssignment) => a.exact?.researcherLabel ?? d.label(a) ?? SESSION_LABEL[a.agent];
  const results = new Map<string, { text?: string; note?: string }>();
  const queue = mine.filter((a) => a.artifact);
  await Promise.all(
    Array.from({ length: READ_AT_ONCE }, async () => {
      for (let a = queue.shift(); a; a = queue.shift()) results.set(a.id, await readDocument(d.port, a));
    }),
  );
  const documents: ReviewDocument[] = [];
  const missing: MissingAnswer[] = [];
  const rows = mine.map((a): WaveReviewDocument => {
    const r = results.get(a.id);
    const researcher = label(a);
    if (r?.text !== undefined) documents.push({ id: a.id, researcher, text: r.text });
    else if (!a.artifact) missing.push({ researcher, request: `The document of ${researcher} is missing. Finish and publish it, or say what is blocking it.`, reason: 'there is no verified document.' });
    return { researcher, name: a.artifact?.name ?? a.expectedFile, state: r?.text !== undefined ? 'read' : 'unread', ...((r?.note ?? (a.artifact ? undefined : 'No verified document yet.')) && { note: r?.note ?? 'No verified document yet.' }) };
  });
  const review = reviewEvidence({ documents, missing });
  return { round: round.seq, at: d.now(), documents: rows, counts: documents.length ? reviewCounts(review).split('\n') : [], openPoints: gapLines(review, MAX_POINTS), questions: followUpQuestions(review), truncated: review.truncated };
}
