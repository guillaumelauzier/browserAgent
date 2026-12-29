/**
 * Reads the page as it would look in another state (#351, #371): in the other colour scheme, or with the focus on a
 * control. The page's own CSS rules are switched, computed styles are read, and the rules are put back, all without a
 * pause: the browser draws nothing in between, no script of the page runs and no element is touched. What a script of
 * the page would change in that state is not seen.
 */
import { parseColor } from './contrast';
import { checkContrast } from './contrastRule';
import { flatParent, isField, PageDom, PIERCE } from './dom';
import { Sink } from './sink';
import type { A11yResult, ScanOptions } from './types';

const SCHEME = /\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/gi;
/** Not inside a class name such as Tailwind's `.focus\:ring`. */
const FOCUS = /(?<!\\):focus(?:-visible|-within)?(?![\w-])/g;
/** Focus shown through a class or attribute that a script sets, as several component libraries do. */
const SCRIPTED = /\[data-[\w-]*focus|\.(?:[\w-]*-)?focus(?:ed|-?visible)?(?![\w-]|\\)|\.[\w-]*focus-?visible(?![\w-]|\\)/i;
/** Matches everything and weighs as much as the pseudo-class it stands for. */
const ALWAYS = ':not(.\\__bia-never)';
const MAX_RULES = 20_000;

type Root = Document | ShadowRoot;

interface Sheets { rules: CSSRule[]; lists: MediaList[]; /** Some rules belong to another site or were too many. */ partial: boolean }

function sheetsOf(roots: readonly Root[]): Sheets {
  const out: Sheets = { rules: [], lists: [], partial: false };
  const seen = new Set<CSSStyleSheet>();
  const sheet = (s: CSSStyleSheet): void => {
    if (seen.has(s) || s.disabled) return;
    seen.add(s);
    if (s.media) out.lists.push(s.media);
    try {
      walk(s.cssRules);
    } catch {
      out.partial = true;
    }
  };
  const walk = (rules: CSSRuleList): void => {
    for (const r of Array.from(rules)) {
      if (out.rules.length >= MAX_RULES) return void (out.partial = true);
      out.rules.push(r);
      const { media, styleSheet, cssRules } = r as Partial<CSSMediaRule & CSSImportRule>;
      if (media) out.lists.push(media);
      if (styleSheet) sheet(styleSheet);
      if (cssRules) walk(cssRules);
    }
  };
  for (const root of roots) for (const s of [...Array.from(root.styleSheets ?? []), ...(root.adoptedStyleSheets ?? [])]) sheet(s);
  return out;
}

const rootsOf = (dom: PageDom): Root[] => [dom.doc, ...dom.all.flatMap((e) => (e.shadowRoot ? [e.shadowRoot] : []))];

/** Applies `change`, adds `css` last, reads, and puts everything back. Undefined when the browser cannot do it. */
function during<T>(dom: PageDom, roots: readonly Root[], css: string, change: (undo: (() => void)[]) => void, read: () => T): T | undefined {
  const { CSSStyleSheet: Sheet } = dom.win;
  if (typeof Sheet !== 'function' || !('replaceSync' in Sheet.prototype) || !('adoptedStyleSheets' in dom.doc)) return undefined;
  const make = (text: string) => {
    const s = new Sheet();
    s.replaceSync(text);
    return s;
  };
  // Otherwise a colour with a transition would still have its old value.
  const still = make('*,*::before,*::after{transition:none!important}');
  const extra = make(css);
  const before = roots.map((r) => [...r.adoptedStyleSheets]);
  const settle = () => void dom.win.getComputedStyle(dom.doc.documentElement).color;
  const undo: (() => void)[] = [];
  try {
    roots.forEach((r, i) => (r.adoptedStyleSheets = [...before[i]!, still]));
    settle();
    roots.forEach((r, i) => (r.adoptedStyleSheets = [...before[i]!, extra, still]));
    change(undo);
    return read();
  } finally {
    for (const u of undo.reverse()) u();
    roots.forEach((r, i) => (r.adoptedStyleSheets = [...before[i]!, still]));
    // The old styles have to be in force before transitions may start again.
    for (const el of dom.all) void dom.win.getComputedStyle(el).color;
    roots.forEach((r, i) => (r.adoptedStyleSheets = before[i]!));
  }
}

const keyOf = (r: A11yResult) => `${r.checkId}\n${r.elements?.[0]?.selector ?? ''}`;

/** Contrast in the colour scheme the browser does not show now, if the page has a look of its own for it. */
export function checkOtherScheme(dom: PageDom, sink: Sink, results: readonly A11yResult[], exceptions?: ScanOptions['exceptions']): void {
  const rule = 'a11y.contrast.other-scheme' as const;
  const roots = rootsOf(dom);
  const sheets = sheetsOf(roots);
  const lists = sheets.lists.filter((m) => m.mediaText.match(SCHEME));
  const both = /light/.test(dom.style(dom.doc.documentElement).colorScheme ?? '') && /dark/.test(dom.style(dom.doc.documentElement).colorScheme ?? '');
  if (!lists.length && !both) return;
  const now = dom.win.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const other = now === 'dark' ? 'light' : 'dark';
  const known = new Set(results.filter((r) => r.outcome === 'fail').map(keyOf));
  const seen = during(dom, roots, both ? `:root{color-scheme:${other}!important}` : '', (undo) => {
    for (const m of lists) {
      const old = m.mediaText;
      undo.push(() => (m.mediaText = old));
      m.mediaText = old.replace(SCHEME, (_x, which: string) => (which.toLowerCase() === other ? '(min-width: 0px)' : '(max-width: 0px)'));
    }
  }, () => {
    const there = new PageDom(dom.doc, dom.prefix);
    const own = new Sink();
    checkContrast(there, own, exceptions);
    return own.finish([]).results.flatMap((r) => (r.outcome !== 'fail' || known.has(keyOf(r)) ? [] : [r]));
  });
  if (!seen) return sink.untested('a11y.coverage.scheme', `This page has a look of its own for ${other} display. Only ${now} display was read.`);
  sink.seen(rule);
  for (const r of seen) sink.add({ ...r, checkId: rule, message: `In ${other} display: ${r.message}` }, rule);
  if (sheets.partial) sink.untested('a11y.coverage.scheme', `Not every style of this page could be read, so problems in ${other} display may be missed.`);
}

const LOOK = ['outlineStyle', 'outlineWidth', 'outlineColor', 'boxShadow', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor', 'borderTopWidth', 'borderBottomWidth', 'borderBottomStyle', 'backgroundColor', 'backgroundImage', 'color', 'textDecorationLine', 'textDecorationColor', 'textDecorationStyle', 'textDecorationThickness', 'transform', 'filter', 'opacity', 'fontWeight', 'visibility', 'clipPath', 'width', 'height', 'top', 'left'] as const;
/** Controls without a ring that are looked at one by one. */
const MAX_SINGLE = 40;
/** The control and what may show its focus: beside it, inside it, or around it. */
const around = (el: Element): Element[] => {
  const parent = flatParent(el);
  return [el, el.nextElementSibling, el.previousElementSibling, parent, parent && flatParent(parent), ...Array.from(el.querySelectorAll('*')).slice(0, 10)].filter((e): e is Element => !!e);
};

/** Whether anything would mark the focus: the browser's own ring, or any style the page gives a focused control. */
export function checkFocusStyle(dom: PageDom, sink: Sink, stops: readonly Element[]): void {
  const rule = 'a11y.focus.style' as const;
  const { win } = dom;
  // In a text field the blinking cursor shows the focus.
  const typing = (el: Element) => isField(el) && !/^(checkbox|radio|range|color|file)$/.test((el as HTMLInputElement).type) && el.localName !== 'select';
  const list = stops.filter((el) => !dom.visuallyHidden(el) && !typing(el) && !/^(iframe|video|audio|embed|object)$/.test(el.localName) && !(el as HTMLElement).isContentEditable);
  if (!list.length) return;
  const roots = rootsOf(dom);
  const sheets = sheetsOf(roots);
  const focusRules = sheets.rules.filter((r): r is CSSStyleRule => ((r as CSSStyleRule).selectorText ?? '').search(FOCUS) >= 0);
  /** Lets every focus rule apply to what `as` gives for its pseudo-class. */
  const rewrite = (undo: (() => void)[], as: (pseudo: string) => string) => {
    for (const r of focusRules) {
      const old = r.selectorText;
      undo.push(() => (r.selectorText = old));
      r.selectorText = old.replace(FOCUS, as);
    }
  };
  const ringless = (el: Element) => {
    const s = win.getComputedStyle(el);
    return s.outlineStyle === 'none' || !(parseFloat(s.outlineWidth) > 0) || parseColor(s.outlineColor)?.a === 0;
  };
  // The stand-in for the ring of the browser is in a layer: like that ring, it is weaker than the page's own rules.
  const without = during(dom, roots, '@layer __bia{*{outline:2px solid black}}', (undo) => rewrite(undo, () => ALWAYS), () => list.filter(ringless));
  if (!without) return;
  const look = (el: Element) => around(el).map((e) => ['', '::before', '::after'].map((p) => {
    const s = win.getComputedStyle(e, p || null);
    return p && s.content === 'none' ? '' : LOOK.map((k) => s[k]).join(';') + (p ? s.content : '');
  }).join('|')).join('\n');
  const marked = (el: Element): boolean => {
    const usual = look(el);
    const it = dom.selector(el).split(PIERCE).at(-1)!;
    return during(dom, roots, '', (undo) => rewrite(undo, (p) => `:where(${it}${p === ':focus-within' ? `,:has(${it})` : ''})${ALWAYS}`), () => look(el) !== usual) === true;
  };
  const scripted = sheets.rules.some((r) => SCRIPTED.test((r as CSSStyleRule).selectorText ?? ''));
  list.forEach(() => sink.seen(rule));
  for (const el of without.slice(0, MAX_SINGLE)) {
    if (marked(el)) continue;
    if (scripted || sheets.partial) sink.uncertain(dom, rule, el, `No style of the page seems to mark the focus here, and the ring of the browser is turned off. ${scripted ? 'A script may mark it' : 'Not every style could be read'}: move to it with Tab and look.`);
    else sink.fail(dom, rule, el, 'The ring of the browser is turned off, and no other style marks the focus. Keyboard users cannot see where they are.');
  }
}
