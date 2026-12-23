/**
 * Fixed text for each issue (#353): why it matters, what the change costs and
 * how to measure it. No numbers and no expected gain: neither was measured.
 */
import type { Basis } from '../findings/contract';
import type { Breakpoint, IssueCode, Recommendation, Topic } from './contract';

type Level = Recommendation['priority']['level'];
export interface Advice {
  basis: Basis;
  level: Level;
  /** Why it has this priority. */
  urgency: string;
  rationale: string;
  tradeoffs: string;
  metric: string;
  task: string;
  breakpoints: readonly Breakpoint[];
}

const ALL: readonly Breakpoint[] = ['phone', 'tablet', 'desktop'];
/** Where columns usually stack, so length and order cost the most scrolling. */
const STACKED: readonly Breakpoint[] = ['phone', 'tablet'];

const TASK_RATE = 'Task completion rate';
const FIRST_CLICK = 'First-click success';
const UNDERSTANDING = 'Share of participants who answer correctly';
const FORM_RATE = 'Form completion rate';

export const ADVICE: Record<IssueCode, Advice> = {
  'dead-cta': { basis: 'observed', level: 'high', urgency: 'It stops the visitor at the main action.', rationale: 'The link has no destination address. A script may still handle the click; press it to be sure.', tradeoffs: 'None for the visitor. The destination page has to exist first.', metric: TASK_RATE, task: 'Reach the next step from this link', breakpoints: ALL },
  'unlabelled-field': { basis: 'observed', level: 'medium', urgency: 'It makes a form harder to complete.', rationale: 'The field has no label. A placeholder disappears once the visitor types and is not a reliable name for a screen reader.', tradeoffs: 'The form gets slightly taller.', metric: FORM_RATE, task: 'Fill in this field and correct it afterwards', breakpoints: ALL },
  'unsupported-superlative': { basis: 'heuristic', level: 'low', urgency: 'It weakens trust but stops nobody.', rationale: 'The copy claims to be ahead of others and names nothing that supports it.', tradeoffs: 'The line sounds less bold. Without a fact to put here, leave it out.', metric: UNDERSTANDING, task: 'Say what makes this offer different', breakpoints: ALL },
  'unsourced-number': { basis: 'heuristic', level: 'medium', urgency: 'A number carries weight, and this one cannot be checked.', rationale: 'The copy gives a number with no source next to it.', tradeoffs: 'The line gets longer. If there is no source, remove the number.', metric: 'Share of participants who find the source', task: 'Find out where this number comes from', breakpoints: ALL },
  'vague-proof': { basis: 'heuristic', level: 'low', urgency: 'It weakens trust but stops nobody.', rationale: 'The copy refers to customers, experts or results without naming any.', tradeoffs: 'It needs a real person or organisation who agrees to be named. Until then, leave the line out.', metric: UNDERSTANDING, task: 'Name one customer or result shown on the page', breakpoints: ALL },
  'preselected-consent': { basis: 'heuristic', level: 'high', urgency: 'The visitor may agree to something without noticing.', rationale: 'The page ticks this box itself, and its label reads like consent.', tradeoffs: 'Fewer people may opt in. Those who do have chosen it.', metric: 'Share of participants who can say what they agreed to', task: 'Complete the form, then say which messages will follow', breakpoints: ALL },
  'forced-continuity': { basis: 'heuristic', level: 'high', urgency: 'The visitor may be charged without expecting it.', rationale: 'The copy describes a charge or renewal that happens unless the visitor acts.', tradeoffs: 'The terms become more prominent, which some visitors will act on.', metric: UNDERSTANDING, task: 'Say when the first charge happens and how to stop it', breakpoints: ALL },
  'false-urgency': { basis: 'heuristic', level: 'medium', urgency: 'It pushes the visitor to decide quickly.', rationale: 'The copy presses for a quick decision and does not show that the limit is real.', tradeoffs: 'The offer loses its pressure. Keep the line only if the limit is real and dated.', metric: UNDERSTANDING, task: 'Say until when the offer is valid', breakpoints: ALL },
  'confirm-shaming': { basis: 'heuristic', level: 'medium', urgency: 'It pressures the visitor who wants to decline.', rationale: 'The option to decline makes the visitor say something unfavourable about themselves.', tradeoffs: 'More people may decline.', metric: FIRST_CLICK, task: 'Decline the offer', breakpoints: ALL },
  'hidden-cost': { basis: 'heuristic', level: 'high', urgency: 'The visitor cannot work out what they will pay.', rationale: 'The copy mentions an extra cost without its amount.', tradeoffs: 'The price looks higher at first sight.', metric: UNDERSTANDING, task: 'Say what the first payment will be', breakpoints: ALL },
  'unexplained-field': { basis: 'heuristic', level: 'medium', urgency: 'It asks for personal or business details without a reason.', rationale: 'The field is required and nothing next to it says why the answer is needed.', tradeoffs: 'The form gets longer. Making the field optional or removing it may be better.', metric: FORM_RATE, task: 'Complete the form', breakpoints: ALL },
  'long-form': { basis: 'opinion', level: 'medium', urgency: 'It adds work right before the goal.', rationale: 'The form has many required fields for one step.', tradeoffs: 'The team has less information at first and has to ask later.', metric: FORM_RATE, task: 'Complete the form', breakpoints: STACKED },
  'offer-unclear': { basis: 'opinion', level: 'high', urgency: 'Everything else depends on understanding the offer.', rationale: 'The opening uses words that would fit almost any company.', tradeoffs: 'A concrete line excludes some readers.', metric: UNDERSTANDING, task: 'After a short look, say what is offered and for whom', breakpoints: ALL },
  'topic-missing': { basis: 'heuristic', level: 'medium', urgency: 'An objection of this audience has no answer here.', rationale: '', tradeoffs: 'More text next to the main action. A short line with a link keeps it brief.', metric: 'Share of participants who find the answer', task: '', breakpoints: ALL },
  'topic-late': { basis: 'opinion', level: 'medium', urgency: 'The answer to the first goal is on the page, but late.', rationale: 'The first goal of this audience is answered only after the opening section.', tradeoffs: 'It takes space from the present opening.', metric: 'Time to find the answer', task: '', breakpoints: STACKED },
  'cta-asks-too-much': { basis: 'opinion', level: 'medium', urgency: 'It concerns the main action.', rationale: 'The main action asks for a commitment this audience is not ready for at its stage.', tradeoffs: 'Visitors who are ready need one more click.', metric: FIRST_CLICK, task: 'Find out more before deciding', breakpoints: ALL },
  'cta-asks-too-little': { basis: 'opinion', level: 'medium', urgency: 'It concerns the main action.', rationale: 'The main action offers more reading to an audience that is ready to go ahead.', tradeoffs: 'Visitors who are still exploring see a stronger request first.', metric: FIRST_CLICK, task: 'Start using or ordering the offer', breakpoints: ALL },
  'unfamiliar-wording': { basis: 'heuristic', level: 'low', urgency: 'It concerns one word.', rationale: 'The copy uses a word that is on this audience’s list of words to avoid.', tradeoffs: 'Another audience may look for the original word.', metric: UNDERSTANDING, task: 'Say in your own words what this line means', breakpoints: ALL },
  'currency-mismatch': { basis: 'heuristic', level: 'medium', urgency: 'It adds a calculation before the price is clear.', rationale: 'No price on this page is in the usual currency of this audience’s region.', tradeoffs: 'Prices per region have to be kept up to date.', metric: UNDERSTANDING, task: 'Say what the offer costs in your own currency', breakpoints: ALL },
  'language-mismatch': { basis: 'heuristic', level: 'high', urgency: 'It affects everything on the page.', rationale: 'The page is in English and this audience’s language is another one.', tradeoffs: 'A translation has to be maintained with the original.', metric: UNDERSTANDING, task: 'Say what is offered, reading in your own language', breakpoints: ALL },
};

/** What to look for, and the blanks to fill when the page has no answer. */
export const TOPIC_ADVICE: Record<Topic, { label: string; copy: readonly ({ blank: string } | { words: string })[]; task: string }> = {
  price: { label: 'what it costs', copy: [{ words: 'From ' }, { blank: 'your lowest price' }, { words: ' per ' }, { blank: 'month, user or project' }], task: 'Find out what it costs' },
  security: { label: 'how data is protected', copy: [{ blank: 'how customer data is protected, with a link to the policy or certificate' }], task: 'Find out how customer data is protected' },
  effort: { label: 'how much work it is to start', copy: [{ words: 'Getting started takes ' }, { blank: 'your usual setup time' }, { words: ': ' }, { blank: 'who does what' }], task: 'Find out how much work it is to start' },
  commitment: { label: 'how to get out again', copy: [{ blank: 'how to cancel, and what happens to money already paid' }], task: 'Find out how to cancel' },
  credibility: { label: 'proof that names its source', copy: [{ blank: 'a result, the customer’s name and role, and a link to the source' }], task: 'Find a claim you can check' },
  support: { label: 'how to get help', copy: [{ words: 'Questions? ' }, { blank: 'who answers and how to reach them' }, { words: ', ' }, { blank: 'your response time' }], task: 'Find out how to get help' },
  capability: { label: 'whether it can do what they came for', copy: [{ blank: 'whether and how the offer does this' }], task: 'Find out whether it does what you need' },
};

export const TITLES: Record<IssueCode, string> = {
  'dead-cta': 'Link that leads nowhere',
  'unlabelled-field': 'Field without a label',
  'unsupported-superlative': 'Superlative without support',
  'unsourced-number': 'Number without a source',
  'vague-proof': 'Proof that names nobody',
  'preselected-consent': 'Consent ticked in advance',
  'forced-continuity': 'Charge that continues unless stopped',
  'false-urgency': 'Pressure to decide quickly',
  'confirm-shaming': 'Decline option that shames',
  'hidden-cost': 'Extra cost without an amount',
  'unexplained-field': 'Required detail without a reason',
  'long-form': 'Long form',
  'offer-unclear': 'Offer is vague',
  'topic-missing': 'No answer found',
  'topic-late': 'Answer comes late',
  'cta-asks-too-much': 'Main action asks too much',
  'cta-asks-too-little': 'Main action asks too little',
  'unfamiliar-wording': 'Word this audience avoids',
  'currency-mismatch': 'Prices in another currency',
  'language-mismatch': 'Page in another language',
};
