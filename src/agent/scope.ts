import type { PagePart, TaskScope } from './types';
import { maskOrigins, parseTabFilter } from './tabScope';

/**
 * The authorization boundary of a task (#144), decided by code from the
 * user's own words when the task is created, never by the model and never
 * from page content.
 *
 * A request to read the page the user is on ("what is the title of this
 * conversation?", "inspect this page", "list the headings here") becomes a
 * page_read task:
 * - the current tab is read directly, without the model choosing actions;
 * - nothing is clicked, typed, submitted or navigated, and the tab and its
 *   document must stay the one the task started on;
 * - the answer is formatted from what was read, or, for a question or a
 *   summary, written by the model in one call with no tools.
 *
 * Anything that names a change, a navigation or another site is not a page
 * read; such tasks keep the planner and the model-driven loop.
 */

/** Words that ask for a change, a navigation or a choice on a page. */
const WRITE_WORDS =
  /\b(click|press|tap|type|enter|fill|write|post|publish|submit|send|reply|comment|buy|order|purchase|pay|checkout|book|reserve|sign ?(in|up|out)|log ?(in|out)|login|register|subscribe|unsubscribe|delete|remove|edit|change|update|rename|upload|download|install|accept|decline|approve|reject|like|follow|share|add|create|save|select|choose|uncheck|toggle|open|go to|go back|navigate|visit|search|browse|close|switch|scroll|drag|move|set|enable|disable|forward|archive|unarchive|star|rate|flag|pin|unpin|print|translate|block|mute|hide|dismiss|confirm|cancel|apply|claim|vote|invite|join|leave|retweet|repost|upvote|downvote|bookmark|copy|paste|clear|reset|refresh|reload|zoom|expand|collapse|explore)\b/i;
/** "check" is a write only for a checkbox ("check the box", "check the terms option"). */
const CHECK_A_BOX = /\bcheck\s+(?:the\s+|this\s+|that\s+|all\s+)?(?:[\w-]+\s+){0,2}(box|boxes|checkbox(es)?|option|options|item|items)\b/i;
/** "log" is a write in "log in/out" (above), not in "the chat log". */
// A question mark ends a question even when a removed prohibition leaves text after it ("Is there X? Do not click anything.").
const READ_WORDS =
  /\b(inspect|read|list|show|extract|get|what|what's|which|who|when|where|how|tell|summari[sz]e|describe|analy[sz]e|review|find|identify|report|give|display|count|check|look|see|headings?|links?|title|url|address|meta(data)?|text|tabs?|outline|structure|overview|name)\b|\?(?=[\s.!]*$|\s)/i;
const URL_OR_DOMAIN = /https?:\/\/|\bwww\.|\b[a-z0-9-]+\.(com|org|net|io|ai|dev|app|co|edu|gov|fr|de|uk|ca|info|biz|me|tv|us)\b/i;
/**
 * The page the user is on: "this page", "this ChatGPT conversation", "the current tab", "the page", "here". "The"
 * counts only right before the noun or with current/active/open: "the pricing page" names another page.
 */
const PAGE_NOUN = '(?:web\\s*)?(?:page|site|tab|website|web site|webpage|article|document|conversation|chat|thread|screen|window|post)';
const THIS_PAGE = new RegExp(
  `\\b(?:this|current|active)\\s+(?:[\\w.'-]+\\s+){0,2}?${PAGE_NOUN}\\b|\\b(?:the|my)\\s+(?:current\\s+|active\\s+|open\\s+|same\\s+)?${PAGE_NOUN}\\b|\\b(?:here|on screen|this one)\\b`,
  'i',
);
/** Another page named by its kind or name: "the pricing page", "a different site", "another tab". */
const OTHER_PAGE = new RegExp(`\\b(?:the|a|an|another|other)\\s+(?!current\\b|active\\b|open\\b|same\\b|this\\b)[\\w'-]+\\s+${PAGE_NOUN}\\b|\\b(?:on|from|at|in)\\s+(?:another|other|a different)\\b`, 'i');
/** Attributes of a page: asking for them alone means the current page. */
const PAGE_ATTRIBUTE = /\b(title|url|address|headings?|links?|meta(data)?|outline|structure)\b/i;

/** Verbs that a user may forbid explicitly ("do not click or navigate"). */
const FORBIDDEN_VERB =
  '(?:click|press|tap|type|enter|fill|write|submit|send|post|navigate|go|open|visit|browse|scroll|change|edit|modify|delete|remove|follow|leave|interact|touch|select|move|close|switch|search|explore|reload|refresh|use|alter|act)';
/** What a forbidden verb may apply to: "with any elements", "on anything", "away from the page", "the links". */
const NEGATED_OBJECT =
  "(?:\\s+(?:away|elsewhere|anywhere|around))?(?:\\s+(?:with|on|in|to|from|into|through|onto|at))?(?:\\s+(?:any|anything|the|this|that|these|those|other|all|its|it|them|a|an))?(?:\\s+(?:anything|elements?|links?|buttons?|controls?|fields?|inputs?|forms?|menus?|items?|options?|pages?|site|tabs?|content|it|them|thing|things|else|other|away|elsewhere))?";
/** "do not click or navigate", "without clicking anything", "never navigate away", "do not interact with any elements": a limit, not a request (#144). */
const NEGATED_VERB = `${FORBIDDEN_VERB}(?:ing|s|ed)?${NEGATED_OBJECT}`;
const NEGATED = new RegExp(
  `\\b(?:do not|don't|dont|never|must not|mustn't|should not|shouldn't|without|no|not)\\s+(?:to\\s+)?${NEGATED_VERB}(?:\\s*(?:,|or|and|nor|/)\\s*${NEGATED_VERB})*\\b`,
  'gi',
);

/** Normalises phrases that describe what to read, not an action ("open tabs", "open page"), and drops explicit prohibitions. */
function normalise(text: string): string {
  return text
    .trim()
    .replace(NEGATED, ' ')
    // "currently open browser tabs", "open Chrome tabs" (Live Test 13): an adjective, not a request to open anything.
    .replace(/\b(?:currently\s+|now\s+)?open\s+(?:browser|chrome|web)\s+(tabs?)\b/gi, 'browser $1')
    .replace(/\bopen\s+(tabs?|page|site|website|webpage|conversation|chat)\b/gi, '$1')
    .replace(/\b(tabs?)\s+(?:(?:that\s+)?(?:are|is)\s+|(?:that\s+)?(?:i|you|we)\s+(?:currently\s+)?(?:have|has)\s+|do\s+(?:i|you|we)\s+have\s+)?(?:currently\s+|now\s+|still\s+)?open\b/gi, '$1 are listed');
}

/** The words with explicit prohibitions removed ("do not click or navigate"), as `decideScope` reads them (#174, PERF-11). */
export const withoutProhibitions = (instruction: string): string => normalise(instruction);

/** Whether the words ask for a change or a navigation. */
export function asksForChange(instruction: string): boolean {
  const t = normalise(instruction);
  return WRITE_WORDS.test(t) || CHECK_A_BOX.test(t) || URL_OR_DOMAIN.test(t);
}

/** Whether the words only ask to read (any page). */
export function asksOnlyToRead(instruction: string): boolean {
  const t = normalise(instruction);
  if (!t || t.length > 600) return false;
  return READ_WORDS.test(t) && !asksForChange(t);
}

/**
 * "Address" is the page's own URL only when the words say so: unqualified ("the address", "its address"), qualified by
 * the page ("page address", "web address"), or "address of this page". An email, postal or IP address, or an address
 * "shown on" the page, is page content (#134): answering it with the URL would be wrong, so an unknown qualifier
 * counts as content.
 */
const PAGE_ADDRESS_BEFORE = new RegExp(
  `^(?:the|this|its|an?|and|or|web|url|current|active|full|exact|complete|what|which|read|show|get|give|me|list|tell|display|report|extract|copy|find|identify|collect|check|only|just|title|${PAGE_NOUN}(?:['’]s)?)$`,
  'i',
);
const PAGE_ADDRESS_OF = new RegExp(`^\\s+(?:of|for)\\s+(?:(?:this|the|my|each|every|all)\\s+)?(?:(?:current|active|open)\\s+)?(?:[\\w.'-]+\\s+)?${PAGE_NOUN}s?\\b`, 'i');
const ADDRESS_ELSEWHERE = /^\s+(?:(?:of|for|on|in|from|at)\b|(?:that\s+is\s+|which\s+is\s+)?(?:shown|listed|displayed|given|mentioned|written|printed|provided|published)\b)/i;

/** Which addresses the words name: the page's own (its URL), and any that is part of the page's content. */
function addressesNamed(text: string): { page: boolean; content: boolean } {
  const out = { page: false, content: false };
  for (const m of text.matchAll(/(?:([\w'’-]+)\s+)?\baddress\b/gi)) {
    const after = text.slice(m.index + m[0].length);
    const own = (!m[1] || PAGE_ADDRESS_BEFORE.test(m[1])) && (PAGE_ADDRESS_OF.test(after) || !ADDRESS_ELSEWHERE.test(after));
    out[own ? 'page' : 'content'] = true;
  }
  return out;
}

/** The page parts the user named, in a fixed order. */
export function namedParts(instruction: string): PagePart[] {
  const t = instruction.toLowerCase();
  const parts: PagePart[] = [];
  if (/\btitle\b|\bname of (this|the)\b/.test(t)) parts.push('title');
  if (/\b(url|link (of|to) (this|the) (page|tab|conversation|chat))\b/.test(t) || addressesNamed(t).page) parts.push('url');
  if (/\bheadings?\b|\boutline\b|\bstructure\b|\bsections?\b/.test(t)) parts.push('headings');
  if (/\blinks?\b/.test(t) && !/\blink (of|to) (this|the) (page|tab|conversation|chat)\b/.test(t)) parts.push('links');
  if (/\bmeta(data)?\b|\bdescription\b|\bcanonical\b|\blanguage\b/.test(t)) parts.push('meta');
  if (/\b(visible\s+)?text\b|\bcontents?\b/.test(t)) parts.push('text');
  if (TABS.test(t)) parts.push('tabs');
  return parts;
}

/** The open tabs as a list ("list my open tabs", "which tabs are open?"), read from the browser's tab records. */
const TABS =
  /\b(?:all|my|open|the|which|what|other|browser|chrome|current|these)\s+(?:open\s+)?tabs\b|\b(?:every|each)\s+(?:open\s+|browser\s+)?tab\b|\btabs\s+(?:are\s+)?(?:open|listed)\b|\b(?:list|show|enumerate|count)\s+(?:me\s+)?(?:only\s+)?(?:the\s+|all\s+|of\s+)?tabs\b|\b(?:list|show)\s+(?:only\s+)?tab\s+(?:id\s+)?#?\d+\b|\b(?:list|number)\s+of\s+(?:open\s+)?tabs\b|\btab\s+list\b|\bhow\s+many\s+tabs\b/i;

/** The current page named on its own ("this page", "the current tab"), as opposed to every tab. */
const THIS_PAGE_ONLY = /\b(?:this|current|active)\s+(?:web\s*)?(?:page|tab|site|webpage)\b/i;

/** Requests that need an answer written from the page, not a listing of parts. */
const NEEDS_ANSWER =
  /\b(summari[sz]e|summary|describe|overview|analy[sz]e|review|explain|about|find|identify|who|when|where|why|how|which|does|is there|are there|any|main point|key point|takeaway|tl;?dr)\b/i;

export interface ScopeInput {
  instruction: string;
  /** The tab the task starts on and what it showed then (from the browser, not the page). */
  tab?: { id: number; url: string; title: string };
  /** A helper of a read-only coordinator, or a caller that requires read-only. */
  forceReadOnly?: boolean;
  /** Table jobs, workflow steps and delegated helpers keep their own flows. */
  embedded?: boolean;
}

/** Decides the task's scope from the user's own words (#144). */
export function decideScope(input: ScopeInput): TaskScope {
  const words = normalise(input.instruction);
  // A tab list "belonging to 127.0.0.1:4173" or "on example.com" names a filter, not a site to visit.
  const listsTabs = TABS.test(words);
  const text = listsTabs ? maskOrigins(words) : words;
  const origin = input.tab && { tabId: input.tab.id, origin: { url: input.tab.url, title: input.tab.title } };
  const change = asksForChange(text);
  if (change && !input.forceReadOnly) return { mode: 'act', reason: 'The instruction asks for a change, a navigation or another site.', ...origin };
  const readOnly = asksOnlyToRead(text) || !!input.forceReadOnly;
  if (!readOnly) return { mode: 'act', reason: 'The instruction does not only ask to read.', ...origin };
  const tabsOnly = TABS.test(text) && !input.embedded && !!input.tab;
  const aboutThisPage = tabsOnly || THIS_PAGE.test(text) || (PAGE_ATTRIBUTE.test(text) && !OTHER_PAGE.test(text));
  // A coordinator (delegation on) that reads the current page stays model-driven, but read-only.
  if (input.embedded && aboutThisPage) return { mode: 'read', reason: 'Read-only request about the current page, run by a coordinator.', ...origin };
  if (input.embedded || !input.tab || !aboutThisPage) {
    // Reading elsewhere ("find the cheapest hotel") may need navigation: only a forced read-only scope is fixed here;
    // otherwise the interpreter may still mark the task read-only, which is then enforced the same way.
    if (input.forceReadOnly) return { mode: 'read', reason: 'Read-only by the caller (a read-only coordinator’s helper).', ...origin };
    return { mode: 'act', reason: input.embedded ? 'Part of a larger flow: its own approvals and limits apply.' : !input.tab ? 'No tab to read: planned by the model.' : 'Reads, but not only the current page: planned by the model.', ...origin };
  }
  let parts = namedParts(text);
  // "Their titles and URLs", "the title of each tab": the tab list already gives every tab's title and address
  // (Live Test 13); they are not the current page's title and address.
  if (tabsOnly && parts.includes('tabs') && !THIS_PAGE_ONLY.test(text)) parts = parts.filter((p) => p !== 'title' && p !== 'url');
  // Named parts only ("the title", "headings and links") are listed as read; anything else is answered from the page.
  const plain = text.replace(/\bwhat('s| is| are)\b/gi, '').replace(/\b(which|what)\s+(open\s+)?tabs\b/gi, 'tabs').replace(/\bhow\s+many\s+tabs\b/gi, 'tabs');
  const answer: TaskScope['answer'] = parts.length && !NEEDS_ANSWER.test(plain) && !addressesNamed(text).content ? 'format' : 'model';
  const tabsList = parts.length === 1 && parts[0] === 'tabs';
  // The constraints on the tab list ("belonging to 127.0.0.1:4173", "of the Alpha project", "in this window") and what
  // to show for each tab. A qualifier no filter can apply is kept as unresolved: the list is then never read whole.
  const filter = parts.includes('tabs') ? parseTabFilter(words) : undefined;
  const tabFilter = filter && (narrowsList(filter, answer) || filter.show.groups) ? (answer === 'model' ? withoutUnresolved(filter) : filter) : undefined;
  return {
    mode: 'page_read',
    reason: tabsList ? 'Read-only list of the open tabs, from the browser’s tab records (no page access, nothing switched, moved or closed).' : 'Read-only request about the current page.',
    parts,
    answer,
    ...(tabFilter && { tabFilter }),
    ...origin,
  };
}

/** A question about the tabs ("which tabs are about cooking?") is answered by the model: its topic is not a filter. */
const withoutUnresolved = ({ unresolved: _u, ...f }: NonNullable<TaskScope['tabFilter']>): NonNullable<TaskScope['tabFilter']> => f;
const narrowsList = (f: NonNullable<TaskScope['tabFilter']>, answer: TaskScope['answer']): boolean =>
  f.origins.length > 0 || f.project !== undefined || f.window !== undefined || f.tabIds !== undefined || (answer === 'format' && f.unresolved !== undefined);

/** Whether a scope forbids any change to pages. */
export const isReadScope = (scope: TaskScope | undefined): boolean => scope?.mode === 'page_read' || scope?.mode === 'read';

/** The same document: same URL apart from the fragment (#section). */
export function sameDocument(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const strip = (u: string) => {
    try {
      const x = new URL(u);
      x.hash = '';
      return x.href;
    } catch {
      return u.split('#')[0];
    }
  };
  return strip(a) === strip(b);
}

/** The host of a URL, for messages (never the path: it can identify a private conversation). */
export function hostOf(url: string | undefined): string {
  if (!url) return 'the page';
  try {
    return new URL(url).host || 'the page';
  } catch {
    return 'the page';
  }
}
