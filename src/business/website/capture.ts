/**
 * What a company inspection reads from one rendered page (#367). Read-only:
 * visible text by line, link labels, mail and phone links, and JSON-LD.
 * Hidden content is left out, so a page cannot state a fact its visitors do
 * not see (JSON-LD is kept apart and labelled as such). Page text is data:
 * nothing here interprets instructions in it.
 */
import { safeLinkHref } from '../../browser/dom/pageInspection';

export const CAPTURE_LIMITS = { lines: 2_000, lineChars: 600, links: 300, jsonLdBlocks: 20, jsonLdChars: 200_000 };

export interface CapturedLine {
  text: string;
  /** Heading level 1 to 6; 7 for a term or legend, which labels what follows it. */
  heading?: number;
}

export interface PageCapture {
  url: string;
  title: string;
  lang?: string;
  canonical?: string;
  siteName?: string;
  lines: CapturedLine[];
  links: { text: string; href: string }[];
  /** Raw JSON-LD blocks, unparsed. */
  jsonLd: string[];
  /** Something was left out because of a limit. */
  truncated: boolean;
}

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME', 'OBJECT', 'SELECT', 'TEXTAREA', 'BUTTON']);
const BLOCK = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TR', 'UL']);
const HEADING_RE = /^(?:H[1-6]|DT|LEGEND)$/;

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

export function capturePage(doc: Document): PageCapture {
  const view = doc.defaultView;
  const lines: CapturedLine[] = [];
  let truncated = false;
  let buf = '';
  let heading = 0;
  const flush = () => {
    const text = collapse(buf);
    buf = '';
    if (!text) return;
    if (lines.length >= CAPTURE_LIMITS.lines || text.length > CAPTURE_LIMITS.lineChars) truncated = true;
    if (lines.length < CAPTURE_LIMITS.lines) lines.push({ text: text.slice(0, CAPTURE_LIMITS.lineChars), ...(heading && { heading }) });
  };
  const hidden = (el: Element) => {
    if (el.hasAttribute('hidden')) return true;
    const s = view?.getComputedStyle(el);
    return !!s && (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0');
  };
  const links: PageCapture['links'] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      buf += node.nodeValue ?? '';
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (SKIP.has(tag) || hidden(el)) return;
    if (tag === 'A' && el.hasAttribute('href')) {
      const raw = el.getAttribute('href')!.trim();
      const href = /^(?:mailto|tel):/i.test(raw) ? raw.split('?')[0]! : safeLinkHref(raw, doc.baseURI);
      if (href && links.length < CAPTURE_LIMITS.links) links.push({ text: collapse(el.textContent || el.getAttribute('aria-label') || '').slice(0, 160), href });
      else if (href) truncated = true;
    }
    const block = BLOCK.has(tag);
    const wasHeading = heading;
    if (block) flush();
    if (HEADING_RE.test(tag)) heading = Number(tag[1]) || 7;
    for (const c of Array.from(el.childNodes)) walk(c);
    if (tag === 'TD' || tag === 'TH') buf += ' ';
    if (block) flush();
    heading = wasHeading;
  };
  if (doc.body) walk(doc.body);
  flush();

  const jsonLd: string[] = [];
  for (const s of Array.from(doc.querySelectorAll('script[type="application/ld+json" i]'))) {
    const raw = s.textContent ?? '';
    if (jsonLd.length >= CAPTURE_LIMITS.jsonLdBlocks || raw.length > CAPTURE_LIMITS.jsonLdChars) truncated = true;
    else if (raw.trim()) jsonLd.push(raw);
  }
  const canonicalHref = doc.querySelector('link[rel="canonical" i]')?.getAttribute('href');
  const canonical = canonicalHref ? safeLinkHref(canonicalHref, doc.baseURI) : undefined;
  const lang = doc.documentElement?.getAttribute('lang')?.trim().slice(0, 20);
  const siteName = collapse(doc.querySelector('meta[property="og:site_name" i]')?.getAttribute('content') ?? '').slice(0, 200);
  const url = doc.URL;
  return {
    url: safeLinkHref(url, 'http://invalid/') ?? url,
    title: collapse(doc.title ?? '').slice(0, 300),
    ...(lang && { lang }),
    ...(canonical && { canonical }),
    ...(siteName && { siteName }),
    lines,
    links,
    jsonLd,
    truncated,
  };
}

export type CompanyPageCapture = { status: 'ready'; page: PageCapture } | { status: 'challenge' | 'login' | 'incomplete' };

/** A rendered public page only. Refuse login forms before collecting page text. */
export function captureCompanyPage(doc: Document): CompanyPageCapture {
  if (doc.querySelector('input[type="password"], input[autocomplete="one-time-code"]')) return { status: 'login' };
  if (!doc.body || doc.readyState === 'loading') return { status: 'incomplete' };
  const page = capturePage(doc);
  return page.truncated ? { status: 'incomplete' } : { status: 'ready', page };
}
