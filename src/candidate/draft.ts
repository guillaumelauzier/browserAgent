import { claimFor, type ClaimProblem } from './facts';
import { overlap, unmatchedRequirements, words } from './listing';
import { TEMPLATES } from './templates';
import { conflict, FACT_KINDS, type CandidateAttachment, type CandidateDraft, type CandidateFact, type DraftInput, type FactKind } from './types';

/**
 * Deterministic drafting (#342): no model. A plan chooses and orders verified
 * facts; rendering resolves each reference again through `claimFor`, so a
 * claim whose fact is gone, edited or no longer permitted is shown as missing
 * instead of being stated.
 */

export interface DraftChange {
  factId: string;
  kind: FactKind;
  op: 'kept' | 'moved' | 'left_out';
  reason?: ClaimProblem | 'excluded' | 'less_relevant';
}

export type DraftQuestion =
  /** No usable fact of this kind. */
  | { code: 'missing'; kind: FactKind }
  /** Facts of this kind exist, none is permitted for this document. */
  | { code: 'not_permitted'; kind: FactKind }
  | { code: Exclude<ClaimProblem, 'not_permitted'>; kind: FactKind; factId: string }
  /** The listing (untrusted) asks for something no usable fact mentions. */
  | { code: 'listing'; quote: string };

export interface DraftPlan {
  claims: CandidateDraft['claims'];
  attachments: CandidateDraft['attachments'];
  changes: DraftChange[];
  questions: DraftQuestion[];
}

type Usable = { fact: CandidateFact; words: ReadonlySet<string>; score: number };

/** Kinds whose order carries no chronology, so relevance may reorder them. */
const REORDERED: readonly FactKind[] = ['skill', 'qualification', 'portfolio'];
/** Kinds a letter picks from; the others appear only because the owner permitted them for letters. */
const LETTER_PICKS: readonly FactKind[] = ['employment', 'skill', 'qualification', 'portfolio', 'language'];
const LETTER_MAX = 5;
const ASKED: Record<CandidateDraft['kind'], readonly FactKind[]> = {
  cv: ['contact', 'employment', 'skill', 'qualification', 'language', 'work_eligibility'],
  cover_letter: ['contact', 'employment', 'work_eligibility'],
};

const byKind = (a: CandidateFact, b: CandidateFact) => FACT_KINDS.indexOf(a.kind) - FACT_KINDS.indexOf(b.kind);
/** The untailored order: by kind, employment newest first, the rest as entered. */
const standard = (a: CandidateFact, b: CandidateFact) =>
  byKind(a, b) || (a.kind === 'employment' ? b.effectiveDate.localeCompare(a.effectiveDate) : 0) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);

export function planDraft(input: DraftInput, facts: readonly CandidateFact[], attachments: readonly CandidateAttachment[], today: string): DraftPlan {
  const listing = words(input.listing);
  const base: Usable[] = [];
  const left = new Map<string, NonNullable<DraftChange['reason']>>();
  const questions: DraftQuestion[] = [];
  const ordered = [...facts].sort(standard);
  for (const fact of ordered) {
    const claim = claimFor(fact, input.kind, input.language, attachments, today);
    if ('text' in claim) {
      const w = words(claim.text);
      base.push({ fact, words: w, score: overlap(w, listing) });
      continue;
    }
    left.set(fact.id, claim.problem);
    if (claim.problem !== 'not_permitted' && !input.exclude.includes(fact.id)) questions.push({ code: claim.problem, kind: fact.kind, factId: fact.id });
  }

  let used = base.filter((u) => !input.exclude.includes(u.fact.id));
  for (const u of base) if (input.exclude.includes(u.fact.id)) left.set(u.fact.id, 'excluded');
  if (input.kind === 'cover_letter') {
    const pool = used.filter((u) => LETTER_PICKS.includes(u.fact.kind));
    const matching = pool.filter((u) => u.score > 0);
    const picks = new Set((matching.length ? matching : pool).sort((a, b) => b.score - a.score).slice(0, LETTER_MAX));
    for (const u of pool) if (!picks.has(u)) left.set(u.fact.id, 'less_relevant');
    used = used.filter((u) => picks.has(u) || !LETTER_PICKS.includes(u.fact.kind));
  }
  const before = used;
  used = [...used].sort((a, b) => byKind(a.fact, b.fact) || (REORDERED.includes(a.fact.kind) ? b.score - a.score : 0));

  for (const kind of ASKED[input.kind]) {
    if (base.some((u) => u.fact.kind === kind) || questions.some((q) => 'kind' in q && q.kind === kind)) continue;
    questions.push({ code: facts.some((f) => f.kind === kind) ? 'not_permitted' : 'missing', kind });
  }
  for (const quote of unmatchedRequirements(input.listing, base.map((u) => u.words))) questions.push({ code: 'listing', quote });

  return {
    claims: used.map((u) => ({ factId: u.fact.id, revision: u.fact.revision })),
    attachments: input.attachmentIds.flatMap((id) => attachments.filter((a) => a.id === id).map((a) => ({ attachmentId: a.id, sha256: a.sha256 }))),
    changes: ordered.map(({ id, kind }) => {
      const reason = left.get(id);
      if (reason) return { factId: id, kind, op: 'left_out', reason };
      const at = (list: Usable[]) => list.findIndex((u) => u.fact.id === id);
      return { factId: id, kind, op: at(before) === at(used) ? 'kept' : 'moved' };
    }),
    questions,
  };
}

export type DraftIssueCode = ClaimProblem | 'fact_deleted' | 'fact_changed' | 'attachment_deleted' | 'attachment_removed' | 'attachment_changed';
export interface DraftIssue {
  code: DraftIssueCode;
  factId?: string;
  attachmentId?: string;
}

/** `claim` lines name their fact; `job` lines come from the role and employer the owner typed; `missing` lines state nothing. */
export type DraftLine =
  | { role: 'heading' | 'template' | 'job'; text: string }
  | { role: 'claim'; text: string; factId: string }
  | { role: 'missing'; factId: string; code: DraftIssueCode };

export interface DraftView {
  lines: DraftLine[];
  issues: DraftIssue[];
  /** No issue: every claim is supported now and every attachment is the approved version. */
  ready: boolean;
}

export function renderDraft(d: Pick<CandidateDraft, 'kind' | 'language' | 'role' | 'employer' | 'claims' | 'attachments'>, facts: readonly CandidateFact[], attachments: readonly CandidateAttachment[], today: string): DraftView {
  const t = TEMPLATES[d.language];
  const issues: DraftIssue[] = [];
  const resolved = d.claims.map(({ factId, revision }): { kind?: FactKind; line: DraftLine } => {
    const f = facts.find((x) => x.id === factId);
    const claim = !f ? 'fact_deleted' : f.revision !== revision ? 'fact_changed' : claimFor(f, d.kind, d.language, attachments, today);
    if (typeof claim === 'object' && 'text' in claim) return { kind: f!.kind, line: { role: 'claim', text: claim.text, factId } };
    const code = typeof claim === 'object' ? claim.problem : claim;
    issues.push({ code, factId });
    return { ...(f && { kind: f.kind }), line: { role: 'missing', factId, code } };
  });
  for (const { attachmentId, sha256 } of d.attachments) {
    const a = attachments.find((x) => x.id === attachmentId);
    const code = !a ? 'attachment_deleted' : a.status === 'removed' ? 'attachment_removed' : a.status === 'changed' || a.sha256 !== sha256 ? 'attachment_changed' : undefined;
    if (code) issues.push({ code, attachmentId });
  }

  const lines: DraftLine[] = [];
  if (d.kind === 'cv') {
    let last: FactKind | undefined;
    for (const { kind, line } of resolved) {
      if (kind && kind !== last) lines.push({ role: 'heading', text: t.headings[kind] });
      last = kind ?? last;
      lines.push(line);
    }
  } else {
    const contact = resolved.filter((r) => r.kind === 'contact').map((r) => r.line);
    const rest = resolved.filter((r) => r.kind !== 'contact').map((r) => r.line);
    lines.push(...contact, { role: 'template', text: t.greeting }, { role: 'job', text: t.applying(d.role, d.employer) });
    if (rest.length) lines.push({ role: 'template', text: t.facts }, ...rest);
    lines.push({ role: 'template', text: t.closing });
  }
  return { lines, issues, ready: issues.length === 0 };
}

/** Plain text for the owner to take away; refused while any claim or attachment is unsupported. */
export function draftText(view: DraftView): string {
  if (!view.ready) throw conflict('This draft has claims or files that are no longer supported. Draft it again.');
  const out: string[] = [];
  // A letter starts with the contact lines, which are not a list.
  let list = false;
  for (const l of view.lines) {
    if (l.role === 'missing') continue;
    if (l.role === 'claim') out.push(list ? `- ${l.text}` : l.text);
    else {
      out.push(...(out.length ? [''] : []), l.text);
      list = true;
    }
  }
  return `${out.join('\n')}\n`;
}
