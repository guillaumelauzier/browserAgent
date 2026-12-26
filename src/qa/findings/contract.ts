/**
 * What a checker hands to the findings model (#354).
 *
 * This file is the adapter boundary: the shared run and evidence contracts
 * (#337) are not merged yet, so the input shape lives here and nowhere else.
 * When they land, map them to {@link RawObservation} in this file; no other
 * module in this folder reads a checker's data.
 *
 * Everything here is raw and may hold private data. It must not be stored or
 * exported: only ./redact.ts turns it into something that may be.
 */
import type { Rect } from '../../vision/screenshotBoundary';

export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** How much of the audience meets the problem. */
export const REACHES = ['all', 'most', 'some', 'few', 'unknown'] as const;
export type Reach = (typeof REACHES)[number];

export const CONFIDENCES = ['high', 'medium', 'low'] as const;
export type Confidence = (typeof CONFIDENCES)[number];

/**
 * How the outcome was judged. `observed`: a check with a definite pass or fail
 * signal. `heuristic`: a rule of thumb that can be wrong. `opinion`: a design,
 * copy or conversion judgement. Only `observed` can lead to a confirmed finding.
 */
export const BASES = ['observed', 'heuristic', 'opinion'] as const;
export type Basis = (typeof BASES)[number];

/** What a masking step reports for one image. */
export interface MaskReport {
  /** The image it worked on. */
  sourceRef: string;
  /** The masked copy. */
  maskedRef: string;
  /** Image-pixel boxes it painted over. */
  covered: readonly Rect[];
}

export type RawEvidence =
  | { kind: 'text'; ref: string; text: string }
  /** `regions` are the private areas in image pixels; `unknown` when nobody looked for them. */
  | { kind: 'image'; ref: string; note: string; regions: readonly Rect[] | 'unknown'; mask?: MaskReport }
  /** Anything with no redaction (video, network capture, HTML dump). Always withheld. */
  | { kind: 'other'; ref: string };

/** Which stored journey (#349) made an observation, so that a retest can run exactly that one again. */
export interface JourneyRef {
  id: string;
  version: number;
  /** Of the whole definition: the same version with other steps is another test. */
  digest: string;
  /** The step this is about, `goal` or `read-back` for the end. */
  step: string;
}

export interface RawObservation {
  /** Unique within the run. Letters, digits, `-` and `_`. */
  id: string;
  runId: string;
  /** From {@link newProjectKey}; never a project name. */
  projectKey: string;
  basis: Basis;
  /** Stable name of the part of the site, chosen by the checker (`checkout-form`). */
  component: string;
  /** Stable name of the check (`form-error-announced`). */
  rule: string;
  /** What goes wrong, in the same words each time. Part of the fingerprint. */
  failureCondition: string;
  title: string;
  build: string;
  /** Page address or path. Only its route template is kept. */
  url: string;
  viewport: { width: number; height: number; name?: string };
  locale?: string;
  /** For example `anonymous` or `signed in as editor`. */
  userState: string;
  expected: string;
  actual: string;
  steps: readonly string[];
  /** Times the check ran; 0 when it could not run. */
  attempts: number;
  /** Times it failed. 0 with attempts above 0 is a pass. */
  failures: number;
  audience: { label: string; reach: Reach };
  workaround?: string;
  severity: { level: Severity; rationale: string };
  impact: { blocksCriticalPath: boolean; accessibilityBarrier: boolean };
  confidence: Confidence;
  acceptanceTest: string;
  /** Milliseconds since the epoch. */
  observedAt: number;
  /** Values in form fields or other customer data on the page. Removed from every text; only field names are kept. */
  formValues?: readonly { field: string; value: string }[];
  evidence: readonly RawEvidence[];
  journey?: JourneyRef;
}

const PROJECT_KEY_RE = /^qp_[0-9a-f]{32}$/;

/**
 * A random key for a project, made once and saved with its local profile. It
 * says nothing about the project, so neither does a fingerprint made with it.
 */
export function newProjectKey(): string {
  return `qp_${crypto.randomUUID().replace(/-/g, '')}`;
}

export const isProjectKey = (v: unknown): v is string => typeof v === 'string' && PROJECT_KEY_RE.test(v);
