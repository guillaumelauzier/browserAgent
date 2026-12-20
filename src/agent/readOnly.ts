import type { BrowserAction, InspectPart } from '../shared/types/actions';
import type { PageInspection, TabInfo } from '../shared/types/results';
import type { Plan, TaskSpec } from './types';
import { redactUrl } from '../security/audit/AuditLog';

/**
 * Read-only tasks and the deterministic fast path (#144).
 *
 * A task is read-only when the user's own instruction only asks to read,
 * inspect, list or summarise, and names nothing that changes a page. A
 * read-only task is offered read-only tools only, and any other action is
 * refused before execution, whatever the model asks for.
 *
 * A few common read-only requests about the current page (address and
 * title, headings, links, metadata, visible text, tabs, a summary) need no
 * model to interpret, plan or choose actions: their plan is built here, with
 * one direct read-only action, and still goes through plan approval in
 * supervised mode. The answer is formatted from the result; only a summary
 * asks the model (one call).
 */

const WRITE_WORDS =
  /\b(click|press|tap|type|enter|fill|write|post|publish|submit|send|reply|comment|buy|order|purchase|pay|checkout|book|reserve|sign ?(in|up|out)|log ?(in|out)|login|register|subscribe|unsubscribe|delete|remove|edit|change|update|rename|upload|download|install|accept|decline|approve|reject|like|follow|share|add|create|save|select|choose|check|uncheck|toggle|open|go to|navigate|visit|search|browse|close|switch|scroll|drag|move|set|enable|disable|log|forward|mark|archive|unarchive|star|rate|flag|pin|unpin|print|translate|block|report|mute|hide|dismiss|confirm|cancel|apply|claim|vote|invite|join|leave|retweet|repost|upvote|downvote|bookmark|copy|paste|clear|reset|refresh|reload|zoom)\b/i;
const READ_WORDS = /\b(inspect|read|list|show|extract|get|what|which|tell|summari[sz]e|describe|analy[sz]e|review|find|identify|report|give|display|count|how many|headings?|links?|title|url|address|meta(data)?|text|tabs?|outline|structure|overview)\b/i;

/** Whether the instruction only asks to read (the user's own words, trusted). */
export function isReadOnlyInstruction(instruction: string): boolean {
  // "open tabs" and "open page" describe what to read, not an action.
  const text = instruction.trim().replace(/\bopen\s+(tabs?|page|site|website)\b/gi, '$1');
  if (!text || text.length > 400) return false;
  return READ_WORDS.test(text) && !WRITE_WORDS.test(text) && !/https?:\/\/|\bwww\./i.test(text);
}

/**
 * Read-only from the user's words alone only when they are about the current
 * page or tabs (#144 review): "find the cheapest hotel" reads too, but needs
 * navigation, so it is left to the interpreter's judgement.
 */
export function isReadOnlyPageInstruction(instruction: string): boolean {
  return isReadOnlyInstruction(instruction) && (THIS_PAGE.test(instruction) || /\btabs\b/i.test(instruction));
}

export type FastPathIntent = 'page_info' | 'headings' | 'links' | 'meta' | 'text' | 'page_parts' | 'tabs' | 'summary';

export interface FastPath {
  intent: FastPathIntent;
  action: BrowserAction;
  /** Whether the answer needs a model (a summary): one call. */
  needsModel: boolean;
}

const THIS_PAGE = /\b(this|the|current|active|open)\s+(web\s*)?(page|site|tab|website|article|document)\b|\bhere\b/i;

/** A deterministic plan for a common read-only request about the current page, or undefined. */
export function matchFastPath(instruction: string): FastPath | undefined {
  if (!isReadOnlyInstruction(instruction)) return undefined;
  const t = instruction.toLowerCase();
  const inspect = (include: InspectPart[], extra: Partial<Extract<BrowserAction, { type: 'inspectPage' }>> = {}): BrowserAction => ({ type: 'inspectPage', include, ...extra });
  if (/\btabs\b/.test(t) && /\b(list|show|which|what|open)\b/.test(t)) return { intent: 'tabs', action: { type: 'listTabs' }, needsModel: false };
  if (!THIS_PAGE.test(t)) return undefined;
  if (/\b(summari[sz]e|describe|overview|analy[sz]e|review|inspect|what is (this|the) (page|site|article) about)\b/.test(t)) {
    return { intent: 'summary', action: inspect(['meta', 'headings', 'links', 'text'], { maxLinks: 40, maxTextLength: 6_000 }), needsModel: true };
  }
  // Every part the request names is read in the same single inspection.
  const parts: [InspectPart, Exclude<FastPathIntent, 'page_parts' | 'tabs' | 'summary' | 'page_info'>][] = [];
  if (/\bheadings?\b|\boutline\b|\bstructure\b/.test(t)) parts.push(['headings', 'headings']);
  if (/\blinks?\b/.test(t)) parts.push(['links', 'links']);
  if (/\bmeta(data)?\b|\bdescription\b|\bcanonical\b/.test(t)) parts.push(['meta', 'meta']);
  if (/\b(visible\s+)?text\b|\bcontent\b|\bread\b/.test(t)) parts.push(['text', 'text']);
  if (parts.length) {
    const include = parts.map(([p]) => p);
    return { intent: parts.length === 1 ? parts[0]![1] : 'page_parts', action: inspect(include, { ...(include.includes('links') && { maxLinks: 100 }), ...(include.includes('text') && { maxTextLength: 6_000 }) }), needsModel: false };
  }
  if (/\b(url|address|title)\b/.test(t)) return { intent: 'page_info', action: inspect([]), needsModel: false };
  return undefined;
}

const STEP_TEXT: Record<FastPathIntent, string> = {
  page_info: 'Read the address and title of the current page (read-only)',
  headings: 'Read the headings of the current page (read-only)',
  links: 'Read the link labels and destinations on the current page (read-only)',
  meta: 'Read the metadata of the current page (read-only)',
  text: 'Read the visible text of the current page (read-only)',
  page_parts: 'Read the requested parts of the current page (read-only)',
  tabs: 'List the tabs this task may use (read-only)',
  summary: 'Read the current page: metadata, headings, links and visible text (read-only)',
};

export function fastPathSpec(instruction: string): TaskSpec {
  return { goal: instruction.trim(), inputs: {}, constraints: ['Read-only: do not click, type, submit or navigate.'], successCriteria: ['The requested information is reported.'], readOnly: true };
}

export function fastPathPlan(fp: FastPath): Plan {
  return { steps: [{ id: 's1', kind: 'subgoal', description: STEP_TEXT[fp.intent], idempotent: true, direct: fp.action }], revision: 1 };
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The answer for a fast path that needs no model, formatted from the action's result. */
export function formatFastPathAnswer(intent: FastPathIntent, result: unknown): string {
  if (intent === 'tabs') {
    const tabs = (result as TabInfo[] | undefined) ?? [];
    if (!tabs.length) return 'No matching tabs are available to this task.';
    return [
      `Open tabs (${tabs.length}):`,
      ...tabs.map((t) => `- Tab ${t.id} (window ${t.windowId}): ${clip(t.title || '(untitled)', 120)} — ${clip(redactUrl(t.url), 200)}${t.active ? ' (active in window)' : ''}`),
    ].join('\n');
  }
  const p = (result as PageInspection | undefined) ?? { url: '', title: '' };
  const head = `Page: ${clip(p.title || '(untitled)', 200)}\nAddress: ${clip(p.url, 300)}`;
  if (intent === 'page_parts') {
    const sections = (['headings', 'links', 'meta', 'text'] as const).filter((k) => (k === 'meta' ? p.meta : k === 'text' ? p.text !== undefined : p[k]) !== undefined);
    return [head, ...sections.map((k) => formatFastPathAnswer(k, p).split('\n').slice(2).join('\n').trim())].filter(Boolean).join('\n\n');
  }
  switch (intent) {
    case 'page_info':
      return head;
    case 'headings': {
      const hs = p.headings ?? [];
      return [head, hs.length ? `${hs.length} heading(s):` : 'No visible headings.', ...hs.map((h) => `${'  '.repeat(Math.max(0, h.level - 1))}- H${h.level} ${h.text}`)].join('\n');
    }
    case 'links': {
      const ls = p.links ?? [];
      return [head, ls.length ? `${ls.length} link(s)${p.linksOmitted ? ` (${p.linksOmitted} more not listed)` : ''}:` : 'No visible links.', ...ls.map((l) => `- ${l.text} → ${l.href}${l.sameOrigin ? '' : ' (external)'}`)].join('\n');
    }
    case 'meta': {
      const m = p.meta ?? {};
      const rows = Object.entries({ Language: p.lang, Description: m.description, Canonical: m.canonical, 'Open Graph title': m.ogTitle, 'Open Graph description': m.ogDescription, 'Site name': m.ogSiteName, Type: m.ogType, Robots: m.robots }).filter(([, v]) => v);
      return [head, ...(rows.length ? rows.map(([k, v]) => `${k}: ${v}`) : ['No metadata found.'])].join('\n');
    }
    case 'text':
      return [head, p.text ? `Visible text${p.textTruncated ? ' (first part)' : ''}:\n${p.text}` : 'No visible text.'].join('\n\n');
    default:
      return head;
  }
}

/** Compact rendering of an inspection for the model (data, inside an untrusted block by the caller). */
export function renderInspection(p: PageInspection, maxChars = 6_000): string {
  const out: string[] = [`URL: ${p.url}`, `Title: ${p.title}`];
  if (p.lang) out.push(`Language: ${p.lang}`);
  const m = p.meta;
  if (m) for (const [k, v] of Object.entries(m)) if (v) out.push(`meta.${k}: ${clip(v, 300)}`);
  if (p.headings?.length) out.push('Headings:', ...p.headings.map((h) => `${'  '.repeat(Math.max(0, h.level - 1))}H${h.level} ${h.text}`));
  if (p.links?.length) out.push(`Links (${p.links.length}${p.linksOmitted ? `, ${p.linksOmitted} omitted` : ''}):`, ...p.links.map((l) => `- ${l.text} → ${l.href}`));
  if (p.text) out.push(`Visible text${p.textTruncated ? ' (truncated)' : ''}:`, p.text);
  return clip(out.join('\n'), maxChars);
}

/**
 * A read-only plan of several plain reading steps becomes one step (#144): one
 * inspection answers them all, so each extra step only costs model calls.
 * Plans with conditions, loops or questions are left as they are.
 */
export function compactReadOnlyPlan(plan: Plan): Plan {
  const steps = plan.steps;
  if (steps.length < 2 || !steps.every((s) => s.kind === 'subgoal' && !s.direct)) return plan;
  const description = steps.map((s) => s.description.replace(/[.\s]+$/, '')).join('; ');
  return { revision: plan.revision, steps: [{ id: steps[0]!.id, kind: 'subgoal', description: description.length > 500 ? `${description.slice(0, 499)}…` : description, idempotent: true }] };
}
