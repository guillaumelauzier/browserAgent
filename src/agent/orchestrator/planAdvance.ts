/**
 * Plan progression (Live Test 04): what lets an approved multi-step plan move
 * on without asking the owner, when nothing needs clarifying.
 *
 * - A navigation-only step is done once the navigation is verified and the
 *   tab is at the planned destination (the step's URL, or a site the
 *   instruction names).
 * - A step that only reads the current page's title or address is carried
 *   out from the browser's tab record, with no model decision.
 * - "What should I do next?" is not a question for the owner while the
 *   approved plan says what is next.
 *
 * All decisions are deterministic and use the owner's words and verified
 * browser state only, never page content.
 */
import type { InspectPageAction } from '../../shared/types/actions';
import { tabInfoOnly } from '../pageRead';
import { decideScope } from '../scope';
import type { PagePart } from '../types';

const NAV_VERB = /^\s*(?:navigate|go|open|visit|load|browse|head|return)\b/i;
/** A second activity in the same step ("…and read the title", "…then click"). */
const MORE_WORK = /\b(?:and|then|after(?:wards)?|before|to (?:read|get|find|click|check|extract|fill|search|download|submit|copy|summari[sz]e))\b/i;
const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'<>)\]]+/gi;
const HOST_IN_TEXT = /\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi;

function parse(url: string): URL | undefined {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : undefined;
  } catch {
    return undefined;
  }
}

const bareHost = (h: string) => h.toLowerCase().replace(/^www\./, '');
const trimPath = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p);

/** Addresses written in a text, with trailing punctuation removed. */
function urlsIn(text: string): URL[] {
  return (text.match(URL_IN_TEXT) ?? []).map((u) => parse(u.replace(/[.,;:!?]+$/, ''))).filter((u): u is URL => !!u);
}

/** Whether `url` is the destination `target`: same site, and the target's path (if any) as a prefix. Query and fragment are ignored. */
export function sameDestination(url: string | undefined, target: URL): boolean {
  const u = url ? parse(url) : undefined;
  if (!u || bareHost(u.hostname) !== bareHost(target.hostname)) return false;
  const want = trimPath(target.pathname);
  return want === '/' || trimPath(u.pathname) === want || trimPath(u.pathname).startsWith(`${want}/`);
}

/** A step that is only a navigation ("Navigate to https://…", "Open the docs site"). */
export function isNavigationStep(description: string): boolean {
  const withoutUrls = description.replace(URL_IN_TEXT, ' ');
  return NAV_VERB.test(description) && !MORE_WORK.test(withoutUrls);
}

/**
 * Whether a verified navigation to `reachedUrl` completes a navigation-only
 * step: the tab is at the step's own destination (see navigationTarget). A
 * step without a destination of its own is not decided here.
 */
export function navigationCompletesStep(description: string, instruction: string, reachedUrl: string | undefined): boolean {
  const target = navigationTarget(description, instruction);
  return !!target && sameDestination(reachedUrl, target);
}

/** How a step that asks to read something begins. "Work through the Address stage" and "Give the article a title" do not. */
const ASKS_TO_READ =
  /^\s*(?:(?:then|and|finally|next|now|please|also|first|lastly)[,\s]+)*(?:read|report|get|note|capture|record|tell|show|list|return|state|display|extract|collect|inspect|find|identify|check|confirm|verify|look\s+at|remember|retrieve|obtain|fetch|print|output|provide|give\s+(?:me|us)|what|what's|which|(?:the\s+)?(?:page\s+|current\s+|tab\s+)*(?:title|url|address))\b/i;

/**
 * A step that only reads the current page's title and/or address: carried out
 * from the browser's tab record, without a model decision. Undefined for any
 * other step.
 */
export function metadataReadOf(description: string, tab: { id: number; url: string; title: string } | undefined): { action: InspectPageAction; parts: PagePart[] } | undefined {
  if (!tab || !ASKS_TO_READ.test(description)) return undefined;
  // Planner wording such as "the resulting page" or "the new page" means the tab as it is now.
  const text = description.replace(/\b(?:resulting|destination|new|loaded|opened|target)\s+(page|webpage|web page|site|tab)\b/gi, 'current $1');
  const scope = decideScope({ instruction: text, tab });
  if (scope.mode !== 'page_read' || !tabInfoOnly(scope)) return undefined;
  return { action: { type: 'inspectPage', include: [] }, parts: (scope.parts ?? []).filter((p) => p === 'title' || p === 'url') };
}

/**
 * "What should I do next?" and the like: the approved plan already answers it.
 * Confirmations ("Shall I proceed with the payment?") are not matched: they
 * reach the owner, and the action itself still needs its approval.
 */
const WHAT_NEXT =
  /\b(?:what|how)\s+(?:should|shall|would you like|do you want|can|may)\s+(?:i|me|us)?\s*(?:to\s+)?(?:do|proceed|continue|perform|take)\b|\bwhat(?:'s| is)?\s+(?:the\s+)?next(?:\s+step|\s+action)?\b|\b(?:next|further)\s+(?:step|action|instruction)s?\b.*\?|\banything else\b/i;

export function isWhatNextQuestion(question: string): boolean {
  return WHAT_NEXT.test(question);
}

/** Actions that interact with a page's content: never needed to open a known address. */
const PAGE_INTERACTIONS = new Set(['click', 'clickAt', 'type', 'pressKey', 'select', 'check', 'closeTab']);

/**
 * The address a navigation-only step must open: its own URL; or, when the step
 * names a site ("Navigate to iana.org"), the owner's URL for that site, else
 * that site's home page. Undefined for a step without a destination of its own
 * ("Return to the results"): those are left to the model.
 */
export function navigationTarget(description: string, instruction: string): URL | undefined {
  if (!isNavigationStep(description)) return undefined;
  const own = urlsIn(description);
  if (own.length) return own[0];
  // File names ("report.pdf", "index.html") are not sites.
  const hosts = (description.match(HOST_IN_TEXT) ?? []).map(bareHost).filter((h) => !/\.(?:html?|php|aspx?|pdf|js|json|txt|md|csv|xml|png|jpe?g|gif|svg)$/.test(h));
  if (!hosts.length) return undefined;
  const given = urlsIn(instruction).find((u) => hosts.includes(bareHost(u.hostname)));
  return given ?? parse(`https://${hosts[0]}/`);
}

/**
 * Why an action is outside a navigation-only step with a known address
 * (Live Test 04: a click on an unrelated element while the plan only said
 * "open this address"), or undefined when it is not.
 */
export function navigationStepRefusal(description: string, instruction: string, actionType: string): string | undefined {
  if (!PAGE_INTERACTIONS.has(actionType)) return undefined;
  const target = navigationTarget(description, instruction);
  if (!target) return undefined;
  return `This step only opens ${target.href}. Use navigate with that address; clicking or typing on a page is outside this step of the approved plan.`;
}

/**
 * A question about the agent's internal element references ("Which ref should
 * I click, e12?"). Narrower than the read-only check: a booking reference or a
 * reference number the owner must supply is a real question and still reaches them.
 */
const ELEMENT_REF_QUESTION = /\b(?:f\d+:)?e\d+\b|\belement\s+(?:ref(?:erence)?|id)s?\b|\bref(?:erence)?s?\s+(?:of|for|to)\s+(?:the\s+)?(?:element|button|link|field|input)\b|\bwhich\s+(?:element|ref)\b/i;

export function asksAboutElementRef(question: string): boolean {
  return ELEMENT_REF_QUESTION.test(question);
}
