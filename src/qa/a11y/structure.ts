/** Names, roles, labels, errors, landmarks, headings and text alternatives. */
import { collapse } from '../../browser/dom/accessibility';
import { closest, flatChildren, frameDocument, isField, isFrame, nativelyDisabled, type PageDom } from './dom';
import { tabbable } from './focusOrder';
import type { Sink } from './sink';

const CONTROL_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'treeitem']);
/** Roles whose own keys move between items: an item need not be a Tab stop. */
const COMPOSITE_ITEMS = new Set(['menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'treeitem', 'radio']);
/** States a custom control of this role must report; without them its value is unknown to assistive technology. */
const REQUIRED_STATE: Record<string, string> = { checkbox: 'aria-checked', switch: 'aria-checked', radio: 'aria-checked', menuitemcheckbox: 'aria-checked', menuitemradio: 'aria-checked', slider: 'aria-valuenow', combobox: 'aria-expanded' };

export const NATIVE_CONTROL = 'a[href],area[href],button,input:not([type="hidden"]),select,textarea,summary';

export function isControl(dom: PageDom, el: Element): boolean {
  return el.matches(NATIVE_CONTROL) || CONTROL_ROLES.has(dom.role(el));
}

/** Lower case, letters and digits only: "E-mail *" and "email" stay different words from "phone". */
const words = (s: string): string[] => s.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);

export function checkControls(dom: PageDom, sink: Sink): void {
  for (const el of dom.all) {
    if (isFrame(el)) {
      if (!dom.exposed(el) || el.getAttribute('tabindex') === '-1' || dom.visuallyHidden(el)) continue;
      sink.seen('a11y.name.frame');
      if (!dom.attributeName(el) && !collapse(el.getAttribute('title'))) sink.fail(dom, 'a11y.name.frame', el, 'This frame has no title, so a screen reader cannot say what it holds.', { expected: 'a title attribute' });
      continue;
    }
    if (!dom.rendered(el) || dom.inert(el)) continue;
    if (dom.ariaHidden(el)) {
      if (el.matches(NATIVE_CONTROL) || el.hasAttribute('tabindex')) {
        if (!tabbable(dom, el)) continue;
        sink.seen('a11y.role.hidden-focus');
        sink.fail(dom, 'a11y.role.hidden-focus', el, 'Tab reaches this element, but aria-hidden hides it from screen readers.');
      }
      continue;
    }
    const role = dom.role(el);
    const control = isControl(dom, el);
    const bad = dom.invalidRole(el);
    if (bad) sink.uncertain(dom, 'a11y.role.control', el, 'The role attribute has no valid role, so the browser ignores it.', { actual: bad.slice(0, 40) });
    if (!control) {
      const handler = el.hasAttribute('onclick');
      const acts = handler || (el.getAttribute('tabindex') === '0' && !scrolls(dom, el));
      if (acts && role === 'generic' && !el.matches('label,video,audio,[contenteditable]') && !flatDescendant(el, (e) => isControl(dom, e))) {
        sink.uncertain(dom, 'a11y.role.control', el, 'This element takes clicks or focus but has no role. If it is a control, screen readers do not announce it as one.');
      }
      continue;
    }
    if (el.localName === 'option') continue;

    sink.seen('a11y.name.control');
    if (isField(el)) checkField(dom, sink, el);
    else if (!dom.name(el)) sink.fail(dom, 'a11y.name.control', el, `This ${role} has no accessible name: a screen reader only says "${role}".`, { expected: 'text, a label or a text alternative' });
    else checkVisibleLabel(dom, sink, el);

    const native = el.matches(NATIVE_CONTROL);
    const needed = REQUIRED_STATE[role];
    if (el.hasAttribute('role')) {
      sink.seen('a11y.role.control');
      const nativeState = el.matches('input[type="checkbox"],input[type="radio"],input[type="range"],select,input[list]');
      if (needed && !nativeState && !el.hasAttribute(needed)) sink.fail(dom, 'a11y.role.control', el, `A ${role} must report its state with ${needed}.`, { expected: needed });
    }
    sink.seen('a11y.keyboard.reachable');
    const off = nativelyDisabled(el) || el.getAttribute('aria-disabled') === 'true';
    if (off || COMPOSITE_ITEMS.has(role) || (role === 'listbox' && focusElsewhere(dom, el))) continue;
    if (!tabbable(dom, el)) {
      if (!native && !el.hasAttribute('tabindex')) {
        // A parent may keep the focus and point here.
        if (closest(el, (e) => e !== el && e.hasAttribute('aria-activedescendant'))) continue;
        sink.fail(dom, 'a11y.keyboard.reachable', el, `This ${role} cannot receive keyboard focus.`, { expected: 'a native control or tabindex="0"' });
      } else if (!dom.visuallyHidden(el)) {
        sink.uncertain(dom, 'a11y.keyboard.reachable', el, 'Tab skips this control (tabindex="-1"). Check that the keyboard reaches it another way.');
      }
    }
  }
}

/** A list whose combobox or options take the focus instead of the list. */
function focusElsewhere(dom: PageDom, list: Element): boolean {
  const owned = (e: Element) => dom.role(e) === 'combobox' && `${e.getAttribute('aria-controls') ?? ''} ${e.getAttribute('aria-owns') ?? ''}`.split(/\s+/).includes(list.id);
  return flatDescendant(list, (e) => e.hasAttribute('tabindex')) || closest(list, (e) => e !== list && dom.role(e) === 'combobox') !== null || (!!list.id && dom.all.some(owned));
}

function scrolls(dom: PageDom, el: Element): boolean {
  const s = dom.style(el);
  return /auto|scroll/.test(`${s.overflowX} ${s.overflowY}`);
}

function flatDescendant(el: Element, test: (e: Element) => boolean): boolean {
  return flatChildren(el).some((c) => test(c) || flatDescendant(c, test));
}

/** Controls whose content is their label. The content of a custom combobox or slider is its value. */
const LABELLED_BY_CONTENT = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'treeitem']);

export function checkPageIdentity(dom: PageDom, sink: Sink, top: boolean): void {
  if (top) {
    sink.seen('a11y.title.page');
    if (!collapse(dom.doc.title)) sink.fail(dom, 'a11y.title.page', dom.doc.documentElement, 'The browser tab has no page title.', {
      expected: 'A nonempty title that describes the page topic or purpose',
      actual: 'Empty page title',
    });
  }
  for (const el of dom.all) {
    if (!['dialog', 'alertdialog'].includes(dom.role(el)) || !dom.exposed(el) || dom.visuallyHidden(el)) continue;
    sink.seen('a11y.name.dialog');
    if (!dom.attributeName(el) && !collapse(el.getAttribute('title'))) sink.fail(dom, 'a11y.name.dialog', el, 'The open dialog has no accessible name.', {
      expected: 'A dialog name linked to its visible title or supplied with aria-label',
      actual: 'Empty accessible name',
    });
  }
}

function checkVisibleLabel(dom: PageDom, sink: Sink, el: Element, label?: string): void {
  if (label === undefined && !LABELLED_BY_CONTENT.has(dom.role(el))) return;
  const shown = label ?? dom.contentName(el, false, true);
  const visible = words(shown);
  if (!dom.attributeName(el) || visible.join('').length < 2) return;
  sink.seen('a11y.label.in-name');
  const name = words(dom.name(el));
  if (name.join(' ').includes(visible.join(' ')) || name.join('').includes(visible.join(''))) return;
  const more = { expected: `a name that contains "${shown.slice(0, 60)}"`, actual: dom.name(el).slice(0, 60) };
  if (visible.some((w) => name.includes(w))) sink.uncertain(dom, 'a11y.label.in-name', el, 'The accessible name shares only some words with the visible label. Someone using speech control may not reach it.', more);
  else sink.fail(dom, 'a11y.label.in-name', el, 'The accessible name is different from the visible label, so speech control and screen readers use another name than the screen.', more);
}

function checkField(dom: PageDom, sink: Sink, el: Element): void {
  const source = dom.fieldNameSource(el);
  sink.seen('a11y.label.field');
  if (source === 'none') {
    sink.fail(dom, 'a11y.name.control', el, 'This field has no accessible name.', { expected: 'a label linked to the field' });
    sink.fail(dom, 'a11y.label.field', el, 'No label is linked to this field. Text next to it is not enough.', { expected: 'label for, a wrapping label or aria-labelledby' });
  } else if (source === 'placeholder' || source === 'title') {
    sink.uncertain(dom, 'a11y.label.field', el, `Only a ${source} names this field. ${source === 'placeholder' ? 'It disappears while typing.' : 'It is not shown to touch and keyboard users.'} Check that the page shows a lasting label.`);
  } else if (source === 'aria') {
    // The visible <label> is what a sighted person reads: an aria-label that says something else misnames the field.
    const label = Array.from((el as HTMLInputElement).labels ?? []).find((l) => dom.rendered(l) && !dom.visuallyHidden(l));
    if (label) checkVisibleLabel(dom, sink, el, dom.contentName(label, false, true));
  }

  const explicit = ['true', 'grammar', 'spelling'].includes(el.getAttribute('aria-invalid') ?? '');
  let native = false;
  try { native = el.matches(':user-invalid'); } catch { /* Older browsers do not expose this state. */ }
  if (!explicit && !native) return;
  if (nativelyDisabled(el)) return;
  sink.seen('a11y.error.text');
  const linked = [...dom.refs(el, 'aria-errormessage').found, ...dom.refs(el, 'aria-describedby').found];
  if (linked.some((t) => dom.rendered(t) && dom.contentName(t))) return;
  if (!explicit) {
    sink.uncertain(dom, 'a11y.error.text', el, 'The browser marks the field invalid after interaction. Check what its validation message says and whether a keyboard or screen reader user can reach it.');
    return;
  }
  const near = dom.all.some((e) => (/^(alert|status)$/.test(dom.role(e)) || e.hasAttribute('aria-live')) && dom.exposed(e) && dom.contentName(e));
  // Text in the same small group as the field, beyond its own label.
  const group = el.parentElement;
  const own = new Set(words(dom.name(el)));
  const beside = !!group && group.localName !== 'form' && group.localName !== 'body' && words(dom.contentName(group, false, true)).some((w) => !own.has(w));
  if (near || beside) sink.uncertain(dom, 'a11y.error.text', el, 'The field is marked invalid and there is text nearby, but none is linked to the field. Check that the error is described in text.');
  else sink.fail(dom, 'a11y.error.text', el, 'The field is marked invalid, but no text says what is wrong.', { expected: 'visible text linked with aria-describedby or aria-errormessage' });
}

export function checkStatusExposure(dom: PageDom, sink: Sink): void {
  const statuses = dom.all.filter((el) => {
    if (!el.matches('[role],[aria-live],output') || !dom.rendered(el) || dom.inert(el)) return false;
    const live = el.getAttribute('aria-live');
    return live !== 'off' && (live === 'polite' || live === 'assertive' || /^(status|alert|log)$/.test(dom.role(el)));
  });
  const announced = new Set(statuses.filter((el) => dom.exposed(el)).map((el) => dom.contentName(el)));
  for (const el of statuses) {
    if (dom.visuallyHidden(el)) continue;
    const visible = dom.contentName(el, false, true);
    if (!visible) continue;
    sink.seen('a11y.status.exposure');
    if (dom.ariaHidden(el) && !announced.has(visible)) {
      sink.fail(dom, 'a11y.status.exposure', el, 'This visible status message is hidden from assistive technology by aria-hidden.', {
        expected: 'an exposed status or equivalent live region', actual: 'aria-hidden="true" on the status or an ancestor',
      });
    }
  }
}

export function checkLabels(dom: PageDom, sink: Sink): void {
  for (const el of dom.all) {
    if (el.localName !== 'label' || !el.hasAttribute('for') || !dom.exposed(el)) continue;
    sink.seen('a11y.label.association');
    if ((el as HTMLLabelElement).control) continue;
    const id = el.getAttribute('for')!;
    const target = (el.getRootNode() as Document).getElementById?.(id);
    if (target) sink.uncertain(dom, 'a11y.label.association', el, 'This label points to an element that is not a field, so it does not name anything by itself.');
    else sink.fail(dom, 'a11y.label.association', el, 'This label points to an id that does not exist, so it names no field.', { actual: `for="${id.slice(0, 40)}"` });
  }
}

const LANDMARKS = new Set(['main', 'navigation', 'banner', 'contentinfo', 'complementary', 'search', 'region', 'form']);

/** The skip link: a same-page link among the first Tab stops whose target is not the top of the page. */
export function skipLink(dom: PageDom, stops: Element[]): { link: Element; target: Element | null } | undefined {
  for (const el of stops.slice(0, 3)) {
    const href = el.localName === 'a' ? el.getAttribute('href') : null;
    if (!href?.startsWith('#') || href.length < 2) continue;
    if (!/skip|jump|main|content|aller|passer|saltar|zum/i.test(`${dom.name(el)} ${href}`)) continue;
    let id = href.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      /* the raw id */
    }
    return { link: el, target: dom.doc.getElementById(id) ?? dom.doc.getElementsByName(id)[0] ?? null };
  }
  return undefined;
}

/** `bypass`: only the top document needs a way past repeated blocks. */
export function checkLandmarks(dom: PageDom, sink: Sink, stops: Element[], bypass: boolean): void {
  const marks = dom.all.filter((el) => dom.exposed(el) && LANDMARKS.has(dom.role(el)));
  if (bypass) {
    sink.seen('a11y.landmark.bypass');
    const skip = skipLink(dom, stops);
    if (skip && !skip.target) sink.fail(dom, 'a11y.landmark.bypass', skip.link, 'The skip link points to an id that does not exist, so it does nothing.');
    else if (!skip && !marks.some((m) => dom.role(m) === 'main') && !dom.all.some((e) => dom.role(e) === 'heading' && dom.exposed(e))) {
      sink.uncertain(dom, 'a11y.landmark.bypass', undefined, 'No skip link, main landmark or heading was found. If this page repeats blocks of other pages, keyboard users cannot skip them.');
    }
  }
  const byRole = new Map<string, Element[]>();
  for (const m of marks) byRole.set(dom.role(m), [...(byRole.get(dom.role(m)) ?? []), m]);
  for (const [role, els] of byRole) {
    sink.seen('a11y.landmark.unique');
    if (role === 'form' || els.length < 2) continue;
    const names = els.map((e) => dom.attributeName(e));
    const same = role === 'main' || role === 'banner' || role === 'contentinfo' ? els : els.filter((_, i) => names.indexOf(names[i]!) !== names.lastIndexOf(names[i]!));
    for (const e of same) sink.uncertain(dom, 'a11y.landmark.unique', e, `Several ${role} landmarks cannot be told apart by name.`, { advice: true });
  }
}

export function checkHeadings(dom: PageDom, sink: Sink): void {
  let previous = 0;
  for (const el of dom.all) {
    if (dom.role(el) !== 'heading' || !dom.exposed(el)) continue;
    const aria = Number(el.getAttribute('aria-level'));
    const level = aria > 0 ? aria : /^h[1-6]$/.test(el.localName) ? Number(el.localName[1]) : 2;
    sink.seen('a11y.heading.text');
    if (!dom.name(el)) sink.uncertain(dom, 'a11y.heading.text', el, 'This heading is empty. Screen-reader users find it in the list of headings and learn nothing.');
    sink.seen('a11y.heading.order');
    if (previous && level > previous + 1) sink.uncertain(dom, 'a11y.heading.order', el, `The heading level goes from ${previous} to ${level}.`, { advice: true, expected: `level ${previous + 1} or lower` });
    previous = level;
  }
}

export function checkImages(dom: PageDom, sink: Sink): void {
  const rule = 'a11y.image.alternative' as const;
  for (const el of dom.all) {
    if (!dom.exposed(el)) continue;
    const tag = el.localName;
    if (tag === 'canvas') {
      sink.untested('a11y.coverage.canvas', 'What is drawn on this canvas cannot be read: neither its text, its contrast nor its controls were checked.', dom, el);
      continue;
    }
    if (/^(video|audio|object|embed)$/.test(tag)) {
      sink.untested('a11y.coverage.media', 'Captions, transcripts, descriptions and the content of this element were not checked.', dom, el);
      continue;
    }
    const role = dom.role(el);
    const image = tag === 'img' || tag === 'svg' || role === 'img' || role === 'image' || (tag === 'input' && el.getAttribute('type')?.toLowerCase() === 'image');
    if (!image || (tag !== 'svg' && closest(el, (e) => e.localName === 'svg'))) continue;
    if (tag === 'input') {
      sink.seen(rule);
      if (!dom.name(el)) sink.fail(dom, rule, el, 'This image button has no text alternative.');
      continue;
    }
    if (role === 'none' || role === 'presentation') {
      sink.seen(rule);
      if (tag === 'img' && el.getAttribute('alt') === '' && dom.attributeName(el)) sink.uncertain(dom, rule, el, 'This image has an empty alt and an ARIA name. Check whether it is decorative.');
      continue;
    }
    sink.seen(rule);
    const name = dom.name(el);
    if (name) {
      if (/\.(png|jpe?g|gif|svg|webp|avif)$/i.test(name) || /^(image|img|picture|photo|graphic|icon|untitled)\s*\d*$/i.test(name)) sink.uncertain(dom, rule, el, 'The text alternative looks like a file name or a placeholder.', { actual: name.slice(0, 60) });
      continue;
    }
    // The control around it is checked by name; a bare inline svg may be decoration.
    const inNamed = closest(el, (e) => e !== el && isControl(dom, e) && !!dom.name(e));
    if (tag === 'svg' && !el.hasAttribute('role')) {
      if (!inNamed && !closest(el, (e) => e !== el && isControl(dom, e))) sink.uncertain(dom, rule, el, 'This inline graphic has no text alternative and is not marked as decorative.');
      continue;
    }
    sink.fail(dom, rule, el, 'This image has no text alternative. If it is decorative, say so with alt="".', { expected: 'alt text, or alt="" when decorative' });
  }
}

/** Frames, closed shadow roots and long pages: said out loud instead of left out. */
export function checkCoverage(dom: PageDom, sink: Sink, readFrames: Set<Element>): void {
  for (const el of dom.all) {
    if (isFrame(el) && dom.rendered(el) && !readFrames.has(el)) {
      const why = frameDocument(el) ? 'its address was not allowed for this check' : 'it belongs to another origin';
      sink.untested('a11y.coverage.frame', `The content of this frame was not checked: ${why}.`, dom, el);
    }
  }
  for (const el of dom.closedHosts) if (dom.rendered(el)) sink.untested('a11y.coverage.shadow', 'This element has a closed shadow root: its content was not checked.', dom, el);
  if (dom.truncated) sink.untested('a11y.coverage.page', `The page is very long: only the first ${dom.all.length} elements were checked.`);
  if (dom.modal) sink.untested('a11y.coverage.page', 'A modal dialog is open: only the dialog was checked, not the page behind it.', dom, dom.modal);
}
