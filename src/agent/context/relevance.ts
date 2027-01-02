/**
 * Element relevance ranking (PERF-07, #174; spec §8 of docs/PERFORMANCE-ARCHITECTURE.md).
 *
 * Picks the elements of a snapshot that are most relevant to the current step, up to a
 * limit, in code and with no model call. It only chooses what the prompt LISTS:
 * - refs are returned unchanged (the same objects), so dispatch validation is unaffected;
 * - hidden, stale and out-of-scope refusals still happen at dispatch, on the controller's
 *   own resolution, not on this list;
 * - an element the snapshot marks hidden is never promoted: it can only fill the list
 *   after every visible element, in document order;
 * - a disabled element gains nothing but its own name match (no role, form, viewport or
 *   "last acted" bonus), so a disabled control that does not match the step is not promoted.
 *
 * Deterministic: same input, same output. Selection is by score with ties broken by
 * document order; the selected elements are returned in document (snapshot) order, so the
 * listing keeps the page's structure and the snapshot's "visible first" order.
 */
import type { ResolvedElement } from '../../shared/types/results';

/** Elements per decision for the Balanced profile (spec §16: Fast 60, Balanced 100, Advanced 150). */
export const DEFAULT_ELEMENT_LIMIT = 100;

export interface RankOptions {
  /** At most this many elements are returned (PERF-15's `maxElementsPerDecision` sets it per task). */
  limit: number;
  /** Refs acted on in this step: kept, with their document-order neighbours, unless hidden. */
  keepRefs?: ReadonlySet<string>;
  /** Extra words that describe the task inputs (for example the names of row values). */
  inputs?: readonly string[];
}

const STOP = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'by', 'from', 'into', 'onto', 'this', 'that', 'these', 'those',
  'it', 'its', 'is', 'are', 'be', 'then', 'than', 'as', 'page', 'named', 'called', 'labelled', 'labeled', 'field', 'value', 'values', 'if', 'all',
  'each', 'any', 'my', 'your', 'their', 'there', 'here', 'up', 'out',
]);

/** Words of a text, lowercased, without stop words; numbers are kept as words ("3" is a word). */
export function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !STOP.has(w) && (w.length > 1 || /\d/.test(w)));
}

const TEXT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
const CHOICE_ROLES = new Set(['combobox', 'listbox', 'option', 'radio', 'menuitemradio']);
const CHECK_ROLES = new Set(['checkbox', 'switch', 'radio', 'menuitemcheckbox']);
const CLICK_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'option', 'checkbox', 'radio', 'switch', 'treeitem']);

type Intent = 'type' | 'choose' | 'check' | 'click' | 'form';

function intents(stepWords: ReadonlySet<string>): Set<Intent> {
  const has = (...ws: string[]) => ws.some((w) => stepWords.has(w));
  const out = new Set<Intent>();
  if (has('type', 'fill', 'enter', 'write', 'input', 'search', 'complete')) out.add('type');
  if (has('select', 'choose', 'pick', 'option', 'dropdown')) out.add('choose');
  if (has('check', 'uncheck', 'tick', 'untick', 'toggle', 'enable', 'disable', 'accept', 'agree')) out.add('check');
  if (has('click', 'press', 'open', 'follow', 'tap', 'submit', 'save', 'send', 'button', 'link', 'next', 'continue')) out.add('click');
  if (has('form', 'fill', 'submit', 'complete', 'register', 'sign', 'login', 'log')) out.add('form');
  return out;
}

function roleFits(e: ResolvedElement, want: ReadonlySet<Intent>): boolean {
  if (want.has('type') && (e.editable || TEXT_ROLES.has(e.role))) return true;
  if (want.has('choose') && (CHOICE_ROLES.has(e.role) || e.tag === 'select')) return true;
  if (want.has('check') && CHECK_ROLES.has(e.role)) return true;
  return want.has('click') && CLICK_ROLES.has(e.role);
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** Relevance of one visible element to the step; 0 when nothing ties it to the step. */
function score(e: ResolvedElement, stepWords: ReadonlySet<string>, stepText: string, want: ReadonlySet<Intent>): number {
  let s = 0;
  const name = words(e.name);
  const other = words([e.text, e.near, e.placeholder, e.value && !e.sensitiveField ? e.value : '', e.type].filter(Boolean).join(' '));
  const role = words(e.role);
  for (const w of new Set(name)) if (stepWords.has(w)) s += 3;
  for (const w of new Set(other)) if (stepWords.has(w) && !name.includes(w)) s += 2;
  for (const w of new Set(role)) if (stepWords.has(w)) s += 1;
  // The whole accessible name (or label text) quoted in the step: "Click Synthetic link 3" names that link, not link 30.
  for (const label of [e.name, e.placeholder, e.text]) {
    const n = label ? norm(label) : '';
    if (n.length >= 2 && words(n).length && new RegExp(`(^|[^\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(stepText)) {
      s += 10;
      break;
    }
  }
  if (e.disabled) return s; // A disabled control is promoted by its own name only.
  if (s > 0 && roleFits(e, want)) s += 2;
  if (want.has('form') && (e.editable || e.inForm)) s += 2; // The form controls of a form step stay together.
  if (s > 0 && e.inViewport) s += 0.5;
  return s;
}

/**
 * The elements to list for a step, at most `opts.limit`, in document order.
 * When the snapshot already fits, it is returned as it is (same order, same prompt).
 */
export function rankElements(els: readonly ResolvedElement[], step: string, opts: RankOptions): ResolvedElement[] {
  const limit = Math.max(0, Math.floor(opts.limit));
  if (els.length <= limit) return [...els];
  if (limit === 0) return [];
  // Drop a leading step key ("[s1] ") so it does not match refs or names.
  const stepText = norm(step.replace(/^\s*\[[^\]]*\]\s*/, ''));
  const stepWords = new Set([...words(stepText), ...(opts.inputs ?? []).flatMap(words)]);
  const want = intents(stepWords);

  // Kept: the elements acted on in this step and their neighbours in document order (visible only).
  const kept = new Set<number>();
  if (opts.keepRefs?.size) {
    els.forEach((e, i) => {
      if (!opts.keepRefs!.has(e.ref)) return;
      for (let j = Math.max(0, i - 2); j <= Math.min(els.length - 1, i + 2); j++) if (els[j]!.visible) kept.add(j);
    });
  }

  // Tiers: kept visible, then scored visible, then other visible, then hidden (never promoted, document order).
  const ranked = els
    .map((e, i) => {
      const hidden = !e.visible;
      const s = hidden ? 0 : score(e, stepWords, stepText, want);
      const tier = hidden ? 3 : kept.has(i) && !(e.disabled && s === 0) ? 0 : s > 0 ? 1 : 2;
      return { i, tier, s };
    })
    .sort((a, b) => a.tier - b.tier || b.s - a.s || a.i - b.i);

  const chosen = ranked.slice(0, limit).map((r) => r.i).sort((a, b) => a - b);
  return chosen.map((i) => els[i]!);
}

/** Refs the history records as acted on in the given step (`[s1] ACTION Click ref=e3 ...`). */
export function actedRefs(history: readonly string[], stepKey: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!stepKey) return out;
  const prefix = `[${stepKey}] ACTION `;
  for (const h of history) {
    if (!h.startsWith(prefix)) continue;
    for (const m of h.slice(prefix.length).matchAll(/\bref=([\w:.-]{1,64})/g)) out.add(m[1]!);
  }
  return out;
}
