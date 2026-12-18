/**
 * Icon hints for controls (#25): what an icon-only button shows, taken from
 * class names, data attributes, SVG titles and sprite references, image
 * names and icon-font ligatures of the element and a few of its descendants.
 * Only used for risk classification; never page text the model acts on.
 */

const MAX_ELEMENTS = 8;
const MAX_LENGTH = 200;
const ICON_CONTAINERS = 'svg, i, img, use, span, [data-icon], [class*="icon" i], [class*="fa-"], [class*="bi-"], [class*="material"]';

function hintsOf(el: Element): string[] {
  const out: string[] = [];
  const cls = el.getAttribute('class');
  if (cls) out.push(cls);
  for (const a of ['data-icon', 'data-testid', 'data-action', 'icon', 'name']) {
    const v = el.getAttribute(a);
    if (v) out.push(v);
  }
  const tag = el.tagName.toLowerCase();
  if (tag === 'use') {
    const href = el.getAttribute('href') ?? el.getAttribute('xlink:href');
    if (href) out.push(href.split('#').pop() ?? '');
  }
  if (tag === 'svg') {
    const title = el.querySelector(':scope > title')?.textContent;
    if (title) out.push(title);
    const label = el.getAttribute('aria-label');
    if (label) out.push(label);
  }
  if (tag === 'img') {
    const src = el.getAttribute('src') ?? '';
    if (src && !src.startsWith('data:')) out.push(src.split(/[?#]/)[0]!.split('/').pop() ?? '');
    const alt = el.getAttribute('alt');
    if (alt) out.push(alt);
  }
  // Icon fonts render a ligature: <span class="material-icons">delete</span>.
  if ((tag === 'span' || tag === 'i') && /material|icon/i.test(cls ?? '') && el.childElementCount === 0) {
    const t = el.textContent?.trim();
    if (t && t.length <= 40) out.push(t);
  }
  return out;
}

export function iconHint(el: Element): string | undefined {
  const parts = hintsOf(el);
  let n = 0;
  for (const d of Array.from(el.querySelectorAll(ICON_CONTAINERS))) {
    if (++n > MAX_ELEMENTS) break;
    parts.push(...hintsOf(d));
  }
  const hint = parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LENGTH);
  return hint || undefined;
}
