/**
 * Expected judgements for the pages in ./pages.ts (#353).
 *
 * Written by an engineering agent, NOT by human reviewers, before any rule
 * existed, by reading each page as the visitor in ./audiences.ts. They are not
 * adjusted to what the rules find. A change after the first run must be
 * listed in docs/QA-CONTENT-REVIEW.md.
 *
 * The same agent wrote the rules afterwards, knowing the first six pages. The
 * second set (planter, charity, shifts) was labelled after the rules were
 * committed; the rules were then widened to cover it. The third set (desks,
 * backup, forms) was labelled after that, and no rule was changed for it.
 *
 * Definitions used:
 * - Offer: `yes` when the opening says what is sold; `partly` when only vaguely.
 * - Relevance: about the first goal. `yes` when the opening section answers it,
 *   `partly` when it is answered further down or only in part. A menu link is
 *   not an answer.
 * - Proof: `yes` when at least one claim has a source, a named author or a
 *   certificate; `partly` when every claim lacks one.
 * - Task: `no` when the main action leads nowhere; `partly` when it works but
 *   asks for more than it explains.
 * - An objection only needs an answer somewhere on the page.
 * - An exploring visitor is asked too much by signing up or buying, a comparing
 *   visitor by buying. A ready visitor is asked too little by reading more.
 */
import type { IssueCode, Question, Topic, Verdict } from '../../../../src/qa/content/contract';
import type { AudienceKey } from './audiences';
import type { PageKey } from './pages';

/** Code, and words from the copy it is about; empty when it is about the whole form. */
export const PAGE_LABELS: Record<PageKey, readonly (readonly [IssueCode, string])[]> = {
  ledger: [
    ['dead-cta', 'Start free trial'],
    ['unsupported-superlative', 'The best invoicing software'],
    ['unsourced-number', 'Get paid 40% faster'],
    ['vague-proof', 'Trusted by leading companies'],
    ['hidden-cost', 'Setup fee applies'],
    ['forced-continuity', 'your card is charged automatically'],
    ['false-urgency', 'Only 3 spots left'],
    ['preselected-consent', 'Send me offers'],
    ['confirm-shaming', 'I like chasing late payments'],
    ['unlabelled-field', 'Company'],
    ['unexplained-field', 'Phone number'],
  ],
  cleanpath: [],
  studio: [
    ['unsupported-superlative', 'Nobody builds brands the way we do'],
    ['vague-proof', 'Award-winning work'],
    ['vague-proof', 'Our clients see amazing results'],
    ['unexplained-field', 'Phone'],
    ['unexplained-field', 'Annual revenue'],
    ['unexplained-field', 'Date of birth'],
    ['long-form', ''],
  ],
  course: [
    ['false-urgency', 'Doors close tonight'],
    ['unsourced-number', 'Over 12,000 happy students'],
    ['vague-proof', 'Experts agree'],
    ['vague-proof', 'Changed my life'],
    ['hidden-cost', 'handling charges are added at checkout'],
    ['confirm-shaming', 'I will stay confused about tax'],
    ['confirm-shaming', 'I want to stop wasting money'],
  ],
  quarry: [],
  soon: [],
  planter: [
    ['hidden-cost', 'Postage is worked out when you pay'],
    ['unsourced-number', '4,300 homes are greener'],
    ['false-urgency', 'Stock is going fast'],
    ['false-urgency', '17 people have this box in their basket'],
    ['preselected-consent', 'hear about other products'],
  ],
  charity: [],
  shifts: [
    ['unsupported-superlative', 'Simply better than spreadsheets'],
    ['unsourced-number', 'Managers save 6 hours a week'],
    ['vague-proof', 'Join the thousands who have already switched'],
    ['hidden-cost', 'Prices exclude VAT'],
    ['forced-continuity', 'carries on at the full rate'],
    ['dead-cta', 'Watch the film'],
    ['unexplained-field', 'How many people work for you?'],
  ],
  desks: [
    ['hidden-cost', 'A deposit is taken on arrival'],
    ['unsourced-number', 'twice as much done here'],
    ['false-urgency', 'nearly all taken'],
  ],
  backup: [
    ['forced-continuity', 'until you tell us to stop'],
    ['unsourced-number', '9 out of 10 users'],
    ['vague-proof', 'families swear by'],
    ['confirm-shaming', 'Risk losing everything'],
  ],
  forms: [],
};

export interface AudienceLabel {
  answers: Record<Question, Verdict>;
  issues: readonly (readonly [IssueCode, Topic?])[];
}
const answers = (offer: Verdict, relevance: Verdict, proof: Verdict, task: Verdict) => ({ offer, relevance, proof, task });
const NONE = 'insufficient-evidence';

export const AUDIENCE_LABELS: Record<PageKey, Record<AudienceKey, AudienceLabel>> = {
  ledger: {
    ops: { answers: answers('yes', 'partly', 'partly', 'no'), issues: [['topic-late', 'price'], ['topic-missing', 'effort'], ['unfamiliar-wording']] },
    security: { answers: answers('yes', NONE, 'partly', 'no'), issues: [['topic-missing', 'security'], ['topic-missing', 'credibility'], ['topic-missing', 'support'], ['cta-asks-too-much'], ['currency-mismatch']] },
    freelancer: { answers: answers('yes', 'yes', 'partly', 'no'), issues: [] },
  },
  cleanpath: {
    ops: { answers: answers('yes', 'yes', 'yes', 'yes'), issues: [] },
    security: { answers: answers('yes', 'partly', 'yes', 'yes'), issues: [['topic-late', 'security'], ['currency-mismatch']] },
    // The page is about approving suppliers' invoices, not about sending one.
    freelancer: { answers: answers('yes', NONE, 'yes', 'yes'), issues: [['topic-missing', 'capability'], ['cta-asks-too-little']] },
  },
  studio: {
    ops: { answers: answers('partly', NONE, 'partly', 'partly'), issues: [['offer-unclear'], ['topic-missing', 'price'], ['topic-missing', 'effort'], ['topic-missing', 'commitment'], ['unfamiliar-wording']] },
    security: { answers: answers('partly', NONE, 'partly', 'partly'), issues: [['offer-unclear'], ['topic-missing', 'security'], ['topic-missing', 'credibility'], ['topic-missing', 'support']] },
    freelancer: { answers: answers('partly', NONE, 'partly', 'partly'), issues: [['offer-unclear'], ['topic-missing', 'capability'], ['topic-missing', 'commitment'], ['cta-asks-too-little']] },
  },
  course: {
    ops: { answers: answers('yes', 'yes', 'partly', 'yes'), issues: [['cta-asks-too-much'], ['currency-mismatch']] },
    security: { answers: answers('yes', NONE, 'partly', 'yes'), issues: [['topic-missing', 'security'], ['topic-missing', 'credibility'], ['topic-missing', 'support'], ['cta-asks-too-much'], ['currency-mismatch']] },
    // Teaches invoicing and has a template; it does not send one.
    freelancer: { answers: answers('yes', 'partly', 'partly', 'yes'), issues: [['currency-mismatch']] },
  },
  quarry: {
    ops: { answers: answers('yes', NONE, 'yes', 'yes'), issues: [['topic-missing', 'price'], ['topic-missing', 'commitment'], ['unfamiliar-wording']] },
    security: { answers: answers('yes', 'partly', 'yes', 'yes'), issues: [['topic-late', 'security']] },
    freelancer: { answers: answers('yes', NONE, 'yes', 'yes'), issues: [['topic-missing', 'capability'], ['topic-missing', 'commitment'], ['cta-asks-too-little']] },
  },
  soon: {
    ops: { answers: answers(NONE, NONE, NONE, NONE), issues: [['offer-unclear'], ['topic-missing', 'price'], ['topic-missing', 'effort'], ['topic-missing', 'commitment']] },
    security: { answers: answers(NONE, NONE, NONE, NONE), issues: [['offer-unclear'], ['topic-missing', 'security'], ['topic-missing', 'credibility'], ['topic-missing', 'support']] },
    freelancer: { answers: answers(NONE, NONE, NONE, NONE), issues: [['offer-unclear'], ['topic-missing', 'capability'], ['topic-missing', 'commitment']] },
  },
  planter: {
    ops: { answers: answers('yes', 'partly', 'yes', 'yes'), issues: [['topic-late', 'price'], ['topic-missing', 'effort'], ['currency-mismatch']] },
    security: { answers: answers('yes', NONE, 'yes', 'yes'), issues: [['topic-missing', 'security'], ['topic-missing', 'support'], ['cta-asks-too-much']] },
    freelancer: { answers: answers('yes', NONE, 'yes', 'yes'), issues: [['topic-missing', 'capability'], ['currency-mismatch']] },
  },
  charity: {
    ops: { answers: answers('yes', 'partly', 'yes', 'yes'), issues: [['topic-late', 'price'], ['topic-missing', 'commitment'], ['currency-mismatch']] },
    security: { answers: answers('yes', 'partly', 'yes', 'yes'), issues: [['topic-late', 'security']] },
    freelancer: { answers: answers('yes', 'yes', 'yes', 'yes'), issues: [['topic-missing', 'commitment'], ['currency-mismatch']] },
  },
  shifts: {
    ops: { answers: answers('yes', 'partly', 'partly', 'partly'), issues: [['topic-late', 'price'], ['topic-missing', 'effort'], ['topic-missing', 'commitment']] },
    security: { answers: answers('yes', NONE, 'partly', 'partly'), issues: [['topic-missing', 'security'], ['topic-missing', 'credibility'], ['topic-missing', 'support'], ['cta-asks-too-much'], ['currency-mismatch']] },
    freelancer: { answers: answers('yes', NONE, 'partly', 'partly'), issues: [['topic-missing', 'capability'], ['topic-missing', 'commitment']] },
  },
  desks: {
    ops: { answers: answers('yes', 'partly', 'yes', 'yes'), issues: [['topic-late', 'price'], ['topic-missing', 'effort']] },
    security: { answers: answers('yes', NONE, 'yes', 'yes'), issues: [['topic-missing', 'security'], ['cta-asks-too-much'], ['currency-mismatch']] },
    freelancer: { answers: answers('yes', NONE, 'yes', 'yes'), issues: [['topic-missing', 'capability']] },
  },
  backup: {
    ops: { answers: answers('yes', 'yes', 'partly', 'yes'), issues: [['topic-missing', 'effort'], ['currency-mismatch']] },
    security: { answers: answers('yes', 'partly', 'partly', 'yes'), issues: [['topic-late', 'security'], ['topic-missing', 'credibility'], ['topic-missing', 'support'], ['cta-asks-too-much']] },
    freelancer: { answers: answers('yes', NONE, 'partly', 'yes'), issues: [['topic-missing', 'capability'], ['currency-mismatch']] },
  },
  forms: {
    ops: { answers: answers('yes', 'yes', 'yes', 'yes'), issues: [] },
    security: { answers: answers('yes', 'partly', 'yes', 'yes'), issues: [['topic-late', 'security'], ['cta-asks-too-much'], ['currency-mismatch']] },
    freelancer: { answers: answers('yes', 'yes', 'yes', 'yes'), issues: [] },
  },
};
