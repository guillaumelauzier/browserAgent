import type { ElementTarget } from '../../shared/types/actions';
import { AgentError, type ResolvedElement } from '../../shared/types/results';
import { accessibleName, collapse, contentText, getRole, labelText } from './accessibility';
import { type DOMInspector, type RefFingerprint, fingerprintOf, isInteractive, isVisible, pageKey, walkElements } from './DOMInspector';

/** Why a ref could not be used (STALE_REF details.reason). */
export type StaleReason = 'unknown' | 'navigated' | 'detached' | 'changed';

/** Same control: role, tag, accessible name, address, type and placeholder all equal. */
export function sameControl(a: RefFingerprint, b: RefFingerprint): boolean {
  return (
    a.role === b.role &&
    a.tag === b.tag &&
    a.name.toLowerCase() === b.name.toLowerCase() &&
    (a.href ?? '') === (b.href ?? '') &&
    (a.type ?? '') === (b.type ?? '') &&
    (a.placeholder ?? '') === (b.placeholder ?? '')
  );
}

export interface LocateResult {
  element: Element;
  description: ResolvedElement;
  /** Number of elements that matched all criteria. */
  matchCount: number;
}

/** Roles treated as equivalent when matching. */
const ROLE_ALIASES: Record<string, string[]> = {
  textbox: ['textbox', 'searchbox', 'combobox'],
  searchbox: ['searchbox', 'textbox'],
  button: ['button'],
  link: ['link'],
  checkbox: ['checkbox', 'switch', 'menuitemcheckbox'],
};

const MAX_AMBIGUOUS_CANDIDATES = 8;

function norm(s: string): string {
  return collapse(s);
}

/** 3 = exact, 2 = exact ignoring case, 1.5 = prefix, 1 = substring, 0 = no match. */
export function matchQuality(actual: string, wanted: string, exact: boolean): number {
  const a = norm(actual);
  const w = norm(wanted);
  if (!w) return 0;
  if (a === w) return 3;
  if (exact) return 0;
  const al = a.toLowerCase();
  const wl = w.toLowerCase();
  if (al === wl) return 2;
  if (al.startsWith(wl)) return 1.5;
  if (al.includes(wl)) return 1;
  return 0;
}

function hasCriteria(t: ElementTarget): boolean {
  return !!(t.ref || t.role || t.name || t.text || t.label || t.placeholder || t.selector);
}

export function describeTarget(t: ElementTarget | undefined): string {
  if (!t) return '(no target)';
  const parts: string[] = [];
  if (t.ref) parts.push(`ref=${t.ref}`);
  if (t.role) parts.push(`role=${t.role}`);
  if (t.name) parts.push(`name="${t.name}"`);
  if (t.text) parts.push(`text="${t.text}"`);
  if (t.label) parts.push(`label="${t.label}"`);
  if (t.placeholder) parts.push(`placeholder="${t.placeholder}"`);
  if (t.selector) parts.push(`selector=${t.selector}`);
  if (t.nth !== undefined) parts.push(`nth=${t.nth}`);
  return parts.join(' ');
}

interface Scored {
  el: Element;
  score: number;
  order: number;
}

/**
 * Resolves an ElementTarget to exactly one element, or fails with a structured
 * error. It never guesses between equally plausible candidates.
 */
export class ElementLocator {
  constructor(
    private readonly inspector: DOMInspector,
    private readonly doc: Document = document,
  ) {}

  locate(target: ElementTarget): LocateResult {
    if (!target || !hasCriteria(target)) {
      throw new AgentError('INVALID_ACTION', 'Target must specify at least one of ref, role, name, text, label, placeholder or selector.');
    }

    if (target.ref) return this.locateRef(target.ref);

    const pool = this.candidatePool(target);
    const scored: Scored[] = [];
    pool.forEach((el, order) => {
      const s = this.score(el, target);
      if (s > 0) scored.push({ el, score: s, order });
    });

    // Prefer visible elements; fall back to hidden only if nothing visible matches.
    const visible = scored.filter((s) => isVisible(s.el));
    let matches = visible.length ? visible : scored;
    matches = dropContainers(matches);

    if (matches.length === 0) {
      throw new AgentError('TARGET_NOT_FOUND', `No element matches ${describeTarget(target)}.`, true);
    }

    if (target.nth !== undefined) {
      const byOrder = [...matches].sort((a, b) => a.order - b.order);
      const pick = byOrder[target.nth];
      if (!pick) {
        throw new AgentError('TARGET_NOT_FOUND', `Only ${byOrder.length} element(s) match ${describeTarget(target)}; nth=${target.nth} is out of range.`, false);
      }
      return { element: pick.el, description: this.inspector.describe(pick.el), matchCount: matches.length };
    }

    const best = Math.max(...matches.map((m) => m.score));
    const top = matches.filter((m) => m.score === best).sort((a, b) => a.order - b.order);
    if (top.length > 1) {
      throw new AgentError('AMBIGUOUS_TARGET', `${top.length} elements match ${describeTarget(target)} equally well. Refine the target or pass nth / ref.`, false, {
        candidates: top.slice(0, MAX_AMBIGUOUS_CANDIDATES).map((m) => this.inspector.describe(m.el)),
      });
    }
    const winner = top[0]!;
    return { element: winner.el, description: this.inspector.describe(winner.el), matchCount: matches.length };
  }

  /**
   * Resolves a ref through its lifecycle (#144). A ref names the element it
   * was issued for, on the page address it was issued at:
   *  - attached and still the same control (role, name, tag, address): that element;
   *  - re-rendered on the same page (detached, or the node now shows another
   *    control): the one visible element with the same role, name and tag, if
   *    exactly one exists; never a guess between several;
   *  - issued before a navigation (a new document, or a single-page app that
   *    moved to another address): refused, whatever is there now.
   * A refusal is STALE_REF with `details.reason`; the agent reads the page
   * again on its own and never asks the user about refs.
   */
  private locateRef(ref: string): LocateResult {
    const refs = this.inspector.refs;
    const rec = refs.record(ref);
    const fail = (reason: StaleReason, message: string): never => {
      throw new AgentError('STALE_REF', message, false, { reason, ref, ...(rec && { generation: rec.generation }), currentGeneration: refs.generation });
    };
    if (!rec) return fail('unknown', `Element ${ref} is from an earlier version of this page (it was reloaded or replaced). Choose from the current page.`);
    const was = rec.fp ? `${rec.fp.role}${rec.fp.name ? ` "${rec.fp.name}"` : ''}` : 'the element';
    const page = pageKey(this.doc.location?.href);
    if (rec.page && page && rec.page !== page) {
      return fail('navigated', `Element ${ref} (${was}) was listed before the page moved to another address; elements from an earlier page are never reused. Choose from the current page.`);
    }
    const el = rec.el.deref();
    if (el && el.isConnected) {
      if (!rec.fp || sameControl(fingerprintOf(el), rec.fp)) return { element: el, description: this.inspector.describe(el), matchCount: 1 };
      const now = fingerprintOf(el);
      const again = this.rebind(rec.fp, el);
      if (again) return this.rebound(again, ref);
      return fail('changed', `Element ${ref} was re-rendered: it was ${was} and now shows ${now.role}${now.name ? ` "${now.name}"` : ''}; no single element on the page matches what it was.`);
    }
    if (rec.fp) {
      const again = this.rebind(rec.fp);
      if (again) return this.rebound(again, ref);
    }
    return fail('detached', `Element ${ref} (${was}) was removed from the page and no single visible element matches it now.`);
  }

  /** The one visible control with the same fingerprint, or undefined when there is none or more than one. */
  private rebind(fp: RefFingerprint, exclude?: Element): Element | undefined {
    // A control without a name or address cannot be told apart from its siblings: it is never re-bound.
    if (!fp.name && !fp.href) return undefined;
    let found: Element | undefined;
    for (const el of this.inspector.interactiveElements()) {
      if (el === exclude || !isVisible(el) || !sameControl(fingerprintOf(el), fp)) continue;
      if (found) return undefined;
      found = el;
    }
    return found;
  }

  private rebound(el: Element, from: string): LocateResult {
    const description = { ...this.inspector.describe(el), reboundFrom: from };
    return { element: el, description, matchCount: 1 };
  }

  private candidatePool(target: ElementTarget): Element[] {
    if (target.selector) {
      try {
        return Array.from(this.doc.querySelectorAll(target.selector));
      } catch {
        throw new AgentError('INVALID_ACTION', `Invalid CSS selector: ${target.selector}`);
      }
    }
    const interactive = this.inspector.interactiveElements();
    // Text-only targets may legitimately point at non-interactive content (e.g. for extraction or clicking a styled span).
    if (target.text && !target.role && !target.name && !target.label && !target.placeholder) {
      const set = new Set(interactive);
      for (const el of walkElements(this.doc)) {
        if (!set.has(el) && hasOwnText(el)) interactive.push(el);
      }
    }
    return interactive;
  }

  /** Returns 0 if any provided criterion fails, otherwise the sum of match qualities. */
  private score(el: Element, t: ElementTarget): number {
    const exact = t.exact === true;
    let score = 0.1; // selector-only match
    if (t.role) {
      const role = getRole(el);
      const allowed = ROLE_ALIASES[t.role.toLowerCase()] ?? [t.role.toLowerCase()];
      if (!allowed.includes(role)) return 0;
      score += role === t.role.toLowerCase() ? 1 : 0.5;
    }
    if (t.name) {
      const q = matchQuality(accessibleName(el), t.name, exact);
      if (!q) return 0;
      score += q;
    }
    if (t.text) {
      const q = matchQuality(contentText(el, 1000), t.text, exact);
      if (!q) return 0;
      score += q;
    }
    if (t.label) {
      const q = matchQuality(labelText(el) || el.getAttribute('aria-label') || '', t.label, exact);
      if (!q) return 0;
      score += q;
    }
    if (t.placeholder) {
      const q = matchQuality(el.getAttribute('placeholder') ?? '', t.placeholder, exact);
      if (!q) return 0;
      score += q;
    }
    return score;
  }
}

function hasOwnText(el: Element): boolean {
  for (const n of Array.from(el.childNodes)) {
    if (n.nodeType === Node.TEXT_NODE && collapse(n.textContent)) return true;
  }
  return false;
}

/**
 * When an element and one of its descendants both match with the same score
 * (e.g. a clickable card wrapping a button with the same text), keep the
 * innermost: it is the more precise target.
 */
function dropContainers(list: Scored[]): Scored[] {
  // 1. Plain text nodes inside a matching control resolve to the control itself.
  const withoutTextInControls = list.filter(
    (inner) => isInteractive(inner.el) || !list.some((outer) => outer !== inner && isInteractive(outer.el) && outer.score >= inner.score && outer.el.contains(inner.el)),
  );
  // 2. Among the rest, prefer the innermost match.
  return withoutTextInControls.filter(
    (outer) => !withoutTextInControls.some((inner) => inner !== outer && inner.score >= outer.score && outer.el.contains(inner.el)),
  );
}
