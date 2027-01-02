/**
 * #538: is a step really done when the model says so?
 *
 * Code decides from what was done in the step and what the page shows. The model's own words are only ever used
 * against it: text it quotes must exist, and its claim alone never makes a step done.
 *
 * | Uncertainty | When | What happens |
 * | low    | the step acted, the page confirmed it, and no new problem is shown; or a step that only reads, with no false quote | accepted |
 * | medium | a step that should change something changed nothing, its last action failed or showed no effect, or a new problem is on the page | one independent reading of the page |
 * | high   | the check of the last action failed, or the claim quotes text that is nowhere | not accepted |
 *
 * The last step of a plan is read a second time in any case: its actions can all have worked and the goal still be missed.
 */
import type { ActionResult } from '../../shared/types/results';
import { READ_ONLY_ACTION_TYPES } from '../tools/browserTools';

export type Uncertainty = 'low' | 'medium' | 'high';

export interface ClaimAssessment {
  uncertainty: Uncertainty;
  /** For the owner and the model. May quote the page: kept on this device like the rest of the task's log. */
  reason: string;
}

export interface ClaimInput {
  description: string;
  evidence: string;
  /** The step's results so far, in order. */
  results: readonly ActionResult[];
  /** Everything known to have been seen: the page now, earlier reads, results, and the owner's own words. */
  seen: string;
  /** Visible text before the step's first change, when it was read. */
  before?: string;
  /** Visible text now. Absent when the page could not be read. */
  now?: string;
  /** The evidence is the model's reading of a screenshot taken after the last action. */
  visual?: boolean;
}

/** Lower case, one space, straight quotes: how quotes and page text are compared. */
export const plain = (s: string): string => s.normalize('NFKC').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();

const QUOTE = /"([^"]{2,300})"|\u201C([^\u201D]{2,300})\u201D|\u00AB\s*([^\u00BB]{2,300}?)\s*\u00BB/g;

/** What the evidence quotes word for word. Single quotes are left out: they are mostly apostrophes. */
export function quotesIn(evidence: string): string[] {
  return [...evidence.matchAll(QUOTE)].map((m) => (m[1] ?? m[2] ?? m[3])!.trim()).filter((q) => /[\p{L}\p{N}]/u.test(q));
}

/** Whether `quote` was seen. An ellipsis splits it; a closing full stop or comma belongs to the sentence around it. */
export function wasSeen(quote: string, seen: string): boolean {
  const all = plain(seen);
  const parts = quote.split(/\u2026|\.{3}/).map((p) => plain(p).replace(/[.,;:!]+$/, '')).filter(Boolean);
  return parts.length > 0 && parts.every((p) => all.includes(p));
}

/** Steps that look something up or decide: they need no change on the page. */
const LOOKS_ONLY =
  /^\s*(?:[\w -]{1,30}:\s*)?(?:(?:first|then|next|finally|now|please)[,\s]+)*(?:read|find|look|check|see|view|watch|review|inspect|examine|compare|identify|determine|decide|pick out|work out|figure out|count|note|record|remember|collect|gather|extract|list|get|learn|confirm|verify|make sure|ensure|validate|wait|observe|understand|analy[sz]e|summari[sz]e|describe|report|tell|answer|scroll|locate|search|open|go|navigate|visit|return|stay|if)\b/i;

/** Whether the words of a step call for a change that the browser would have seen. */
export const callsForChange = (description: string): boolean => !LOOKS_ONLY.test(description);

/** Words of a page that reports a problem (English, French, German, Spanish). A hint for a closer look, never proof. */
const PROBLEM =
  /\b(?:errors?|failed|failure|invalid|incorrect|required|unable|unavailable|cannot|can't|couldn't|could not|try again|denied|rejected|declined|expired|sold out|nothing (?:was|has been)|no changes? (?:was|were)|not (?:been )?(?:saved|stored|sent|placed|added|created|updated|deleted|removed|found|available|allowed|possible|submitted|completed|booked|applied)|erreur|échec|échoué|invalide|obligatoire|impossible|refusé|réessayez|fehler|fehlgeschlagen|ungültig|erforderlich|nicht (?:gespeichert|gesendet|möglich|gefunden|verfügbar)|erneut|abgelehnt|incorrecto|inválido|obligatorio|no se (?:pudo|ha podido|guardó|envió)|inténtelo)\b/i;

const lines = (text: string): string[] => text.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);

/** Lines that the page shows now and did not show before, for the model (bounded). */
export function newLines(before: string | undefined, now: string | undefined, max = 400): string {
  if (!now || before === undefined) return '';
  const old = new Set(lines(before).map(plain));
  return lines(now).filter((l) => !old.has(plain(l))).join(' | ').slice(0, max);
}

/** The first line that reports a problem and was not there before the step. Nothing when the page before is not known. */
export function newProblem(before: string | undefined, now: string | undefined): string | undefined {
  if (!now || before === undefined) return undefined;
  const old = new Set(lines(before).map(plain));
  return lines(now).find((l) => !old.has(plain(l)) && PROBLEM.test(l))?.slice(0, 200);
}

const changes = (rs: readonly ActionResult[]) => rs.filter((r) => !READ_ONLY_ACTION_TYPES.has(r.action.type));

export function assessClaim(c: ClaimInput): ClaimAssessment {
  const high = (reason: string): ClaimAssessment => ({ uncertainty: 'high', reason });
  const medium = (reason: string): ClaimAssessment => ({ uncertainty: 'medium', reason });
  if (c.evidence.trim().length < 3) return high('The claim gives no evidence.');
  const last = c.results.at(-1);
    if (last?.verification.status === 'failed') return high(`The check of the last action failed: ${last.verification.evidence.join('; ')}.`);
  if (c.visual && last?.success !== false) return { uncertainty: 'low', reason: 'Seen on a screenshot taken after the last action.' };
  const missing = quotesIn(c.evidence).find((q) => !wasSeen(q, c.seen));
  if (missing) return high(`The claim quotes "${missing.slice(0, 120)}", which is not on the page.`);
  // A failed action may still have worked (the button is gone because it was pressed): only the page can tell.
  if (last && !last.success) return medium(`The last action failed (${last.error?.code ?? 'unknown error'}).`);
  const problem = newProblem(c.before, c.now);
  const done = changes(c.results).filter((r) => r.success);
  if (problem && done.length) return medium(`The page now shows: "${problem}".`);
  const lastChange = done.at(-1);
  if (lastChange && lastChange === last && lastChange.verification.status === 'no_observable_change') return medium('The last action changed nothing visible.');
  if (done.some((r) => r.verification.status === 'verified')) return { uncertainty: 'low', reason: 'The step acted and the browser confirmed it.' };
  if (done.length) return medium('No action of this step was confirmed by the browser.');
  if (callsForChange(c.description)) return medium('Nothing was done in this step.');
  return { uncertainty: 'low', reason: 'The step only reads, and nothing contradicts the claim.' };
}
