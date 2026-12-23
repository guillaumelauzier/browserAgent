/**
 * Checks a review against the map it was made from (#353). A review that cites
 * or quotes something the page did not show, or proposes copy that states a
 * new fact, is refused whole.
 */
import type { ContentItem, ContentMap, CopyPart, Evaluation, Proposal } from './contract';
import { SUPERLATIVE, VAGUE_PROOF, found } from './english';

/** Quoting is done by reference only, so the sentences themselves hold no quotation marks. */
const QUOTATION = /[“”„«»"]/;
const FACT = /[\p{N}%$€£¥@]|:\/\//u;

export const copyText = (parts: readonly CopyPart[]): string => parts.map((p) => ('blank' in p ? `[${p.blank}]` : 'from' in p ? p.text : p.words)).join('');
export const proposalText = (p: Proposal): string => (p.kind === 'copy' ? copyText(p.parts) : p.text);

export const itemsById = (map: ContentMap): ReadonlyMap<string, ContentItem> => new Map(map.items.map((i) => [i.id, i]));

/** Everything in the review that the map does not support; empty when it may be shown. */
export function evaluationProblems(map: ContentMap, evaluation: Evaluation): string[] {
  const items = itemsById(map);
  const problems: string[] = [];
  const check = (what: string, cites: readonly string[], sentences: readonly string[], needsEvidence = true) => {
    if (needsEvidence && !cites.length) problems.push(`${what} cites no evidence.`);
    if (cites.some((id) => !items.has(id))) problems.push(`${what} cites evidence that is not on the page.`);
    if (sentences.some((s) => !s.trim() || QUOTATION.test(s))) problems.push(`${what} has an empty sentence or quotes outside its evidence.`);
  };
  for (const a of evaluation.answers) check(`The answer about ${a.question}`, a.cites, [a.statement], a.verdict !== 'insufficient-evidence');
  const ids = new Set<string>();
  for (const r of evaluation.recommendations) {
    const what = `The recommendation ${r.code}`;
    if (ids.has(r.id)) problems.push(`${what} appears twice.`);
    ids.add(r.id);
    check(what, r.cites, [r.rationale, r.tradeoffs, r.priority.reason, r.experiment.metric, r.experiment.task]);
    if (!r.cites.includes(r.existing.evidenceId) || items.get(r.existing.evidenceId)?.quote !== r.existing.quote) problems.push(`${what} quotes copy that is not on the page.`);
    if (FACT.test(`${r.experiment.metric} ${r.experiment.task}`)) problems.push(`${what} predicts a number in its experiment.`);
    if (r.proposal.kind === 'layout') {
      if (QUOTATION.test(r.proposal.text) || FACT.test(r.proposal.text)) problems.push(`${what} states a fact in its layout change.`);
      continue;
    }
    if (!copyText(r.proposal.parts).trim()) problems.push(`${what} proposes no copy.`);
    for (const p of r.proposal.parts) {
      if ('from' in p) {
        if (!r.cites.includes(p.from) || !items.get(p.from)?.quote.includes(p.text)) problems.push(`${what} reuses copy that is not on the page.`);
      } else {
        const own = 'blank' in p ? p.blank : p.words;
        if (FACT.test(own) || found(SUPERLATIVE, own) || found(VAGUE_PROOF, own)) problems.push(`${what} proposes copy that states a fact not found on the page.`);
      }
    }
  }
  return problems;
}
