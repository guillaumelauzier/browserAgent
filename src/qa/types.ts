/**
 * What every QA check (journeys #349, visual #350, accessibility #351) reports, and what it needs from the caller.
 * Pure types: no chrome.*, no UI. #354 turns results into findings, #337 defines the run record they belong to.
 */

/**
 * pass / fail: the check ran and its evidence is programmatic.
 * uncertain: it ran, but a person has to judge.
 * untested: it could not run here (unsupported browser setting, cross-origin frame, missing permission). Never a pass.
 */
export type QaOutcome = 'pass' | 'fail' | 'uncertain' | 'untested';

/** How the outcome was reached. `heuristic` results are never reported as facts. */
export type QaMethod = 'programmatic' | 'heuristic' | 'manual';

export interface QaElement {
  /** A selector that finds the element again in the same page state. */
  selector: string;
  role?: string;
  /** Accessible name, shortened. Never a field's value. */
  name?: string;
  /** CSS pixels in the viewport. */
  rect?: { x: number; y: number; width: number; height: number };
}

export interface QaEnvironment {
  /** Address without query and fragment: they can carry personal data. */
  url: string;
  viewport: { width: number; height: number; dpr: number };
  browser: string;
  colorScheme?: 'light' | 'dark';
  reducedMotion?: boolean;
  locale?: string;
  /** Test role by name; never an account or a credential. */
  role?: string;
  /** Build or revision of the tested site, when known. */
  revision?: string;
}

export interface QaCheckResult {
  /** Stable id of the rule or step, e.g. "a11y.name.button". */
  checkId: string;
  outcome: QaOutcome;
  method: QaMethod;
  /** Plain sentence: what was found and why it matters to a user. */
  message: string;
  expected?: string;
  actual?: string;
  elements?: QaElement[];
  /** Standard criterion, e.g. "WCAG 2.2 SC 2.4.7". */
  criterion?: string;
  observedAt: number;
}

export type QaScopeAction = 'observe' | 'navigate' | 'interact' | 'mutate' | 'capture';

/**
 * The project scope check (#344), asked before every step. A refusal stops the step and is reported as untested.
 * Allowing here never replaces the security policy or an approval: it can only narrow.
 */
export interface QaScope {
  check(request: { url: string; action: QaScopeAction }): Promise<{ ok: true } | { ok: false; code: string; reason: string }>;
}
