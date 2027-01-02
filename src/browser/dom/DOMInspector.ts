import type { BoundingBox, FrameInfo, PageSnapshot, ResolvedElement } from '../../shared/types/results';
import type { SnapshotOptions } from '../../shared/types/messages';
import { LIMITS } from '../../shared/constants';
import { accessibleName, childrenOf, collapse, composedParent, contentText, getRole, isContentEditable } from './accessibility';
import { iconHint } from './iconHint';
import { pageKey } from '../../shared/util/pageKey';
import { detectChallenge } from './challenge';

/**
 * What a ref named when it was handed out (#144): enough to recognise the
 * same control after a re-render, never enough to guess between two.
 */
export interface RefFingerprint {
  role: string;
  name: string;
  tag: string;
  href?: string;
  type?: string;
  placeholder?: string;
  /** Where it sits: ancestor tags and roles, its form and the dialog or landmark around it (#144). */
  context?: string;
  sensitive?: string;
}

/** A ref's record: the element (held weakly), what it was, and when and where it was issued. */
export interface RefRecord {
  el: WeakRef<Element>;
  fp?: RefFingerprint;
  /** Snapshot generation the ref was last described in (0 = before any snapshot). */
  generation: number;
  /** The page address (without fragment) it was last described at; a single-page app changes it without a new document. */
  page: string;
}

export { pageKey };

/**
 * Per-document element reference table. Refs are short strings ("e12") that
 * stay stable for the same element for the lifetime of the document, so a
 * snapshot taken earlier can be acted on later. Elements are held weakly.
 *
 * Numbering starts at a random base per instance (#144): after the content
 * script is re-injected (extension reload, new build), a ref from the earlier
 * instance's snapshot can never silently name a different element of the new
 * one; it is "Unknown ref" and the agent reads the page again. Tests that need
 * fixed numbers pass `start` (the first ref is e<start + 1>).
 *
 * Each ref also records its fingerprint, the snapshot generation and the page
 * address it was last described at (#144 snapshot lifecycle), so the locator
 * can tell a detached or recycled element from the one the model chose, and a
 * ref from before a single-page navigation from one issued after it.
 */
export class RefRegistry {
  private seq: number;
  /** Bumped by every snapshot; refs remember the generation they were last listed in. */
  generation = 0;

  constructor(start?: number) {
    this.seq = start ?? 1000 * (1 + Math.floor(Math.random() * 9000));
  }
  private readonly byRef = new Map<string, RefRecord>();
  private readonly byEl = new WeakMap<Element, string>();
  private readonly observed = new WeakSet<Element>();

  refFor(el: Element, fp?: RefFingerprint, page?: string): string {
    let ref = this.byEl.get(el);
    if (!ref) {
      ref = `e${++this.seq}`;
      this.byEl.set(el, ref);
    }
    const prev = this.byRef.get(ref);
    // Describing an element again refreshes what its ref stands for: the model's latest view of it.
    this.byRef.set(ref, { el: prev?.el ?? new WeakRef(el), generation: this.generation, page: page ?? prev?.page ?? '', ...((fp ?? prev?.fp) && { fp: fp ?? prev?.fp }) });
    return ref;
  }

  /** Returns the element if it is still alive and attached. */
  get(ref: string): Element | undefined {
    const el = this.byRef.get(ref)?.el.deref();
    if (!el || !el.isConnected) return undefined;
    return el;
  }

  /** The ref's record, attached or not (undefined: never issued by this document's registry). */
  record(ref: string): RefRecord | undefined {
    return this.byRef.get(ref);
  }

  has(ref: string): boolean {
    return this.byRef.has(ref);
  }

  /** Omitted controls still count as previously seen for conservative ref rebinding. */
  markObserved(el: Element): void {
    this.observed.add(el);
  }

  wasObserved(el: Element): boolean {
    return this.byEl.has(el) || this.observed.has(el);
  }

  /** Starts a new snapshot generation. */
  nextGeneration(): number {
    // Forget refs whose elements were collected, so the table does not grow without bound on long-lived pages.
    if (this.byRef.size > 5000) for (const [r, rec] of this.byRef) if (!rec.el.deref()) this.byRef.delete(r);
    return ++this.generation;
  }
}

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'slider',
  'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'treeitem', 'gridcell',
]);

const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary', 'details', 'label']);

export function isDisabled(el: Element): boolean {
  if (el.matches(':disabled')) return true;
  const control = el.tagName === 'LABEL' ? (el as HTMLLabelElement).control : null;
  if (control && isDisabled(control)) return true;
  // Native fieldsets disable only their form controls, with the direct first
  // legend exception. ARIA instead inherits through the composed tree, and
  // a nearer explicit false overrides the inherited state.
  for (let node: Element | null = el; node; node = composedParent(node)) {
    const state = node.getAttribute('aria-disabled')?.trim().toLowerCase();
    if (state === 'true' || state === 'false') return state === 'true';
  }
  return false;
}

/**
 * #346: what a scan read that no mutation record reports (style, layout and live form state). A held observation is
 * current when nothing mutated and reading all of it again gives the same. Filled by the functions a scan calls, so a
 * new use of `isVisible` or `rectOf` in a scan is covered without listing it here.
 */
export interface ScanReads {
  /** Every element walked, with whether it was listed as a control (a pointer cursor alone makes one). */
  listed: Map<Element, boolean>;
  visible: Map<Element, boolean>;
  boxes: Map<Element, string>;
  live: Map<Element, string>;
}

let reads: ScanReads | undefined;

/** Whether the page still gives the values `r` recorded (mutations are the caller's to rule out). */
export function readsUnchanged(r: ScanReads): boolean {
  for (const [el, v] of r.live) if (liveState(el) !== v) return false;
  for (const [el, v] of r.visible) if (isVisible(el) !== v) return false;
  for (const [el, v] of r.boxes) if (boxKey(rectOf(el)) !== v) return false;
  for (const [el, v] of r.listed) if (isListed(el) !== v) return false;
  return true;
}

const boxKey = (b: BoundingBox) => `${b.x},${b.y},${b.width},${b.height}`;

/** Form state that scripts and people change without a mutation record. A sensitive field gives its length only, as in a snapshot. */
function liveState(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (tag === 'select') return [...(el as HTMLSelectElement).options].flatMap((o, i) => (o.selected ? [i] : [])).join(',');
  if (tag !== 'input' && tag !== 'textarea') return '';
  const value = String((el as HTMLInputElement).value ?? '');
  return `${value.length}|${(el as HTMLInputElement).checked === true}|${sensitiveFieldKind(el) ? '' : value.slice(0, QUERY_VALUE_MAX)}`;
}

export function rectOf(el: Element): BoundingBox {
  const r = el.getBoundingClientRect();
  const box = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  reads?.boxes.set(el, boxKey(box));
  return box;
}

export function isVisible(el: Element): boolean {
  const known = reads?.visible.get(el);
  if (known !== undefined) return known;
  const visible = computeVisible(el);
  reads?.visible.set(el, visible);
  return visible;
}

function computeVisible(el: Element): boolean {
  const he = el as HTMLElement;
  if (typeof he.checkVisibility === 'function') {
    if (!he.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true } as CheckVisibilityOptions)) return false;
  } else {
    // Fallback (jsdom / old engines): walk ancestors for display/visibility.
    for (let n: Element | null = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.display === 'none' || (n === el && (cs.visibility === 'hidden' || cs.opacity === '0'))) return false;
      if (n.hasAttribute('hidden')) return false;
    }
  }
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

/**
 * The visible label of a radio button or checkbox that itself cannot be seen. Sites hide the native control and draw
 * their own in the label; a person clicks the label, which operates the control.
 */
export function standInLabel(el: Element): Element | undefined {
  if (el.tagName !== 'INPUT' || !/^(radio|checkbox)$/i.test(el.getAttribute('type') ?? '') || isVisible(el)) return undefined;
  return Array.from((el as HTMLInputElement).labels ?? []).find((l) => isVisible(l));
}

/** Whether a person can see and use the control: it is visible, or its label stands in for it. */
export const isPresented = (el: Element): boolean => isVisible(el) || standInLabel(el) !== undefined;

/** Read the options a listbox currently renders in the top document. */
function renderedAriaOptions(control: Element, role: string): Pick<ResolvedElement, 'options' | 'optionCount' | 'selectedText'> | undefined {
  let list: Element | undefined;
  if (role === 'listbox') list = control;
  else if (role === 'combobox' && control.getAttribute('aria-expanded') === 'true') {
    const ids = (control.getAttribute('aria-controls') ?? control.getAttribute('aria-owns') ?? '').trim().split(/\s+/);
    const lists = ids.map((id) => control.ownerDocument.getElementById(id)).filter((el) => el?.getAttribute('role') === 'listbox');
    if (lists.length === 1) list = lists[0]!;
  }
  if (!list || !isVisible(list)) return undefined;
  const rendered = [...list.querySelectorAll('[role="option"]')]
    .filter((option) => option.closest('[role="listbox"]') === list && isVisible(option));
  const selected = rendered.filter((option) => option.getAttribute('aria-selected') === 'true');
  const text = (option: Element) => accessibleName(option).slice(0, QUERY_OPTION_TEXT_MAX);
  return {
    optionCount: rendered.length,
    options: rendered.slice(0, SELECT_OPTIONS_MAX).map((option) => {
      const group = option.closest('[role="group"]');
      const label = group && list.contains(group) ? accessibleName(group).slice(0, LIMITS.elementTextLength) : '';
      const name = text(option);
      return {
        text: name,
        value: name,
        selected: option.getAttribute('aria-selected') === 'true',
        disabled: !!option.closest('[aria-disabled="true"]'),
        ...(label && { group: label }),
      };
    }),
    ...(selected.length && { selectedText: selected.map(text).join(', ').slice(0, QUERY_VALUE_MAX) }),
  };
}

export function inViewport(box: BoundingBox, win: Window = window): boolean {
  return box.x + box.width > 0 && box.y + box.height > 0 && box.x < win.innerWidth && box.y < win.innerHeight;
}

export function isEditable(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'textarea') return !(el as HTMLTextAreaElement).readOnly && !isDisabled(el);
  if (tag === 'input') {
    const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
    const textual = ['text', 'search', 'email', 'tel', 'url', 'password', 'number', 'date', 'datetime-local', 'month', 'time', 'week', ''];
    return textual.includes(type) && !(el as HTMLInputElement).readOnly && !isDisabled(el);
  }
  return isContentEditable(el);
}

export function sensitiveFieldKind(el: Element): ResolvedElement['sensitiveField'] {
  const tag = el.tagName.toLowerCase();
  if (tag !== 'input' && tag !== 'textarea') return undefined;
  const type = (el.getAttribute('type') ?? '').toLowerCase();
  const ac = (el.getAttribute('autocomplete') ?? '').toLowerCase();
  if (type === 'password' || /password/.test(ac)) return 'password';
  if (/one-time-code/.test(ac)) return 'otp';
  if (/cc-(number|csc|exp)/.test(ac)) return 'payment';
  const nameish = `${el.getAttribute('name') ?? ''} ${el.getAttribute('id') ?? ''}`.toLowerCase();
  if (/\b(cvv|cvc|card.?number|ccnum)\b/.test(nameish)) return 'payment';
  return undefined;
}

/** Interactive by semantics, or behaves like a control (pointer cursor + click handler attribute / tabindex). */
export function isInteractive(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' && (el as HTMLInputElement).type === 'hidden') return false;
  if (tag === 'a') return el.hasAttribute('href');
  if (tag === 'label') return false; // labels forward to their control; the control is listed instead
  if (INTERACTIVE_TAGS.has(tag)) return true;
  const role = el.getAttribute('role');
  if (role && INTERACTIVE_ROLES.has(role.toLowerCase())) return true;
  if (isContentEditable(el)) return true;
  if (el.hasAttribute('onclick')) return true;
  const tabindex = el.getAttribute('tabindex');
  if (tabindex !== null && Number(tabindex) >= 0 && tag !== 'body' && tag !== 'html') return true;
  return false;
}

/** Elements that look clickable only by cursor style; checked lazily because getComputedStyle is costly. */
function isPointerControl(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'body' || tag === 'html') return false;
  if (getComputedStyle(el).cursor !== 'pointer') return false;
  const parent = el.parentElement;
  // Pointer cursor is inherited: only the outermost element of a pointer region counts.
  return !parent || getComputedStyle(parent).cursor !== 'pointer';
}

const isListed = (el: Element): boolean => isInteractive(el) || isPointerControl(el);

/** Depth-first traversal of the document including open shadow roots. */
export function* walkElements(root: Document | ShadowRoot | Element): Generator<Element> {
  const stack: (Document | ShadowRoot | Element)[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node instanceof Element) yield node;
    const children: Element[] = node instanceof Document ? (node.documentElement ? [node.documentElement] : []) : node instanceof Element ? childrenOf(node) : Array.from(node.children);
    if (node instanceof Element && node.shadowRoot) children.unshift(...Array.from(node.shadowRoot.children));
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
}

/** Message a parent's content script posts into each embedded frame (see FrameReader). */
export const FRAME_TOKEN_KEY = '__biaFrameToken';

function randomToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** The frame's content area (inside border and padding), where its document is drawn. */
export function frameContentBox(f: Element): BoundingBox {
  const r = f.getBoundingClientRect();
  const cs = (f.ownerDocument.defaultView ?? window).getComputedStyle(f);
  const n = (v: string) => Number.parseFloat(v) || 0;
  const left = n(cs.borderLeftWidth) + n(cs.paddingLeft);
  const top = n(cs.borderTopWidth) + n(cs.paddingTop);
  const right = n(cs.borderRightWidth) + n(cs.paddingRight);
  const bottom = n(cs.borderBottomWidth) + n(cs.paddingBottom);
  return {
    x: Math.round(r.left + left),
    y: Math.round(r.top + top),
    width: Math.max(0, Math.round(r.width - left - right)),
    height: Math.max(0, Math.round(r.height - top - bottom)),
  };
}

/** What identifies a control across re-renders: role, accessible name, tag and, where present, its address, type and placeholder. */
export function fingerprintOf(el: Element, role = getRole(el), name = accessibleName(el).slice(0, LIMITS.elementTextLength), tag = el.tagName.toLowerCase()): RefFingerprint {
  const fp: RefFingerprint = { role, name: collapse(name), tag };
  if (tag === 'a') {
    const href = (el as HTMLAnchorElement).href;
    if (href) fp.href = href;
  }
  const type = el.getAttribute('type');
  if (type) fp.type = type.toLowerCase();
  const ph = el.getAttribute('placeholder');
  if (ph) fp.placeholder = collapse(ph);
  fp.context = contextOf(el);
  const sens = sensitiveFieldKind(el);
  if (sens) fp.sensitive = sens;
  return fp;
}

/**
 * Where a control sits, stable across a re-render of the same markup: up to
 * six ancestor tags with their roles, the form it belongs to, and the label
 * of the dialog or landmark around it. Two "Edit" buttons in different cards
 * or forms differ here.
 */
export function contextOf(el: Element): string {
  const path: string[] = [];
  let n = el.parentElement;
  for (let i = 0; n && i < 6 && n.tagName !== 'BODY'; i++, n = n.parentElement) {
    const role = n.getAttribute('role');
    path.push(role ? `${n.tagName.toLowerCase()}[${role}]` : n.tagName.toLowerCase());
  }
  const form = el.closest('form');
  const formId = form ? `form:${form.getAttribute('name') ?? form.getAttribute('id') ?? form.getAttribute('action') ?? ''}` : '';
  const region = el.parentElement?.closest('dialog, [role="dialog"], [role="alertdialog"], [aria-label], [aria-labelledby], section, article, aside, nav, header, footer');
  const regionLabel = region ? `${region.tagName.toLowerCase()}:${collapse(accessibleName(region)).slice(0, 60)}` : '';
  return [path.join('<'), formId, regionLabel].join('|');
}

/** Ancestors read for the sections of a control, and sections kept (#239). */
const SECTION_DEPTH = 40;
const SECTIONS_MAX = 4;

/** Earlier siblings read per control for the headings above it; past this, no heading is taken (#239). */
const HEADING_SIBLINGS = 300;
const HEADINGS = 'h1, h2, h3, h4, h5, h6, [role="heading"]';

const headingLevel = (h: Element): number => {
  const native = /^H([1-6])$/.exec(h.tagName)?.[1];
  const level = Number(h.getAttribute('aria-level') ?? native ?? 2);
  return Number.isInteger(level) && level >= 1 ? level : 2;
};

/** What an earlier sibling says about the content after it: the visible heading it is (`name`), or only the highest rank of the headings inside it. */
interface HeadingMark {
  level: number;
  name?: string;
}

function headingMark(sibling: Element, cache: Map<Element, HeadingMark | null>): HeadingMark | null {
  const known = cache.get(sibling);
  if (known !== undefined) return known;
  let mark: HeadingMark | null = null;
  // The heading itself, or an element around nothing but the heading (<header><h2>…</h2></header>).
  let h: Element = sibling;
  while (!h.matches(HEADINGS) && h.childElementCount === 1 && collapse(h.textContent) === collapse(h.firstElementChild!.textContent)) h = h.firstElementChild!;
  if (h.matches(HEADINGS)) {
    const name = isVisible(h) ? collapse(h.textContent || accessibleName(h)).slice(0, LIMITS.elementTextLength) : '';
    if (name) mark = { level: headingLevel(h), name };
  } else {
    const inside = [...sibling.querySelectorAll(HEADINGS)];
    if (inside.length) mark = { level: Math.min(...inside.map(headingLevel)) };
  }
  cache.set(sibling, mark);
  return mark;
}

/**
 * The headings a form control stands under, nearest first, as a document outline: the closest heading before it, then
 * each higher-ranked one. A heading inside an earlier block (a card) does not name what follows the block, but it ends
 * the reach of the headings of its rank before it: whether they still apply is not certain, so they are not used.
 */
function headingsOf(el: Element, cache: Map<Element, HeadingMark | null>): string[] {
  const out: string[] = [];
  let limit = Infinity;
  let left = HEADING_SIBLINGS;
  let n: Element | null = el;
  for (let i = 0; i < SECTION_DEPTH && n && limit > 1; i++) {
    for (let s = n.previousElementSibling; s && limit > 1; s = s.previousElementSibling) {
      if (left-- <= 0) return out;
      const mark = headingMark(s, cache);
      if (!mark || mark.level >= limit) continue;
      limit = mark.level;
      if (mark.name) out.push(mark.name);
    }
    const root: Node = n.getRootNode();
    n = n.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  return out;
}

/**
 * The names of the sections around a form control (#239): groups first, nearest first (a fieldset's legend, else the
 * aria label of a group, region, section or form), then the headings it stands under.
 */
function sectionsOf(el: Element, cache: Map<Element, HeadingMark | null>): string[] {
  const out: string[] = [];
  let n: Element | null = el;
  for (let i = 0; i < SECTION_DEPTH && out.length < SECTIONS_MAX; i++) {
    const root: Node = n.getRootNode();
    n = n.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    if (!n) break;
    const tag = n.tagName.toLowerCase();
    const legend = tag === 'fieldset' ? [...n.children].find((c) => c.tagName === 'LEGEND') : undefined;
    const labelled = (n.hasAttribute('aria-label') || n.hasAttribute('aria-labelledby')) && (/^(?:fieldset|section|form)$/.test(tag) || /^(?:group|radiogroup|region|form)$/.test(getRole(n)));
    const name = collapse(legend ? legend.textContent : labelled ? accessibleName(n) : '').slice(0, LIMITS.elementTextLength);
    if (name) out.push(name);
  }
  for (const h of headingsOf(el, cache)) if (!out.includes(h)) out.push(h);
  return out;
}

type Placement = Pick<ResolvedElement, 'box' | 'visible' | 'inViewport'>;

function placementOf(el: Element): Placement {
  const label = standInLabel(el);
  const box = rectOf(label ?? el);
  const visible = label !== undefined || isVisible(el);
  return { box, visible, inViewport: visible && inViewport(box, el.ownerDocument.defaultView ?? window) };
}

export class DOMInspector {
  readonly documentId: string;

  constructor(
    readonly refs: RefRegistry,
    private readonly doc: Document = document,
  ) {
    this.documentId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  private readonly frameTokens = new WeakMap<Element, string>();

  /**
   * Posts this frame element's token into its window, every snapshot (the
   * frame may hold a new document). Only the frame's own content script
   * keeps it, and only from its parent; page scripts there may see it, which
   * at worst makes the frame unreadable (FrameReader fails closed).
   */
  private frameToken(f: Element): string | undefined {
    const win = (f as HTMLIFrameElement).contentWindow;
    if (!win) return undefined;
    let token = this.frameTokens.get(f);
    if (!token) {
      token = randomToken();
      this.frameTokens.set(f, token);
    }
    try {
      win.postMessage({ [FRAME_TOKEN_KEY]: token }, '*');
    } catch {
      return undefined;
    }
    return token;
  }

  /**
   * `details` (#238, query snapshots only): a native <select>'s options (at most SELECT_OPTIONS_MAX), a field's value
   * up to QUERY_VALUE_MAX characters (marked when it is longer), and the length of a sensitive field's value (never the
   * value).
   */
  describe(el: Element, details = false, headings: Map<Element, HeadingMark | null> = new Map(), placement = placementOf(el)): ResolvedElement {
    reads?.live.set(el, liveState(el));
    const { visible } = placement;
    const tag = el.tagName.toLowerCase();
    const role = getRole(el);
    const name = accessibleName(el).slice(0, LIMITS.elementTextLength);
    const d: ResolvedElement = {
      ref: this.refs.refFor(el, fingerprintOf(el, role, name, tag), this.doc.location?.href ? pageKey(this.doc.location.href) : undefined),
      role,
      name,
      tag,
      editable: isEditable(el),
      ...placement,
    };
    const text = contentText(el, LIMITS.elementTextLength);
    // A query compares values, so it reads them whole up to a bound; the snapshots a model sees keep the short form.
    const valueMax = details ? QUERY_VALUE_MAX : LIMITS.elementTextLength;
    if (text && text !== d.name) d.text = text;
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const sens = sensitiveFieldKind(el);
      if (sens) {
        d.sensitiveField = sens;
        if (details) d.valueLength = String((el as HTMLInputElement).value ?? '').length;
      }
      // Never expose the value of sensitive fields; checkbox/radio values are not user content.
      else if (!/^(checkbox|radio)$/i.test(el.getAttribute('type') ?? '')) {
        const value = String((el as HTMLInputElement).value ?? '');
        d.value = value.slice(0, valueMax);
        if (details && value.length > valueMax) {
          d.valueTruncated = true;
          d.valueLength = value.length;
        }
      }
      const type = el.getAttribute('type');
      if (type) d.type = type.toLowerCase();
      if (tag === 'select') {
        const chosen = [...(el as HTMLSelectElement).selectedOptions].map((o) => collapse(o.label || o.text)).filter(Boolean);
        if (chosen.length) d.selectedText = chosen.join(', ').slice(0, valueMax);
        if (details) {
          const all = [...(el as HTMLSelectElement).options];
          d.optionCount = all.length;
          d.options = all.slice(0, SELECT_OPTIONS_MAX).map((o) => {
            const group = o.parentElement?.tagName.toLowerCase() === 'optgroup' ? (o.parentElement as HTMLOptGroupElement).label : undefined;
            return { text: collapse(o.label || o.text).slice(0, QUERY_OPTION_TEXT_MAX), value: o.value.slice(0, QUERY_OPTION_TEXT_MAX), selected: o.selected, disabled: o.disabled || !!(o.parentElement as HTMLOptGroupElement | null)?.disabled, ...(group && { group: collapse(group).slice(0, LIMITS.elementTextLength) }) };
          });
        }
      }
      const ph = el.getAttribute('placeholder');
      if (ph) d.placeholder = collapse(ph);
    } else if (isContentEditable(el)) {
      // Whole in a query: contentText stops at its limit before it collapses spaces, so a cut would not show in the length.
      const value = contentText(el, details ? Infinity : valueMax);
      d.value = value.slice(0, valueMax);
      if (details && value.length > valueMax) {
        d.valueTruncated = true;
        d.valueLength = value.length;
      }
    }
    if (details && visible && tag !== 'select' && !d.sensitiveField) {
      Object.assign(d, renderedAriaOptions(el, role));
    }
    if (tag === 'button') d.type = (el.getAttribute('type') ?? 'submit').toLowerCase();
    if (tag === 'a') {
      const href = (el as HTMLAnchorElement).href;
      if (href) d.href = href;
    }
    // A live DOM read knows both states. Keep false explicit so a verifier can distinguish
    // an enabled control from missing evidence in an older or incomplete snapshot.
    d.disabled = isDisabled(el);
    if (!d.editable && tag !== 'select') {
      const icon = iconHint(el);
      if (icon) d.icon = icon;
    }
    const checked = checkedState(el);
    if (checked !== undefined) d.checked = checked;
    if (details && (d.editable || tag === 'input' || tag === 'textarea' || tag === 'select' || checked !== undefined)) {
      const sections = sectionsOf(el, headings);
      if (sections.length) d.sections = sections;
    }
    const expanded = el.getAttribute('aria-expanded');
    if (expanded !== null) d.expanded = expanded === 'true';
    // A native disclosure: the <summary> of a <details> is expanded when the <details> is open (Live Test 08).
    else if (tag === 'summary' && el.parentElement?.tagName.toLowerCase() === 'details') d.expanded = (el.parentElement as HTMLDetailsElement).open;
    if (el.closest('form')) d.inForm = true;
    return d;
  }

  /** All interactive elements in document order (including open shadow roots). */
  interactiveElements(): Element[] {
    const out: Element[] = [];
    for (const el of walkElements(this.doc)) {
      const listed = isListed(el);
      reads?.listed.set(el, listed);
      if (listed) out.push(el);
    }
    return out;
  }

  /** Full scans of the document so far: what tests and benchmarks count (#346). */
  scans = 0;

  /** A snapshot with the record that lets it be checked later (#346, PageObservations). */
  observe(options: SnapshotOptions): { snapshot: PageSnapshot; reads: ScanReads } {
    const mine: ScanReads = { listed: new Map(), visible: new Map(), boxes: new Map(), live: new Map() };
    reads = mine;
    try {
      return { snapshot: this.snapshot(options), reads: mine };
    } finally {
      reads = undefined;
    }
  }

  viewport(): PageSnapshot['viewport'] {
    const win = this.doc.defaultView ?? window;
    const se = this.doc.scrollingElement ?? this.doc.documentElement;
    return { width: win.innerWidth, height: win.innerHeight, scrollX: Math.round(win.scrollX), scrollY: Math.round(win.scrollY), scrollHeight: se.scrollHeight, scrollWidth: se.scrollWidth };
  }

  /** The embedded frames among `elements`. Always read live: a frame can hold a new document that needs its token. */
  framesAmong(elements: Iterable<Element>): FrameInfo[] {
    const frames: FrameInfo[] = [];
    for (const f of elements) {
      const tag = f.tagName.toLowerCase();
      if (tag !== 'iframe' && tag !== 'frame') continue;
      const src = (f as HTMLIFrameElement).src;
      let sameOrigin = false;
      try {
        sameOrigin = !!(f as HTMLIFrameElement).contentDocument;
      } catch {
        sameOrigin = false;
      }
      const info: FrameInfo = { src, box: isVisible(f) ? frameContentBox(f) : { x: 0, y: 0, width: 0, height: 0 }, sameOrigin };
      const token = this.frameToken(f);
      if (token) info.token = token;
      frames.push(info);
    }
    return frames;
  }

  snapshot(options: SnapshotOptions = {}): PageSnapshot {
    this.scans++;
    const generation = this.refs.nextGeneration();
    const max = Math.trunc(Math.max(1, Math.min(options.maxElements ?? LIMITS.snapshotMaxElements, 2000)));
    const win = this.doc.defaultView ?? window;
    const includeHidden = options.includeHidden === true;
    const first: { el: Element; placement: Placement }[] = [];
    const outside: typeof first = [];
    const frameElements: Element[] = [];
    const sensitive: NonNullable<PageSnapshot['sensitive']> = [];
    let eligible = 0;
    for (const el of walkElements(this.doc)) {
      if (el.localName === 'iframe' || el.localName === 'frame') frameElements.push(el);
      // Redaction covers every sensitive field in the viewport, including omitted controls.
      const kind = sensitiveFieldKind(el);
      if (kind && isVisible(el)) {
        const box = rectOf(el);
        if (inViewport(box, win)) sensitive.push({ kind, box });
      }
      const listed = isListed(el);
      reads?.listed.set(el, listed);
      if (!listed) continue;
      this.refs.markObserved(el);
      const placement = placementOf(el);
      if ((!includeHidden && !placement.visible) || (options.viewportOnly && !placement.inViewport)) continue;
      eligible++;
      // Query snapshots keep document order. Other snapshots prefer the viewport in document order.
      const group = includeHidden || placement.inViewport ? first : outside;
      if (group.length < max) group.push({ el, placement });
    }
    const headingsCache = new Map<Element, HeadingMark | null>();
    const selected = first.concat(outside.slice(0, max - first.length));
    const elements = selected.map(({ el, placement }) => this.describe(el, includeHidden, headingsCache, placement));
    const frames = this.framesAmong(frameElements);
    const headings = Array.from(this.doc.querySelectorAll('h1, h2, h3'))
      .filter((h) => isVisible(h))
      .slice(0, 30)
      .map((h) => `${h.tagName.toLowerCase()}: ${contentText(h, 120)}`);
    // Human-verification challenge (#157): reported with every snapshot, so the agent sees it before any decision.
    const challenge = detectChallenge(this.doc);
    return {
      url: this.doc.location?.href ?? '',
      title: this.doc.title,
      documentId: this.documentId,
      generation,
      viewport: this.viewport(),
      elements,
      truncated: eligible - elements.length,
      frames,
      headings,
      sensitive,
      ...(challenge && { challenge }),
    };
  }
}

/** Options of one native <select> listed in a query snapshot (#238); the rest are counted in `optionCount`. */
export const SELECT_OPTIONS_MAX = 200;

/** Characters of a field's value read in a query snapshot (#238); a longer value is marked `valueTruncated`. */
export const QUERY_VALUE_MAX = 5_000;

/** Characters of an option's text and value in a query snapshot: more than an owner's whole request (240) can name. */
const QUERY_OPTION_TEXT_MAX = 300;

export function checkedState(el: Element): boolean | undefined {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const t = (el as HTMLInputElement).type;
    if (t === 'checkbox' || t === 'radio') return (el as HTMLInputElement).checked;
  }
  const aria = el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed') ?? el.getAttribute('aria-selected');
  if (aria === 'true') return true;
  if (aria === 'false') return false;
  return undefined;
}
