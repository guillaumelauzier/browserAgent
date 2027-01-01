import type { InspectPart } from '../../shared/types/actions';
export { DEFAULT_INSPECT_PARTS } from '../../shared/types/actions';
import type { PageInspection } from '../../shared/types/results';
import { collapse } from './accessibility';
import { isVisible } from './DOMInspector';

/**
 * Read-only page inspection (#144): metadata, headings, link labels and
 * destinations, visible text. Reads the DOM only; never changes it.
 *
 * Privacy: only a fixed set of metadata names is read (no arbitrary <meta>,
 * which can carry tokens); links are http(s) only, without credentials,
 * token-like query parameters or fragments that carry values.
 */

export const MAX_INSPECT_LINKS = 200;
export const MAX_INSPECT_HEADINGS = 60;
const TEXT_CAP = 200_000;

/** Parameter-name parts that mark a credential-like value. Whole parts only: "keyword", "author" or "postcode" are kept. */
const SENSITIVE_PARTS = new Set(['token', 'secret', 'key', 'apikey', 'session', 'sessionid', 'sid', 'auth', 'authorization', 'sig', 'signature', 'password', 'passwd', 'pass', 'pwd', 'code', 'ticket', 'jwt', 'otp', 'nonce', 'state', 'credential', 'credentials', 'hash', 'hmac', 'saml', 'samlresponse', 'assertion', 'bearer', 'secure']);
function sensitiveParam(name: string): boolean {
  const parts = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return parts.some((p) => SENSITIVE_PARTS.has(p));
}

/** An http(s) address safe to show: no credentials, no token-like parameters, no value-carrying fragment. */
export function safeLinkHref(raw: string, base: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  u.username = '';
  u.password = '';
  for (const name of [...u.searchParams.keys()]) if (sensitiveParam(name)) u.searchParams.delete(name);
  if (u.hash.includes('=')) u.hash = '';
  return u.toString();
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function metaContent(doc: Document, selector: string): string | undefined {
  const v = doc.querySelector(selector)?.getAttribute('content')?.trim();
  return v ? clip(collapse(v), 500) : undefined;
}

function linkLabel(a: HTMLAnchorElement): string {
  const own = collapse(a.innerText ?? a.textContent ?? '');
  const label = own || a.getAttribute('aria-label') || a.getAttribute('title') || a.querySelector('img[alt]')?.getAttribute('alt') || '';
  return clip(collapse(label), 160);
}

function renderedText(root: HTMLElement): string {
  const view = root.ownerDocument.defaultView;
  // For a display:none root Chromium's innerText falls back to textContent.
  // A hidden read must never expose that unrendered subtree.
  for (let node: HTMLElement | null = root; node; node = node.parentElement) {
    const style = view?.getComputedStyle(node);
    if (style?.display === 'none' || style?.contentVisibility === 'hidden' || style?.opacity === '0') return '';
  }
  return root.innerText ?? root.textContent ?? '';
}

export function inspectDocument(doc: Document, opts: { include: readonly InspectPart[]; maxLinks: number; maxTextLength: number; mainOnly?: boolean }): PageInspection {
  const include = new Set(opts.include);
  // mainOnly (#144): headings, links and text come from the page's main content when it marks one, so navigation
  // sidebars (for example a list of other conversations) are not read as part of "this page".
  const main = opts.mainOnly ? doc.querySelector<HTMLElement>('main, [role="main"]') : null;
  const root: ParentNode = main ?? doc;
  const url = safeLinkHref(doc.location?.href ?? '', 'http://invalid/') ?? doc.location?.href ?? '';
  const out: PageInspection = { url, title: clip(collapse(doc.title ?? ''), 300) };
  const lang = doc.documentElement?.getAttribute('lang')?.trim();
  if (lang) out.lang = clip(lang, 20);

  if (include.has('meta')) {
    const canonicalHref = doc.querySelector('link[rel="canonical"]')?.getAttribute('href');
    const canonical = canonicalHref ? safeLinkHref(canonicalHref, doc.baseURI) : undefined;
    const meta: NonNullable<PageInspection['meta']> = {};
    const set = (k: keyof typeof meta, v: string | undefined) => {
      if (v) meta[k] = v;
    };
    set('description', metaContent(doc, 'meta[name="description" i]'));
    set('canonical', canonical);
    set('ogTitle', metaContent(doc, 'meta[property="og:title" i]'));
    set('ogDescription', metaContent(doc, 'meta[property="og:description" i]'));
    set('ogSiteName', metaContent(doc, 'meta[property="og:site_name" i]'));
    set('ogType', metaContent(doc, 'meta[property="og:type" i]'));
    set('robots', metaContent(doc, 'meta[name="robots" i]'));
    out.meta = meta;
  }

  if (include.has('headings')) {
    const headings: { level: number; text: string }[] = [];
    for (const h of Array.from(root.querySelectorAll('h1, h2, h3, h4, h5, h6'))) {
      if (headings.length >= MAX_INSPECT_HEADINGS) break;
      if (!isVisible(h)) continue;
      const text = clip(collapse((h as HTMLElement).innerText ?? h.textContent ?? ''), 200);
      if (text) headings.push({ level: Number(h.tagName.slice(1)), text });
    }
    out.headings = headings;
  }

  if (include.has('links')) {
    const max = Math.max(0, Math.min(opts.maxLinks, MAX_INSPECT_LINKS));
    const origin = doc.location?.origin;
    const seen = new Set<string>();
    const links: NonNullable<PageInspection['links']> = [];
    let omitted = 0;
    for (const a of Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
      const href = safeLinkHref(a.getAttribute('href') ?? '', doc.baseURI);
      const text = linkLabel(a);
      if (!href || !text || !isVisible(a)) {
        omitted++;
        continue;
      }
      const key = `${text}\u0000${href}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (links.length >= max) {
        omitted++;
        continue;
      }
      let sameOrigin = false;
      try {
        sameOrigin = !!origin && new URL(href).origin === origin;
      } catch {
        /* not reachable: href is a valid URL */
      }
      links.push({ text, href, sameOrigin });
    }
    out.links = links;
    if (omitted) out.linksOmitted = omitted;
  }

  if (include.has('text')) {
    const limit = Math.max(1, Math.min(opts.maxTextLength, TEXT_CAP));
    const textRoot = main ?? doc.body;
    const raw = textRoot ? renderedText(textRoot) : '';
    const text = raw.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    out.text = text.slice(0, limit);
    out.textTruncated = text.length > limit;
  }
  if (main) out.mainOnly = true;
  return out;
}
