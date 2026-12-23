/**
 * Shared vocabulary of the content review (#353): what is read from a page,
 * what a review may say about it, and who it is reviewed for.
 */
import type { Basis, Confidence } from '../findings/contract';

/** What a visitor needs answered. Goals and objections both point at one of these. */
export const TOPICS = ['price', 'security', 'effort', 'commitment', 'credibility', 'support', 'capability'] as const;
export type Topic = (typeof TOPICS)[number];

export const STAGES = ['exploring', 'comparing', 'ready'] as const;
export type Stage = (typeof STAGES)[number];

export type ItemKind = 'heading' | 'text' | 'nav' | 'link' | 'cta' | 'price' | 'proof' | 'trust' | 'field';
export type ProofType = 'testimonial' | 'logo' | 'number' | 'certification' | 'claim';
export type Landmark = 'header' | 'nav' | 'main' | 'aside' | 'footer' | 'form' | 'dialog';

export interface FieldFacts {
  /** `text`, `email`, `checkbox`, `select`, … */
  readonly type: string;
  readonly required: boolean;
  /** Whether it has a label or another accessible name. A placeholder alone does not count. */
  readonly labelled: boolean;
  /** Help text tied to the field or next to it. */
  readonly explained: boolean;
  /** A box the page ticked itself. What the visitor ticked is not read. */
  readonly preselected: boolean;
  /** Which form on the page it is in; 0 for none. */
  readonly form: number;
}

/** One thing a visitor can see. */
export interface ContentItem {
  /** Stable across readings of the page; see ./contentMap.ts. */
  readonly id: string;
  readonly kind: ItemKind;
  /** The visible text, cut to a fixed length. Private data in it is masked. */
  readonly quote: string;
  /** 1 for the first item on the page, in document order. */
  readonly position: number;
  readonly landmark: Landmark;
  readonly level?: number;
  readonly proof?: ProofType;
  /** For proof: whether the page names a source, or links to one, next to it. */
  readonly sourced?: boolean;
  /** Who a testimonial is attributed to. */
  readonly attribution?: string;
  /** For links: whether the address leads somewhere. Not set when a script may decide. */
  readonly leadsSomewhere?: boolean;
  readonly field?: FieldFacts;
}

export interface ContentMap {
  readonly items: readonly ContentItem[];
  /** `other`: not a language the rules can read. */
  readonly language: 'en' | 'other';
  readonly declaredLanguage?: string;
  readonly viewport: { readonly width: number; readonly height: number };
  /** The page had more items than are kept, so nothing may be called missing. */
  readonly truncated: boolean;
}

export interface AudienceNeed {
  readonly id: string;
  readonly topic: Topic;
  /** In the owner's words. Shown to the reviewer, never matched. */
  readonly text: string;
  /** Words on the page that answer it. Needed for `capability`. */
  readonly terms: readonly string[];
}

export interface AudienceProfile {
  readonly id: string;
  readonly label: string;
  /** Version of the ICP it came from, when there is one. */
  readonly version?: string;
  readonly locale: string;
  readonly stage: Stage;
  /** Most important first. */
  readonly goals: readonly AudienceNeed[];
  readonly objections: readonly AudienceNeed[];
  readonly vocabulary: { readonly uses: readonly string[]; readonly avoids: readonly { readonly word: string; readonly instead?: string }[] };
}

/** The four questions from the ticket. */
export const QUESTIONS = ['offer', 'relevance', 'proof', 'task'] as const;
export type Question = (typeof QUESTIONS)[number];

/**
 * `yes`: the page shows it. `partly`: something is there, but vague, late or
 * without a source. `no`: the page shows that it does not work. Nothing found
 * is `insufficient-evidence`, not `no`.
 */
export type Verdict = 'yes' | 'partly' | 'no' | 'insufficient-evidence';

export interface Answer {
  readonly question: Question;
  readonly verdict: Verdict;
  readonly statement: string;
  readonly cites: readonly string[];
}

/** Issues that do not depend on the audience. */
export const PAGE_CODES = [
  'dead-cta', 'unlabelled-field',
  'unsupported-superlative', 'unsourced-number', 'vague-proof',
  'preselected-consent', 'forced-continuity', 'false-urgency', 'confirm-shaming', 'hidden-cost',
  'unexplained-field', 'long-form',
] as const;
/** Issues judged for one audience. */
export const AUDIENCE_CODES = ['offer-unclear', 'topic-missing', 'topic-late', 'cta-asks-too-much', 'cta-asks-too-little', 'unfamiliar-wording', 'currency-mismatch', 'language-mismatch'] as const;
export type IssueCode = (typeof PAGE_CODES)[number] | (typeof AUDIENCE_CODES)[number];

/** A piece of proposed copy. Anything that states a fact is a quote or a blank. */
export type CopyPart =
  | { readonly from: string; readonly text: string }
  /** Shown as `[your response time]`. */
  | { readonly blank: string }
  | { readonly words: string };

export type Proposal = { readonly kind: 'copy'; readonly parts: readonly CopyPart[] } | { readonly kind: 'layout'; readonly text: string };

export const BREAKPOINTS = ['phone', 'tablet', 'desktop'] as const;
export type Breakpoint = (typeof BREAKPOINTS)[number];

export interface Driver {
  readonly kind: 'goal' | 'objection' | 'stage' | 'vocabulary' | 'locale';
  readonly text: string;
}

export interface Recommendation {
  /** Stable across evaluations, so a reviewer's decision finds it again. */
  readonly id: string;
  readonly code: IssueCode;
  readonly topic?: Topic;
  /** Not set when it holds for every audience. */
  readonly audienceId?: string;
  readonly basis: Basis;
  readonly confidence: Confidence;
  readonly priority: { readonly level: 'high' | 'medium' | 'low'; readonly reason: string };
  /** The part of the page it is about. */
  readonly existing: { readonly evidenceId: string; readonly quote: string };
  readonly proposal: Proposal;
  readonly rationale: string;
  readonly tradeoffs: string;
  readonly breakpoints: readonly Breakpoint[];
  readonly experiment: { readonly metric: string; readonly task: string };
  readonly drivers: readonly Driver[];
  /** Place on the page that only one proposal can have; two audiences wanting it differ. */
  readonly slot?: string;
  readonly cites: readonly string[];
}

export interface Evaluation {
  readonly audience: { readonly id: string; readonly label: string; readonly version?: string };
  readonly answers: readonly Answer[];
  /** Most urgent first. */
  readonly recommendations: readonly Recommendation[];
}

export type EvaluationResult = { ok: true; evaluation: Evaluation } | { ok: false; reason: 'language-not-supported' | 'empty-page' | 'invalid-audience'; message: string };
