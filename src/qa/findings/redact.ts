/**
 * The only way into the findings model (#354): raw observation in, redacted
 * observation out, or a refusal that says why without repeating the data.
 *
 * Two guards keep unredacted data out of storage and exports. The branded
 * types stop it at compile time: the brand is private to this module. At run
 * time every redacted object is frozen and remembered here, so a cast, a copy
 * or a record read back from storage is not accepted until it has been checked
 * again ({@link restoreObservation}).
 */
import { scrubSecrets } from '../../security/credentials';
import { uncovered, type Rect } from '../../vision/screenshotBoundary';
import { BASES, CONFIDENCES, REACHES, SEVERITIES, isProjectKey, type Basis, type Confidence, type JourneyRef, type RawEvidence, type RawObservation, type Reach, type Severity } from './contract';
import { redactText, routeTemplate, valueMask, UNKNOWN_ROUTE, WITHHELD_TEXT, type ValueMask } from './text';

declare const redacted: unique symbol;
type Redacted<T> = T & { readonly [redacted]: true };

export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;
export type PriorityLevel = (typeof PRIORITIES)[number];

/** Why a piece of evidence was not kept. */
export const WITHHELD_REASONS = {
  'unsafe-reference': 'Its reference is not a plain identifier.',
  'unsupported-kind': 'There is no redaction for this kind of evidence.',
  'text-not-redactable': 'Its text could not be redacted reliably.',
  'regions-unknown': 'Nobody established which areas of the image are private.',
  'not-masked': 'No masking step reported on the image.',
  'mask-incomplete': 'The masking step did not cover every private area.',
  'too-many': 'The observation had more evidence than is kept.',
} as const;
export type WithheldReason = keyof typeof WITHHELD_REASONS;

export type EvidenceData =
  | { readonly kind: 'text'; readonly ref: string; readonly text: string }
  /** `ref` is the masked copy, never the original. */
  | { readonly kind: 'image'; readonly ref: string; readonly note: string; readonly maskedRegions: number }
  | { readonly kind: 'withheld'; readonly reason: WithheldReason };

export interface ObservationData {
  readonly id: string;
  readonly runId: string;
  readonly projectKey: string;
  readonly basis: Basis;
  readonly component: string;
  readonly rule: string;
  readonly failureCondition: string;
  readonly title: string;
  readonly build: string;
  readonly route: string;
  readonly viewport: { readonly width: number; readonly height: number; readonly name?: string };
  readonly locale?: string;
  readonly userState: string;
  readonly expected: string;
  readonly actual: string;
  readonly steps: readonly string[];
  readonly attempts: number;
  readonly failures: number;
  readonly audience: { readonly label: string; readonly reach: Reach };
  readonly workaround?: string;
  readonly severity: { readonly level: Severity; readonly rationale: string };
  readonly impact: { readonly blocksCriticalPath: boolean; readonly accessibilityBarrier: boolean };
  readonly confidence: Confidence;
  readonly acceptanceTest: string;
  readonly observedAt: number;
  /** Names of the fields that held customer data. The values are not kept. */
  readonly formFields: readonly string[];
  readonly evidence: readonly EvidenceData[];
  readonly journey?: Readonly<JourneyRef>;
}
export type RedactedObservation = Redacted<ObservationData>;

/** A reviewer's priority for one finding. Kept apart from findings, so grouping again cannot lose it. */
export interface OverrideData {
  readonly fingerprint: string;
  readonly from: PriorityLevel;
  readonly to: PriorityLevel;
  readonly reason: string;
  readonly reviewer: string;
  readonly at: number;
}
export type RedactedOverride = Redacted<OverrideData>;

export type RedactionResult<T> = { ok: true; value: T } | { ok: false; reason: string };

const MAX = { name: 120, title: 160, short: 200, text: 1000, step: 300, evidence: 2000 };
const MAX_STEPS = 30;
/** The language tags an observation takes. */
export const LOCALE_RE = /^[a-z]{2,3}(?:-[A-Za-z]{4})?(?:-[A-Z]{2})?$/;
const MAX_EVIDENCE = 20;
const MAX_FIELDS = 50;

const sealed = new WeakSet<object>();

function freeze(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.values(value).forEach(freeze);
  Object.freeze(value);
}

function seal<T extends object>(data: T): Redacted<T> {
  freeze(data);
  sealed.add(data);
  return data as Redacted<T>;
}

/** Whether this very object came out of this module in this session. */
export const isRedacted = (value: object): boolean => sealed.has(value);

class Refusal extends Error {}
const refuse = (reason: string): never => {
  throw new Refusal(reason);
};

function attempt<T>(build: () => T): RedactionResult<T> {
  try {
    return { ok: true, value: build() };
  } catch (e) {
    // Any other error may quote the data, so it is not passed on.
    return { ok: false, reason: e instanceof Refusal ? e.message : 'The record is malformed.' };
  }
}

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** An identifier made by our own code: short, plain, and not a token or a phone number. */
function isSafeId(v: unknown): v is string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v)) return false;
  return UUID_RE.test(v) || (scrubSecrets(v) === v && !/\d(?:[-_]?\d){6,}/.test(v));
}

const safeId = (v: unknown, what: string): string => (isSafeId(v) ? v : refuse(`The ${what} is not a plain identifier.`));
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], what: string): T => (allowed.includes(v as T) ? (v as T) : refuse(`The ${what} is not one of: ${allowed.join(', ')}.`));
const count = (v: unknown, what: string): number => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : refuse(`The ${what} is not a whole number.`));

/**
 * A name that is part of the fingerprint. Redacting it could make two different
 * defects look the same, so a name that would need it is refused instead.
 */
function stableName(v: unknown, what: string, mask: ValueMask): string {
  const out = redactText(v, MAX.name, mask);
  if (!out || out !== v) refuse(`The ${what} must be a short, stable name without private data.`);
  return out;
}

function required(v: string, what: string): string {
  return v && v !== WITHHELD_TEXT ? v : refuse(`The ${what} is missing or could not be redacted.`);
}

/** A commit hash is kept; it would otherwise read as an opaque token. */
function buildName(v: unknown, text: (v: unknown, max: number) => string): string {
  if (typeof v === 'string' && /^(?=.*[a-f])[0-9a-f]{7,40}$/.test(v)) return v;
  return required(text(v, MAX.short), 'build');
}

const validRect = (r: Rect) => [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0;

function redactEvidence(e: RawEvidence, text: (v: unknown, max: number) => string): EvidenceData {
  const withheld = (reason: WithheldReason): EvidenceData => ({ kind: 'withheld', reason });
  if (e.kind !== 'text' && e.kind !== 'image') return withheld('unsupported-kind');
  if (!isSafeId(e.ref)) return withheld('unsafe-reference');
  if (e.kind === 'text') {
    const kept = text(e.text, MAX.evidence);
    return kept && kept !== WITHHELD_TEXT ? { kind: 'text', ref: e.ref, text: kept } : withheld('text-not-redactable');
  }
  if (!Array.isArray(e.regions) || !e.regions.every(validRect)) return withheld('regions-unknown');
  const regions: readonly Rect[] = e.regions;
  if (!e.mask || e.mask.sourceRef !== e.ref || !Array.isArray(e.mask.covered)) return withheld('not-masked');
  if (!isSafeId(e.mask.maskedRef)) return withheld('unsafe-reference');
  // The same reference back means the original image, private areas included.
  if (regions.length && e.mask.maskedRef === e.ref) return withheld('mask-incomplete');
  if (uncovered(regions.map((rect) => ({ kind: 'extra' as const, rect })), e.mask.covered.filter(validRect)).length) return withheld('mask-incomplete');
  return { kind: 'image', ref: e.mask.maskedRef, note: text(e.note, MAX.short), maskedRegions: regions.length };
}

function journeyRef(j: JourneyRef, mask: ValueMask): JourneyRef {
  if (typeof j.digest !== 'string' || !/^[0-9a-f]{32}$/.test(j.digest)) refuse('The journey digest is not valid.');
  return { id: stableName(j.id, 'journey ID', mask), version: count(j.version, 'journey version'), digest: j.digest, step: stableName(j.step, 'journey step', mask) };
}

/** The fields a raw and a stored observation share. The caller supplies the three that differ. */
type Common = Omit<RawObservation, 'url' | 'formValues' | 'evidence'>;

function observationData(o: Common, own: Pick<ObservationData, 'route' | 'formFields' | 'evidence'>, words: ValueMask, whole: ValueMask): ObservationData {
  const text = (v: unknown, max: number) => redactText(v, max, words);
  const attempts = count(o.attempts, 'number of attempts');
  const failures = count(o.failures, 'number of failures');
  if (failures > attempts) refuse('There are more failures than attempts.');
  const steps = o.steps.map((s) => text(s, MAX.step));
  const name = o.viewport.name === undefined ? undefined : text(o.viewport.name, MAX.name);
  const workaround = o.workaround === undefined ? undefined : text(o.workaround, MAX.text);
  if (o.locale !== undefined && !LOCALE_RE.test(o.locale)) refuse('The locale is not a language tag.');
  return {
    id: safeId(o.id, 'observation ID'),
    runId: safeId(o.runId, 'run ID'),
    projectKey: isProjectKey(o.projectKey) ? o.projectKey : refuse('The project key was not made by newProjectKey().'),
    basis: oneOf(o.basis, BASES, 'basis'),
    component: stableName(o.component, 'component', whole),
    rule: stableName(o.rule, 'rule', whole),
    failureCondition: required(text(o.failureCondition, MAX.text), 'failure condition'),
    title: required(text(o.title, MAX.title), 'title'),
    build: buildName(o.build, text),
    route: own.route,
    viewport: { width: count(o.viewport.width, 'viewport width'), height: count(o.viewport.height, 'viewport height'), ...(name ? { name } : {}) },
    ...(o.locale !== undefined ? { locale: o.locale } : {}),
    userState: required(text(o.userState, MAX.short), 'user state'),
    expected: required(text(o.expected, MAX.text), 'expected outcome'),
    actual: required(text(o.actual, MAX.text), 'actual outcome'),
    steps: steps.length > MAX_STEPS ? [...steps.slice(0, MAX_STEPS - 1), `(${steps.length - MAX_STEPS + 1} more steps not kept)`] : steps,
    attempts,
    failures,
    audience: { label: required(text(o.audience.label, MAX.short), 'audience'), reach: oneOf(o.audience.reach, REACHES, 'reach') },
    ...(workaround ? { workaround } : {}),
    severity: { level: oneOf(o.severity.level, SEVERITIES, 'severity'), rationale: required(text(o.severity.rationale, MAX.text), 'severity rationale') },
    impact: { blocksCriticalPath: o.impact.blocksCriticalPath === true, accessibilityBarrier: o.impact.accessibilityBarrier === true },
    confidence: oneOf(o.confidence, CONFIDENCES, 'confidence'),
    acceptanceTest: required(text(o.acceptanceTest, MAX.text), 'acceptance test'),
    observedAt: count(o.observedAt, 'observation time'),
    formFields: own.formFields,
    evidence: own.evidence,
    ...(o.journey !== undefined ? { journey: journeyRef(o.journey, whole) } : {}),
  };
}

/** Redacts one observation. Everything that is kept later comes from this result. */
export function redactObservation(raw: RawObservation): RedactionResult<RedactedObservation> {
  return attempt(() => {
    const form = raw.formValues ?? [];
    const values = form.map((f) => (typeof f.value === 'string' ? f.value : refuse('A form value is not text.')));
    const words = valueMask(values, true);
    const text = (v: unknown, max: number) => redactText(v, max, words);
    const evidence = raw.evidence.map((e) => redactEvidence(e, text));
    return seal(
      observationData(
        raw,
        {
          route: routeTemplate(raw.url, words),
          formFields: [...new Set(form.map((f) => text(f.field, MAX.name)))].filter(Boolean).slice(0, MAX_FIELDS).sort(),
          evidence: evidence.length > MAX_EVIDENCE ? [...evidence.slice(0, MAX_EVIDENCE - 1), { kind: 'withheld', reason: 'too-many' }] : evidence,
        },
        words,
        valueMask(values, false),
      ),
    );
  });
}

const same: ValueMask = (t) => t;

/** Compares by content; the order of keys in a stored record does not matter. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canonical(x)]));
}
const equal = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

function storedEvidence(e: EvidenceData): EvidenceData {
  if (e.kind === 'withheld') return { kind: 'withheld', reason: oneOf(e.reason, Object.keys(WITHHELD_REASONS) as WithheldReason[], 'withheld reason') };
  const ref = safeId(e.ref, 'evidence reference');
  if (e.kind === 'text') return { kind: 'text', ref, text: redactText(e.text, MAX.evidence) };
  if (e.kind === 'image') return { kind: 'image', ref, note: redactText(e.note, MAX.short), maskedRegions: count(e.maskedRegions, 'number of masked areas') };
  return refuse('The evidence has an unknown kind.');
}

/**
 * Checks an observation read back from storage. Redacting it again must change
 * nothing and it must have no field this version does not know; otherwise it
 * was altered, or never redacted, and is refused.
 */
export function restoreObservation(stored: unknown): RedactionResult<RedactedObservation> {
  return attempt(() => {
    const o = stored as ObservationData;
    const route = o.route === UNKNOWN_ROUTE ? o.route : routeTemplate(o.route);
    const data = observationData(o, { route, formFields: o.formFields.map((f) => redactText(f, MAX.name)), evidence: o.evidence.map(storedEvidence) }, same, same);
    if (!equal(data, stored)) refuse('The stored observation is not fully redacted or has been altered.');
    return seal(data);
  });
}

const FINGERPRINT_RE = /^qaf1_[0-9a-f]{32}$/;

function overrideData(o: OverrideData): OverrideData {
  if (typeof o.fingerprint !== 'string' || !FINGERPRINT_RE.test(o.fingerprint)) refuse('The fingerprint is not valid.');
  return {
    fingerprint: o.fingerprint,
    from: oneOf(o.from, PRIORITIES, 'original priority'),
    to: oneOf(o.to, PRIORITIES, 'new priority'),
    reason: required(redactText(o.reason, MAX.text), 'reason'),
    reviewer: required(redactText(o.reviewer, MAX.name), 'reviewer'),
    at: count(o.at, 'review time'),
  };
}

/** Redacts a reviewer's priority change. A reason and a reviewer are required. */
export function redactOverride(raw: OverrideData): RedactionResult<RedactedOverride> {
  return attempt(() => seal(overrideData(raw)));
}

export function restoreOverride(stored: unknown): RedactionResult<RedactedOverride> {
  return attempt(() => {
    const data = overrideData(stored as OverrideData);
    if (!equal(data, stored)) refuse('The stored priority change is not fully redacted or has been altered.');
    return seal(data);
  });
}

/** Every string in `value`; with `skipSealed`, not those inside parts that are sealed already. */
function strings(value: unknown, skipSealed: boolean, out: Set<string> = new Set()): Set<string> {
  if (typeof value === 'string') out.add(value);
  else if (value && typeof value === 'object' && !(skipSealed && sealed.has(value))) for (const v of Object.values(value)) strings(v, skipSealed, out);
  return out;
}

/**
 * Seals what ./group.ts derives. The sources must be sealed, and any text that
 * is not copied from them must pass redaction unchanged.
 */
export function sealDerived<T extends object>(data: T, sources: readonly object[]): Redacted<T> {
  if (!sources.every(isRedacted)) throw new Error('A finding can only be built from redacted observations.');
  const added = strings(data, true);
  if (added.size) for (const s of strings(sources, false)) added.delete(s);
  for (const s of added) if (!FINGERPRINT_RE.test(s) && redactText(s, MAX.text) !== s) throw new Error('A finding contains text that was not redacted.');
  return seal(data);
}
export type { Redacted };
