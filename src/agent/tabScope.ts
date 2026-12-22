import type { TabInfo } from '../shared/types/results';
import { redactUrl } from '../security/audit/AuditLog';

/**
 * Scoped tab inventory: "List all open browser tabs belonging to 127.0.0.1:4173, including their tab IDs, titles and
 * URLs."
 *
 * A tab list is a read of the browser's own tab records, done in code (#144). Before this module it listed every tab
 * whatever the request said, so a constraint such as "belonging to 127.0.0.1:4173" was ignored. Unrelated tabs,
 * private conversation URLs included (#44), then reached the answer, and the read alone marked the objective met.
 *
 * Here the owner's words are parsed by fixed patterns into a filter: origin, hostname or port; a configured project
 * (#66 session tabs); the current window or a window ID. The filter only narrows the tabs this task owns
 * (`visibleTabs`, applied at dispatch); it never grants access to another tab. It is applied **before**
 * anything is formatted, stored on the task, or given to a model. A qualifier that cannot be read as one of these
 * filters is never ignored. The task lists nothing and reports the objective as not met, naming the words it could
 * not apply.
 *
 * Pure: no browser access. The orchestrator reads the tabs, resolves a project to its tab IDs, and looks up group
 * titles.
 */

/** An origin, hostname or port the owner named. */
export interface OriginFilter {
  /** "http" or "https" when the owner wrote a scheme. */
  scheme?: 'http' | 'https';
  /** Lowercase hostname, or an IP address ("127.0.0.1", "[::1]"). Absent for a port-only filter. */
  host?: string;
  /** The port the owner wrote ("4173"). Absent: any port of that host. */
  port?: string;
}

export interface TabFilter {
  /** Any of these origins (exact hostname, no subdomains; exact port when one is named). */
  origins: OriginFilter[];
  /** A configured research project, by the name the owner wrote. */
  project?: string;
  /** The window of the tab the task started on, or a Chrome window ID. */
  window?: 'current' | number;
  /** Chrome tab IDs the owner named ("tabs 41 and 72"). */
  tabIds?: number[];
  /** Whether to show tab group membership. Tab and window IDs are always shown. */
  show: { groups: boolean };
  /** Words that look like a constraint but match no supported filter. The task never ignores them. */
  unresolved?: string;
}

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

/** "127.0.0.1:4173", "http://localhost:5173", "example.test", "[::1]:8080", with an optional path that is ignored. */
const ORIGIN_RE = /(?:\b(https?):\/\/)?(\b(?:\d{1,3}\.){3}\d{1,3}\b|\blocalhost\b|\[[0-9a-f:]+\]|\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}\b)(?::(\d{1,5}))?(?:\/[^\s,;)"'”]*)?/gi;
/** Words that end a sentence and look like a hostname ("titles.and"…) never do, but file-like words could. */
const NOT_A_HOST = /^(?:e\.g|i\.e|etc\.\w+)$/i;

const PORT_RE = /\b(?:on|at|using|with|via)?\s*port\s+(\d{1,5})\b/gi;
/** "for the Alpha project", "of "Big Data" project": a preposition, then the name, then "project". */
const PROJECT_AFTER_RE =
  /\b(?:for|in|of|from|to)\s+(?:the\s+|my\s+|our\s+)?(?:["“«']([^"”»']{1,80})["”»']|([\p{L}\p{N}][\p{L}\p{N}_-]{0,40}(?:\s+[\p{L}\p{N}][\p{L}\p{N}_-]{0,40}){0,2}?))\s+project\b/iu;
/** "project Alpha", "project named "Big Data"". */
const PROJECT_BEFORE_RE = /\bproject\s+(?:named\s+|called\s+)?(?:["“«']([^"”»']{1,80})["”»']|([\p{L}\p{N}][\p{L}\p{N}_-]{0,40}))/iu;
/** Words that are never a project name ("the project", "project tabs"). */
const NOT_A_NAME = /^(?:the|this|that|my|our|a|an|current|same|each|every|any|research|tabs?|its|their|and|or|with|including|ids?|titles?|urls?)$/i;
const WINDOW_CURRENT_RE = /\b(?:in|from|of|on)\s+(?:this|the\s+current|my\s+current|the\s+same|the\s+active|my|the)\s+(?:browser\s+|chrome\s+)?window\b/gi;
const WINDOW_ID_RE = /\b(?:in|from|of|on)\s+(?:the\s+)?(?:browser\s+|chrome\s+)?window\s+(?:id\s+)?#?(\d{1,10})\b/gi;

/** "tabs 41, 72 and 103", "tab ID 41". */
const TAB_IDS_RE = /\btabs?\s+(?:ids?\s+)?(#?\d+(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)#?\d+)*)\b/i;
/** Field request: "with their groups". */
const SHOW_GROUPS = /\b(?:tab\s+)?groups?\b|\bgroup\s+membership\b/i;

/**
 * Words allowed around a tab list once the supported filters and field requests are taken out. Anything else that
 * qualifies the tabs ("belonging to the staging server", "about cooking") is a constraint this module cannot apply.
 */
const ALLOWED = new Set(
  (
    'list listed listing show display enumerate count give tell report return print output get read me us please kindly can could would you i we what which ' +
    'how many number are is be there do have has had all every each any the a an my our your their its of them these those that this it ' +
    'currently current now right still presently open opened browser chrome web tabs tab with and or plus along as well including include includes ' +
    'together alongside also both titles title names name urls url addresses address links link ids id identifiers identifier window windows ' +
    'group groups membership in from on at for to by belonging belong belongs that are which matching match per one exactly only just simply ' +
    'details detail info information ORIGIN PROJECT WINDOW PORT their respective'
  ).split(/\s+/),
);

/** A word that introduces a constraint: kept as the "unresolved" text when what follows is not a supported filter. */
const QUALIFIER = /\b(belonging\s+to|belongs?\s+to|from|on|at|for|matching|that\s+match|whose|with\s+(?:the\s+)?(?:url|address|domain|host|origin)|hosted\s+on|served\s+(?:from|by)|related\s+to|associated\s+with|about|under|within|containing|in)\s+(.{1,60})/i;

/** The origins named in the words (any of them). */
function originsIn(text: string): { origins: OriginFilter[]; rest: string } {
  const origins: OriginFilter[] = [];
  const rest = text.replace(ORIGIN_RE, (m, scheme: string | undefined, host: string, port: string | undefined) => {
    if (NOT_A_HOST.test(host)) return m;
    // "titles.Do" from a missing space, file names ("report.pdf"): a hostname here needs a known shape.
    const h = host.toLowerCase();
    const ip = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(h);
    if (ip && h.split('.').some((o) => Number(o) > 255)) return m;
    if (!ip && h !== 'localhost' && !h.startsWith('[') && /\.(?:pdf|png|jpe?g|gif|txt|csv|json|html?|js|ts|md|docx?|xlsx?)$/i.test(h)) return m;
    if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return m;
    const o: OriginFilter = { host: h, ...(scheme && { scheme: scheme.toLowerCase() as 'http' | 'https' }), ...(port !== undefined && { port: String(Number(port)) }) };
    if (!origins.some((x) => x.host === o.host && x.port === o.port && x.scheme === o.scheme)) origins.push(o);
    return ' ORIGIN ';
  });
  return { origins, rest };
}

/** The words with each origin replaced by a placeholder: "tabs on example.com" names a filter, not a site to visit. */
export const maskOrigins = (text: string): string => originsIn(text).rest;

/**
 * The tab filter the words ask for, or undefined when the words do not ask for a list of tabs at all. Call it only
 * for a request already scoped as a tab list (`decideScope`); it never widens what a task may do.
 */
export function parseTabFilter(instruction: string): TabFilter {
  let t = ` ${(instruction ?? '').replace(/\s+/g, ' ').trim()} `;
  const show = { groups: SHOW_GROUPS.test(t) };

  let project: string | undefined;
  for (const re of [PROJECT_AFTER_RE, PROJECT_BEFORE_RE]) {
    const p = re.exec(t);
    const name = p ? (p[1] ?? p[2] ?? '').trim() : '';
    if (p && name && !name.split(/\s+/).some((w) => NOT_A_NAME.test(w))) {
      project = name;
      t = t.replace(p[0], ' PROJECT ');
      break;
    }
  }

  let window: TabFilter['window'];
  t = t.replace(WINDOW_ID_RE, (_m, id: string) => {
    window = Number(id);
    return ' WINDOW ';
  });
  t = t.replace(WINDOW_CURRENT_RE, () => {
    window ??= 'current';
    return ' WINDOW ';
  });

  const ports: string[] = [];
  t = t.replace(PORT_RE, (_m, port: string) => {
    const n = Number(port);
    if (n >= 1 && n <= 65535) ports.push(String(n));
    return ' PORT ';
  });

  const found = originsIn(t);
  t = found.rest;
  const origins = [...found.origins, ...ports.map((port) => ({ port }))];

  let tabIds: number[] | undefined;
  t = t.replace(TAB_IDS_RE, (_m, list: string) => {
    tabIds = list.match(/\d+/g)!.map(Number);
    return ' tabs ';
  });

  const unresolved = leftoverConstraint(t);
  return { origins, ...(project !== undefined && { project }), ...(window !== undefined && { window }), ...(tabIds && { tabIds }), show, ...(unresolved && { unresolved }) };
}

/** The words of a qualifier that no supported filter took, or undefined. */
function leftoverConstraint(text: string): string | undefined {
  const words = text
    .replace(/["“”«»'’]/g, ' ')
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter(Boolean);
  const odd = words.filter((w) => !ALLOWED.has(w) && !ALLOWED.has(w.toLowerCase()));
  if (!odd.length) return undefined;
  const q = QUALIFIER.exec(text);
  const clip = (s: string) => s.replace(/\s+(?:ORIGIN|PROJECT|WINDOW|PORT)\b.*$/, '').replace(/[\s.,;:!?]+$/, '').trim();
  return clip(q ? `${q[1]} ${q[2]}` : odd.join(' ')).slice(0, 80) || odd.join(' ').slice(0, 80);
}

/* ------------------------------------------------------------------ */
/* Filtering                                                           */
/* ------------------------------------------------------------------ */

const DEFAULT_PORT: Record<string, string> = { 'http:': '80', 'https:': '443' };

/** Whether a tab's address is on one of the origins: exact hostname, exact port when named, scheme when named. */
export function onOrigin(url: string, o: OriginFilter): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (o.scheme && u.protocol !== `${o.scheme}:`) return false;
  if (o.host !== undefined && u.hostname.toLowerCase() !== o.host) return false;
  if (o.port !== undefined && (u.port || DEFAULT_PORT[u.protocol]) !== o.port) return false;
  return true;
}

/** What the filter needs from the browser, resolved by the orchestrator. */
export interface TabFilterContext {
  /** The window of the tab the task started on. */
  currentWindowId?: number;
  /** The project's tabs (#66 associations), or why there are none. */
  project?: { status: 'found'; tabIds: readonly number[] } | { status: 'unknown' | 'ambiguous' | 'unavailable' };
}

export type TabInventoryStatus = 'listed' | 'unresolved';

export interface TabInventoryResult {
  status: TabInventoryStatus;
  /** The tabs that match, in the browser's order. Only these are kept on the task or shown to anyone. */
  tabs: TabInfo[];
  /** Tabs read but left out (a count only: their titles and addresses are never kept). */
  excluded: number;
  /** Why the filter could not be applied (fixed sentences and the owner's own words only). */
  reason?: string;
  /** The filter in words, for the answer. */
  description: string;
}

/** The filter in words. Origins and the project name come from the owner's own instruction. */
export function describeFilter(f: TabFilter): string {
  const parts: string[] = [];
  if (f.origins.length) parts.push(`on ${f.origins.map((o) => (o.host ? `${o.scheme ? `${o.scheme}://` : ''}${o.host}${o.port ? `:${o.port}` : ''}` : `port ${o.port}`)).join(' or ')}`);
  if (f.project !== undefined) parts.push(`of the project "${f.project}"`);
  if (f.window === 'current') parts.push('in the current window');
  else if (f.window !== undefined) parts.push(`in window ${f.window}`);
  if (f.tabIds) parts.push(`tab ID ${f.tabIds.join(' or ')}`);
  return parts.join(', ');
}

/**
 * Applies the filter to the browser's tab records. Everything that does not match is dropped here, before any
 * formatting, storage or model prompt. A constraint that cannot be applied yields no tabs at all, never every tab.
 */
export function applyTabFilter(tabs: readonly TabInfo[], f: TabFilter, ctx: TabFilterContext = {}): TabInventoryResult {
  const description = describeFilter(f);
  const none = (reason: string): TabInventoryResult => ({ status: 'unresolved', tabs: [], excluded: tabs.length, reason, description });
  if (f.unresolved !== undefined) return none(`"${f.unresolved}" could not be applied as a tab filter (supported: an origin such as 127.0.0.1:4173 or example.test, a port, a configured project, this window or a window ID), so no tab is listed.`);
  let pool = f.tabIds ? tabs.filter((t) => f.tabIds!.includes(t.id)) : [...tabs];
  if (f.window !== undefined) {
    const id = f.window === 'current' ? ctx.currentWindowId : f.window;
    if (id === undefined) return none('The window of the tab this task started on is not known, so no tab is listed.');
    pool = pool.filter((t) => t.windowId === id);
  }
  if (f.project !== undefined) {
    const p = ctx.project;
    if (!p || p.status === 'unavailable') return none(`Project tabs are not available here, so the tabs of the project "${f.project}" cannot be told apart and none is listed.`);
    if (p.status === 'unknown') return none(`No configured project is named "${f.project}", so no tab is listed.`);
    if (p.status === 'ambiguous') return none(`More than one configured project is named "${f.project}", so no tab is listed. Use the exact project name.`);
    if (p.status !== 'found') return none(`The tabs of the project "${f.project}" could not be resolved, so no tab is listed.`);
    const ids = new Set(p.tabIds);
    pool = pool.filter((t) => ids.has(t.id));
  }
  if (f.origins.length) pool = pool.filter((t) => f.origins.some((o) => onOrigin(t.url, o)));
  return { status: 'listed', tabs: pool, excluded: tabs.length - pool.length, description };
}

/* ------------------------------------------------------------------ */
/* Answer                                                              */
/* ------------------------------------------------------------------ */

const clip = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** Said with every scoped list: an empty or short list must not read as a statement about all of the browser's tabs. */
const OWNED_ONLY = 'Only tabs this task started on or opened can be listed; other open tabs were not considered.';

/** The answer, from templates. Tab, window and group numbers are Chrome's IDs, labelled as such; there are no list positions. */
export function formatTabInventory(r: TabInventoryResult, f: TabFilter, groupTitles: ReadonlyMap<number, string> = new Map()): string {
  if (r.status === 'unresolved') return `No tabs listed. ${r.reason ?? ''}`.trim();
  const group = (t: TabInfo): string => {
    if (!f.show.groups) return '';
    if (t.groupId === undefined) return ', no group';
    const title = groupTitles.get(t.groupId);
    return `, group ${t.groupId}${title ? ` "${clip(title, 60)}"` : ''}`;
  };
  const lines = r.tabs.map((t) => `- Tab ${t.id} (window ${t.windowId}${group(t)}): ${clip(t.title || '(untitled)', 120)} — ${clip(redactUrl(t.url), 200)}${t.active ? ' (active in window)' : ''}`);
  const left = r.excluded ? ` ${r.excluded} other tab${r.excluded === 1 ? '' : 's'} of this task did not match.` : '';
  return [
    r.tabs.length ? `Open tabs (${r.tabs.length}):` : 'No matching tabs are available to this task.',
    ...lines,
    `${r.description ? `Filter: ${r.description}.${left} ` : ''}${OWNED_ONLY}`,
    ...(r.tabs.length ? ["Tab, window and group numbers are Chrome's own IDs, not positions in this list."] : []),
  ].join('\n');
}

/* ------------------------------------------------------------------ */
/* Project tabs (#66)                                                  */
/* ------------------------------------------------------------------ */

/**
 * The tabs of the configured project the owner named, from the local session-tab associations (#66). The name must
 * match one project exactly (case and spacing aside). A tab that is not associated with that project's sessions, or
 * whose session is missing, is never counted as the project's.
 */
export function projectTabsFrom(
  projects: readonly { id: string; name: string }[],
  associations: readonly { projectId: string; tabId?: number; state: string }[],
  name: string,
): NonNullable<TabFilterContext['project']> {
  const key = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  const matches = projects.filter((p) => key(p.name) === key(name));
  if (!matches.length) return { status: 'unknown' };
  if (matches.length > 1) return { status: 'ambiguous' };
  const id = matches[0]!.id;
  const tabIds = associations.filter((a) => a.projectId === id && a.tabId !== undefined && a.state !== 'missing').map((a) => a.tabId!);
  return { status: 'found', tabIds: [...new Set(tabIds)] };
}
