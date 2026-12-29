/**
 * What a page shows of the rest of its site (#348). Runs inside the page, in
 * the extension's isolated world. It only reads: no click, no focus, no scroll.
 */
export interface PageLink {
  href: string;
  text: string;
  /** The closed menu, tab or section, or the later step of a form, it is in. */
  behind?: string;
  download?: true;
}
/** Something a visitor can open here that has no address of its own. */
export interface PageState {
  kind: 'tab' | 'menu' | 'dialog' | 'section';
  name: string;
}
export interface PageFacts {
  url: string;
  lang: string;
  viewport: { width: number; height: number };
  links: PageLink[];
  states: PageState[];
  /** Links nobody can see or open, and links past the limit. Only counted. */
  hidden: number;
  /** Coarse structure: two pages of one route with another value use another layout. */
  layout: string;
  /** It asks for a password. */
  signIn: boolean;
}

/** Self-contained: it is copied into the page. Waits until the page is quiet, so that a script has drawn it. */
export async function readPageLinks(limits: { links: number; states: number; quietMs: number; maxWaitMs: number }): Promise<PageFacts> {
  await new Promise<void>((done) => {
    let quiet = setTimeout(end, limits.quietMs);
    const last = setTimeout(end, limits.maxWaitMs);
    const seen = new MutationObserver(() => {
      clearTimeout(quiet);
      quiet = setTimeout(end, limits.quietMs);
    });
    seen.observe(document, { childList: true, subtree: true });
    function end() {
      clearTimeout(quiet);
      clearTimeout(last);
      seen.disconnect();
      done();
    }
  });
  const words = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const nameOf = (e: Element | null | undefined): string => (e ? words(e.getAttribute('aria-label')) || words((e as HTMLElement).innerText || e.textContent) || words(e.querySelector('img[alt]')?.getAttribute('alt')) || words(e.getAttribute('title')) : '');
  const shown = (e: Element) => e.checkVisibility({ visibilityProperty: true }) && [...e.getClientRects()].some((r) => r.width > 0 && r.height > 0);
  const all = (root: Document | ShadowRoot): Element[] => [...root.querySelectorAll('*')].flatMap((e) => (e.shadowRoot ? [e, ...all(e.shadowRoot)] : [e]));
  const elements = all(document);
  const controls = elements.filter((e) => e.matches('button, summary, [role="tab"], [role="button"], a[aria-controls], [aria-expanded], [aria-haspopup]') && shown(e));
  const controlOf = (id: string) => (id ? controls.find((c) => c.getAttribute('aria-controls')?.split(/\s+/).includes(id) || c.getAttribute('popovertarget') === id) : undefined);

  /** A hidden step of a form that is filled in one part at a time: a part of the same kind next to it shows its fields. */
  const beside = (e: Element): Element[] => {
    // Not `parent.children`: a form gives its field named "children" there.
    const out: Element[] = [];
    for (let s = e.previousElementSibling; s; s = s.previousElementSibling) out.push(s);
    for (let s = e.nextElementSibling; s; s = s.nextElementSibling) out.push(s);
    return out;
  };
  const laterStep = (e: Element): boolean =>
    !shown(e) && /^(section|fieldset|div)$/.test(e.localName) && e.closest('form') !== null && e.querySelector('h1, h2, h3, h4, legend') !== null &&
    beside(e).some((s) => s.localName === e.localName && shown(s) && [...s.querySelectorAll('input, select, textarea')].some(shown));

  /** The closed part an unseen link is in, if a visitor can open it. */
  const behind = (link: Element): string | undefined => {
    for (let e: Element | null = link.parentElement; e; e = e.parentElement) {
      if (e instanceof HTMLDetailsElement && !e.open) return nameOf(e.querySelector('summary')) || 'section';
      const control = controlOf(e.id);
      if (control && !shown(e)) return nameOf(control) || 'menu';
      if (e.matches('[role="tabpanel"], [role="menu"], dialog, [popover]') && !shown(e)) return nameOf(document.getElementById(e.getAttribute('aria-labelledby') ?? '')) || (e.matches('dialog') ? 'dialog' : 'menu');
      if (laterStep(e)) return words(e.querySelector('h1, h2, h3, h4, legend')?.textContent) || 'a later step of the form';
      if (e.matches('nav, [role="navigation"]')) return nameOf(document.getElementById(e.getAttribute('aria-labelledby') ?? '')) || words(e.getAttribute('aria-label')) || 'navigation';
    }
    return undefined;
  };

  const links: PageLink[] = [];
  let hidden = 0;
  for (const e of elements) {
    if (!(e instanceof HTMLAnchorElement || e instanceof HTMLAreaElement) || !e.hasAttribute('href')) continue;
    // Not `e.href`: an image map or an SVG link may give something else.
    let href: string;
    try {
      href = new URL(e.getAttribute('href')!, document.baseURI).href;
    } catch {
      continue;
    }
    if (!/^https?:/.test(href)) continue;
    const where = shown(e) || e instanceof HTMLAreaElement ? undefined : behind(e);
    if (links.length >= limits.links || (where === undefined && !shown(e) && !(e instanceof HTMLAreaElement))) {
      hidden++;
      continue;
    }
    links.push({ href, text: nameOf(e), ...(where !== undefined && { behind: where }), ...(e.hasAttribute('download') && { download: true as const }) });
  }

  const states: PageState[] = [];
  for (const c of controls) {
    if (states.length >= limits.states) break;
    const target = document.getElementById(c.getAttribute('aria-controls')?.split(/\s+/)[0] ?? c.getAttribute('popovertarget') ?? '');
    const popup = c.getAttribute('aria-haspopup');
    const kind: PageState['kind'] | undefined =
      c.getAttribute('role') === 'tab' ? (c.getAttribute('aria-selected') === 'true' ? undefined : 'tab')
      : popup === 'dialog' || target?.matches('dialog, [role="dialog"]') ? 'dialog'
      : (popup && popup !== 'false') || target?.matches('[role="menu"], [popover]') ? 'menu'
      : c.matches('summary') ? ((c.parentElement as HTMLDetailsElement | null)?.open ? undefined : 'section')
      : c.getAttribute('aria-expanded') === 'false' ? 'section' : undefined;
    const name = nameOf(c);
    if (kind && name && !states.some((s) => s.kind === kind && s.name === name)) states.push({ kind, name });
  }

  const count = (selector: string) => elements.filter((e) => e.matches(selector) && shown(e)).length;
  const some = ['nav', 'aside', 'form', 'table', 'video', 'canvas', 'article', 'dialog[open]', '[role="tablist"]'].filter((s) => count(s) > 0);
  return {
    url: location.href, lang: document.documentElement.lang, viewport: { width: innerWidth, height: innerHeight },
    links, states, hidden,
    layout: [...some, ...(count('article, main li, main section') > 5 ? ['list'] : [])].join('+') || 'plain',
    signIn: count('input[type="password"]') > 0,
  };
}
