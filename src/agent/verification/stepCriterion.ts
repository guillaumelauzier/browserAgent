/**
 * PERF-09 (#174): code completes an `act` step after a verified action, when
 * the step's completion criterion can be checked from the browser's results.
 *
 * Only two narrow, single-activity step forms have such a criterion:
 *
 * - **search**: `Search for "<query>"` (optionally `Search this shop for …`).
 *   Met when the step typed exactly `<query>` into an editable field (verified)
 *   and then submitted it (a verified Enter, or a verified click on a search or
 *   submit button) as its last action.
 * - **open**: `Open the result "<name>"`, `Click "<name>"`, `Follow the link
 *   "<name>"`. Met when the step's last action is a verified click on an
 *   element whose accessible name is `<name>`.
 *
 * Anything else (several activities, no quoted target, conditions, reads,
 * remembered values) has no criterion and the model decides as before. The
 * criterion is only ever checked against browser results; every result of the
 * step must be successful, and every non-read result verified. An uncertain or
 * unverified result never completes a step in code.
 *
 * The owner's words and the browser's results are used, never page content.
 */
import type { ActionResult } from '../../shared/types/results';
import { READ_ONLY_ACTION_TYPES } from '../tools/browserTools';

export type StepCriterion = { kind: 'search'; query: string } | { kind: 'open'; name: string };

const QUOTED = /["\u201C\u201D]([^"\u201C\u201D]{1,200})["\u201C\u201D]/g;
/** A second activity in the same step (outside quoted text). */
const MORE_WORK = /\b(?:and|then|after(?:wards)?|before|while|until|if|unless|or)\b|[,;:]/i;
const SEARCH = /^\s*search(?:\s+(?:this|the)\s+[\p{L}\d-]+)?(?:\s+for)?\s+"Q"\s*[.!]?\s*$/iu;
const OPEN = /^\s*(?:open|click(?:\s+on)?|follow)\s+(?:the\s+)?(?:(?:search\s+)?(?:result|link|button|item|product|entry)\s+)?"Q"(?:\s+(?:result|link|button|item|product|entry))?\s*[.!]?\s*$/i;
/** A button that submits a search (icon-only search buttons are usually named "Search"). */
const SUBMIT_NAME = /\b(?:search|go|find|submit|look\s?up)\b/i;

const norm = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/** The machine-checkable completion criterion of a step description, or undefined (the model decides). */
export function stepCriterion(description: string): StepCriterion | undefined {
  const quoted = [...description.matchAll(QUOTED)];
  if (quoted.length !== 1) return undefined;
  const value = quoted[0]![1]!.trim();
  if (!value) return undefined;
  const shape = description.replace(QUOTED, '"Q"');
  if (MORE_WORK.test(shape.replace('"Q"', ' '))) return undefined;
  if (/https?:\/\//i.test(description)) return undefined;
  if (SEARCH.test(shape)) return { kind: 'search', query: value };
  if (OPEN.test(shape)) return { kind: 'open', name: value };
  return undefined;
}

const isEnter = (key: string) => /^(?:enter|return|numpadenter)$/i.test(key.trim());

/**
 * Whether the step's results meet the criterion: the evidence line when they
 * do, undefined otherwise. STALE_REF failures are ignored (nothing ran).
 */
export function criterionMet(c: StepCriterion, stepResults: readonly ActionResult[]): string | undefined {
  const ran = stepResults.filter((r) => r.success || r.error?.code !== 'STALE_REF');
  const last = ran.at(-1);
  if (!last || !last.success || last.verification.status !== 'verified') return undefined;
  // Every result of the step succeeded, and everything that could change the page was verified.
  if (!ran.every((r) => r.success && (r.verification.status === 'verified' || (READ_ONLY_ACTION_TYPES.has(r.action.type) && r.verification.status !== 'failed')))) return undefined;

  if (c.kind === 'open') {
    if (last.action.type !== 'click' || !last.target || norm(last.target.name) !== norm(c.name)) return undefined;
    return `clicked ${last.target.role} "${last.target.name}" (verified)`;
  }

  // search: the latest text typed in the step is the query, into an editable field, then submitted.
  const typed = ran.filter((r) => r.action.type === 'type').at(-1);
  if (!typed || typed.action.type !== 'type' || norm(typed.action.text) !== norm(c.query) || typed.target?.editable === false) return undefined;
  const a = last.action;
  const submitted =
    (a.type === 'type' && last === typed && a.pressEnter === true) ||
    (last !== typed && a.type === 'pressKey' && isEnter(a.key)) ||
    (last !== typed && a.type === 'click' && !!last.target && (last.target.type === 'submit' || (last.target.role === 'button' && SUBMIT_NAME.test(last.target.name))));
  if (!submitted) return undefined;
  return `searched "${c.query}" (verified)`;
}
