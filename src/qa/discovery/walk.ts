/**
 * Finds the pages of a site (#348): opens known pages one at a time, notes
 * the links they show, and decides which to open next. It never presses
 * anything and never submits a form. The state is saved after every page, so
 * a walk that was cut off goes on with the next one.
 */
import { AgentError } from '../../shared/types/results';
import { redactText } from '../findings/text';
import { holdsSecret, isFile, matchesRoute, mayAct, readAddress, repeats, type Address } from './address';
import type { PageFacts, PageState } from './pageLinks';

export interface WalkSettings {
  maxPages: number;
  maxDepth: number;
  /** Pages opened of one kind; the others are known, not opened. */
  perKind: number;
  /** Routes that must be opened, whatever the other limits say about their kind. */
  critical: string[];
  /** Only these routes of the earlier map, and pages that are new on them. Empty: the whole site. */
  changed: string[];
}

export type PageStatus = 'covered' | 'sampled' | 'excluded' | 'inaccessible';
export type Failure = 'status' | 'redirect' | 'unreachable' | 'left-scope' | 'sign-in' | 'refused';

export interface SitePage extends Address {
  source: 'start' | 'critical' | 'sitemap' | 'link';
  depth: number;
  critical?: true;
  /** Missing: not opened yet. */
  status?: PageStatus;
  reason?: string;
  failure?: Failure;
  httpStatus?: number;
  /** Failed loads that may have been chance. */
  tries?: number;
  /** Where the browser ended up, when that is another page of the site. */
  redirectsTo?: string;
  /** Up to 5 pages that link here, with the words of the link. */
  from: { page: string; text: string; behind?: string }[];
  layout?: string;
  /** It asks for a password. */
  signIn?: true;
  /** The language the page declares. */
  lang?: string;
  /** Tabs, menus, dialogs and sections of this page. They have no address and were not opened. */
  states?: PageState[];
  checkedAt?: number;
}

export interface SiteWalk {
  pages: Record<string, SitePage>;
  /** Other sites: how many pages link there. Their addresses are not kept. */
  external: Record<string, number>;
  /** Pages this walk opened. */
  opened: number;
  /** Links past a limit of the map or of one page, and links nobody can see. */
  notKept: number;
  sitemap: string[];
  /** Why it ended before every known page was handled. */
  stopped?: string;
  viewport?: { width: number; height: number };
  done?: true;
}

export type Judgement = { ok: true } | { ok: false; code: string; reason: string };
/** Where an address leads, found without leaving the site. `redirect`: on and on, or to another site. */
export type Probe = { kind: 'arrives'; url: string } | { kind: 'redirect' } | { kind: 'unavailable' };

export interface WalkPorts {
  /** Asks the site from the page that is open now. `unavailable` when that page is on another site. */
  probe(url: string): Promise<Probe>;
  /** Loads the page through the project guard. Rejects like an action does. Without a status, the server's answer is not known. */
  open(url: string): Promise<{ status?: number }>;
  read(): Promise<PageFacts>;
  /** The project's own rules for opening this address, without opening it. Rejects when the run itself is over. */
  judge(url: string): Promise<Judgement>;
  /** Addresses in the site's own sitemap; empty when there is none. */
  sitemap(origin: string): Promise<string[]>;
  save(walk: SiteWalk): Promise<void>;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** Between the starts of two page loads. */
export const PAUSE_MS = 500;
export const MAX_KNOWN = 1_000;
const MAX_FROM = 5;
/** From this many addresses side by side, pages that look the same count as one kind. */
const MANY_SIBLINGS = 8;
const MAX_EXTERNAL = 200;

export const newWalk = (): SiteWalk => ({ pages: {}, external: {}, opened: 0, notKept: 0, sitemap: [] });

/** The earlier map with the changed routes to be opened again. The other pages keep their result and its date. */
export function rerun(before: SiteWalk, changed: readonly string[]): SiteWalk {
  const walk = structuredClone(before);
  for (const k of ['stopped', 'done'] as const) delete walk[k];
  walk.opened = 0;
  for (const p of Object.values(walk.pages)) {
    if (!p.status) Object.assign(p, { status: 'sampled', reason: 'Not opened in the earlier run, and not a changed route.' });
    if (p.status === 'excluded' || !changed.some((c) => matchesRoute(p, c))) continue;
    for (const k of ['status', 'reason', 'failure', 'httpStatus', 'redirectsTo', 'layout', 'signIn', 'states', 'lang', 'tries', 'checkedAt'] as const) delete p[k];
    p.depth = 0;
    p.source = 'start';
  }
  return walk;
}

const parentOf = (p: Address) => new URL(p.url).pathname.replace(/[^/]*\/?$/, '');
const codeOf = (e: unknown): string => (e instanceof AgentError ? String(e.details?.['scopeCode'] ?? e.code) : '');
const OTHER_SITE = new Set(['OUT_OF_SCOPE', 'WRONG_PROJECT', 'AMBIGUOUS_ORIGIN', 'MANUAL_ONLY']);
/** Whether the owner wrote a pattern, not one address. */
const isPattern = (route: string) => /\*|\/:/.test(route.replace(/^https?:\/\//i, ''));
const stopped = () => new AgentError('INVALID_STATE', 'The run was stopped.');

type Referrer = { page: string; text: string; behind?: string; download?: true };

export async function walkSite(walk: SiteWalk, startUrls: readonly string[], s: WalkSettings, d: WalkPorts, signal: AbortSignal): Promise<SiteWalk> {
  const pages = () => Object.values(walk.pages);
  const checkpoint = async () => {
    if (signal.aborted) throw stopped();
    await d.save(walk);
  };
  const verdicts = new Map<string, Promise<Judgement>>();
  const judge = (url: string) => {
    if (!verdicts.has(url)) verdicts.set(url, d.judge(url));
    return verdicts.get(url)!;
  };

  /** Puts an address on the map, with the reason when it will not be opened. */
  const add = async (raw: string, source: SitePage['source'], depth: number, link?: Referrer): Promise<SitePage | 'other-site' | undefined> => {
    const a = readAddress(raw);
    // An address with a secret in it is not kept, not even here.
    if (!a || holdsSecret(a.url)) {
      walk.notKept++;
      return undefined;
    }
    const from = link && { page: link.page, text: redactText(link.text, 80), ...(link.behind !== undefined && { behind: redactText(link.behind, 80) }) };
    const known = walk.pages[a.id];
    if (known) {
      if (from && known.from.length < MAX_FROM && !known.from.some((f) => f.page === from.page)) known.from.push(from);
      if (!known.status) known.depth = Math.min(known.depth, depth);
      return known;
    }
    const verdict = await judge(a.url);
    if (!verdict.ok && OTHER_SITE.has(verdict.code)) return 'other-site';
    if (pages().length >= MAX_KNOWN) {
      walk.notKept++;
      return undefined;
    }
    const page: SitePage = { ...a, source, depth, from: from ? [from] : [] };
    const found = source === 'link' || source === 'sitemap';
    const no = !verdict.ok ? verdict.reason
      : link?.download || isFile(a.url) ? 'A file, not a page.'
      // The owner names start pages and critical routes, so only the project's own rules apply to them.
      : found && mayAct(a.url, link?.text) ? 'Opening it may change something on the site.'
      : found && repeats(a.url) ? 'Its path repeats itself, like a link that never ends.' : undefined;
    if (no) Object.assign(page, { status: 'excluded', reason: no });
    walk.pages[a.id] = page;
    return page;
  };

  // Seeds that are already there change nothing, so this is also right after an interruption.
  const base = startUrls[0]!;
  if (!s.changed.length) for (const url of startUrls) await add(url, 'start', 0);
  for (const c of s.changed) if (!isPattern(c)) await add(new URL(c, base).href, 'start', 0);
  for (const c of s.critical) if (!isPattern(c)) await add(new URL(c, base).href, 'critical', 0);
  if (!s.changed.length) {
    for (const site of new Set(startUrls.map((u) => new URL(u).origin))) {
      if (walk.sitemap.includes(site)) continue;
      for (const url of await d.sitemap(site)) await add(url, 'sitemap', 1);
      walk.sitemap.push(site);
    }
  }
  await checkpoint();

  /** Why another page of this kind adds nothing. */
  const enough = (p: SitePage): string | undefined => {
    if (p.critical || p.source === 'start') return undefined;
    const same = pages().filter((x) => x.locale === p.locale);
    // A redirect that was followed or refused was asked for as well.
    const covered = same.filter((x) => x.status === 'covered' || x.failure === 'redirect');
    if (covered.filter((x) => x.template === p.template).length >= s.perKind) return `Pages of this route opened: ${s.perKind}, the limit.`;
    // Filters multiply: every combination of names would be a kind of its own.
    const path = p.template.replace(/\?.*$/, '');
    if (p.template !== path && covered.filter((x) => x.template.startsWith(`${path}?`)).length >= 3 * s.perKind) return `Filtered or sorted views of this route opened: ${3 * s.perKind}, the limit.`;
    const parent = parentOf(p);
    const siblings = parent === '/' ? [] : same.filter((x) => parentOf(x) === parent && !x.template.includes('?'));
    const layouts = siblings.filter((x) => covered.includes(x)).map((x) => x.layout);
    const alike = Math.max(0, ...layouts.map((l) => layouts.filter((x) => x === l).length));
    return siblings.length >= MANY_SIBLINGS && alike >= Math.max(3, s.perKind) ? `Pages next to it that look the same: ${alike} opened.` : undefined;
  };
  const next = (): SitePage | undefined => {
    const kind = (p: SitePage) => `${p.template} ${p.locale}`;
    const tried = new Set(pages().filter((p) => p.checkedAt !== undefined).map(kind));
    let best: { page: SitePage; rank: number } | undefined;
    for (const p of pages()) {
      if (p.status) continue;
      const why = enough(p);
      if (why) {
        Object.assign(p, { status: 'sampled', reason: why });
        continue;
      }
      if (p.depth > s.maxDepth && !p.critical) continue;
      // Critical first, then what the owner gave, then kinds not seen yet, then the nearest.
      const rank = p.critical ? 0 : p.source === 'start' ? 1 : (tried.has(kind(p)) ? 1_000 : 10) + p.depth;
      if (!best || rank < best.rank) best = { page: p, rank };
    }
    return best?.page;
  };

  let last = -Infinity;
  const pace = async () => {
    await d.sleep(Math.max(0, last + PAUSE_MS - d.now()), signal);
    if (signal.aborted) throw stopped();
    last = d.now();
  };
  /** Undefined when a limit ended the walk. */
  const load = async (url: string): Promise<{ status?: number } | undefined> => {
    if (walk.opened >= s.maxPages) {
      walk.stopped = `The limit of ${s.maxPages} pages was reached.`;
      return undefined;
    }
    walk.opened++;
    return d.open(url);
  };

  const needsSignIn = (p: SitePage) => Object.assign(p, { status: 'inaccessible', failure: 'sign-in' satisfies Failure, reason: 'It asks to sign in first.' });

  /** Opens one page and writes down what became of it. */
  const visit = async (page: SitePage): Promise<void> => {
    const fail = (failure: Failure, reason: string) => Object.assign(page, { status: 'inaccessible', failure, reason, checkedAt: d.now() });
    const arrive = async (url: string): Promise<SitePage | undefined> => {
      const target = await add(url, 'link', page.depth, { page: page.id, text: '' });
      const there = typeof target === 'object' ? target : undefined;
      if (there?.status === 'excluded') Object.assign(page, { status: 'excluded', reason: `It redirects to a page that is left out. ${there.reason}`, redirectsTo: there.id });
      else Object.assign(page, { status: 'covered', reason: 'It redirects to another page.', checkedAt: d.now(), ...(there && { redirectsTo: there.id }) });
      if (there && pages().some((p) => p.signIn && p.template === there.template)) needsSignIn(page);
      return there;
    };

    await pace();
    let probe = await d.probe(page.url);
    if (probe.kind === 'unavailable' && page.source !== 'start') {
      // From a page of the same site it can be asked.
      const home = pages().find((p) => p.status === 'covered' && p.redirectsTo === undefined && new URL(p.url).origin === new URL(page.url).origin);
      if (home) {
        if (!(await load(home.url))) return;
        await pace();
        probe = await d.probe(page.url);
      }
    }
    if (probe.kind === 'redirect') {
      fail('redirect', 'It redirects without end or to another site. It was not opened.');
      return;
    }
    if (probe.kind === 'arrives' && readAddress(probe.url)?.id !== page.id) {
      // The target is opened in its own turn, under its own rules.
      if (await arrive(probe.url)) return;
    }

    const loaded = await load(page.url);
    if (!loaded) return;
    const { status } = loaded;
    if (status !== undefined && status >= 400) {
      page.httpStatus = status;
      const busy = status === 429 || status === 503;
      if (status >= 500 && !page.tries) page.tries = 1;
      else fail('status', `The server answered with status ${status}.`);
      if (busy && (status === 429 || pages().filter((p) => p.httpStatus === 503).length >= 3)) walk.stopped = `The site answered with status ${status}, so no more pages were opened.`;
      return;
    }
    const facts = await d.read();
    walk.viewport = facts.viewport;
    let shown = page;
    if (readAddress(facts.url)?.id !== page.id) {
      const target = await arrive(facts.url);
      if (!target || target.status) return;
      shown = target;
    }
    delete shown.reason;
    Object.assign(shown, {
      status: 'covered', checkedAt: d.now(), layout: facts.layout, ...(facts.signIn && { signIn: true as const }), ...(facts.lang && { lang: redactText(facts.lang, 20) }), ...(status !== undefined && { httpStatus: status }),
      states: facts.states.map((x) => ({ kind: x.kind, name: redactText(x.name, 80) })),
    });
    walk.notKept += facts.hidden;
    if (facts.signIn) for (const p of pages()) if (p.redirectsTo !== undefined && walk.pages[p.redirectsTo]?.template === shown.template) needsSignIn(p);
    const elsewhere = new Set<string>();
    for (const l of facts.links) if ((await add(l.href, 'link', shown.depth + 1, { ...l, page: shown.id })) === 'other-site') elsewhere.add(new URL(l.href).origin);
    for (const o of elsewhere) if (o in walk.external || Object.keys(walk.external).length < MAX_EXTERNAL) walk.external[o] = (walk.external[o] ?? 0) + 1;
  };

  while (!walk.stopped) {
    for (const p of pages()) if (!p.critical && s.critical.some((c) => matchesRoute(p, c))) p.critical = true;
    const page = next();
    if (!page) break;
    try {
      await visit(page);
    } catch (e) {
      if (signal.aborted) throw e;
      const code = codeOf(e);
      const reason = e instanceof Error ? e.message : 'It could not be opened.';
      const fail = (failure: Failure, why: string) => Object.assign(page, { status: 'inaccessible', failure, reason: why, checkedAt: d.now() });
      if (code === 'LIMIT_REACHED') walk.stopped = reason;
      else if (code === 'REDIRECT_OUT_OF_SCOPE') fail('left-scope', 'It leads out of the project. What loaded there was not read.');
      else if (code === 'EXCLUDED_PATH') Object.assign(page, { status: 'excluded', reason: `It redirects to a page that is left out. ${reason}` });
      // On the first page this is about the run: nobody is signed in, or the policy forbids the site.
      else if ((code === 'POLICY_BLOCKED' || code === 'ACCOUNT_NOT_SEEN') && pages().some((p) => p.status === 'covered')) fail('refused', reason);
      else if (code === 'TIMEOUT' || code === 'NAVIGATION_FAILED' || code === 'CONTENT_SCRIPT_UNAVAILABLE') {
        if (page.tries) fail('unreachable', reason);
        else page.tries = 1;
      } else throw e;
    }
    await checkpoint();
  }
  walk.done = true;
  await checkpoint();
  return walk;
}
