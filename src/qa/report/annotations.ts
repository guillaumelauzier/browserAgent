/**
 * What the owner adds to a finding (#355): who fixes it, when it counts as
 * fixed, a suggested change and the retest result. Kept apart from the run, by
 * fingerprint, so the same finding in a later run has them too.
 */
import type { RedactionResult } from '../findings/redact';
import { redactText } from '../findings/text';
import { attempt, oneOf, refuse, required, seal, time } from './guard';

export const RETEST_RESULTS = ['passed', 'failed', 'blocked'] as const;
export type RetestResult = (typeof RETEST_RESULTS)[number];
export const RETEST_STATUSES = ['not-retested', ...RETEST_RESULTS] as const;
export type RetestStatus = (typeof RETEST_STATUSES)[number];

export interface Annotation {
  readonly fingerprint: string;
  readonly owner?: string;
  /** Replaces the check's own acceptance test when not empty. */
  readonly criteria: readonly string[];
  readonly suggestion?: { readonly before: string; readonly after: string };
  /** Missing until someone retested it. */
  readonly retest?: { readonly status: RetestResult; readonly note?: string; readonly at: number };
}

/** Only the given parts change. An empty text, an empty list or `null` clears a part. */
export interface AnnotationPatch {
  owner?: string;
  criteria?: readonly string[];
  suggestion?: { before: string; after: string } | null;
  /** `at`: when it was tested, if that was earlier than now. */
  retest?: { status: RetestStatus; note?: string; at?: number };
}

const FINGERPRINT_RE = /^qaf1_[0-9a-f]{32}$/;
const MAX_CRITERIA = 20;

function build(a: Annotation): Annotation {
  if (typeof a.fingerprint !== 'string' || !FINGERPRINT_RE.test(a.fingerprint)) refuse('The fingerprint is not valid.');
  if (a.criteria.length > MAX_CRITERIA) refuse(`There are more than ${MAX_CRITERIA} acceptance criteria.`);
  const owner = redactText(a.owner, 120);
  const note = redactText(a.retest?.note, 1000);
  return seal({
    fingerprint: a.fingerprint,
    ...(owner ? { owner } : {}),
    criteria: a.criteria.map((c) => redactText(c, 1000)).filter(Boolean),
    ...(a.suggestion ? { suggestion: { before: required(redactText(a.suggestion.before, 2000), 'text before the change'), after: required(redactText(a.suggestion.after, 2000), 'text after the change') } } : {}),
    ...(a.retest ? { retest: { status: oneOf(a.retest.status, RETEST_RESULTS, 'retest status'), ...(note ? { note } : {}), at: time(a.retest.at, 'retest time') } } : {}),
  });
}

export function annotate(fingerprint: string, current: Annotation | undefined, patch: AnnotationPatch, now: number): RedactionResult<Annotation> {
  return attempt(() => {
    const { retest, suggestion, ...rest } = { ...current, ...patch };
    const status = patch.retest && oneOf(patch.retest.status, RETEST_STATUSES, 'retest status');
    return build({
      criteria: [],
      ...rest,
      fingerprint,
      ...(suggestion ? { suggestion } : {}),
      ...(status === undefined ? (current?.retest ? { retest: current.retest } : {}) : status === 'not-retested' ? {} : { retest: { ...(retest?.note !== undefined ? { note: retest.note } : {}), status, at: Math.min(patch.retest?.at ?? now, now) } }),
    });
  });
}

/** Redacts a stored or imported record again. A retest cannot lie in the future: it would hide later failures. */
export function restoreAnnotation(stored: unknown, now: number): RedactionResult<Annotation> {
  return attempt(() => {
    const a = stored as Annotation;
    return build(a.retest ? { ...a, retest: { ...a.retest, at: Math.min(time(a.retest.at, 'retest time'), now) } } : a);
  });
}
