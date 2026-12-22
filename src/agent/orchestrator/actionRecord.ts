/**
 * Replayable record of an agent action (M5 phase 5.3, issue #4).
 *
 * When an action succeeds, the orchestrator keeps a copy of it on the task's
 * log so a finished task can be saved as a draft workflow. The copy is made
 * to be stable across page loads and safe to keep:
 *  - snapshot refs are replaced by a described target: the role and the
 *    accessible name of the element the controller actually resolved;
 *  - typed text is never kept (the draft asks for it as a parameter);
 *  - tab ids and timeouts are dropped (workflows act on the run's tab);
 *  - observation-only and tab-switching actions, and point clicks, are not
 *    recorded at all.
 */
import type { BrowserAction, ElementTarget } from '../../shared/types/actions';
import type { ActionResult } from '../../shared/types/results';
import type { RecordedAction } from '../types';

/** Actions that observe, switch tabs or depend on a live screenshot: never part of a saved workflow. */
const NOT_RECORDED: ReadonlySet<BrowserAction['type']> = new Set(['snapshot', 'screenshot', 'listTabs', 'switchTab', 'closeTab', 'clickAt']);

/** Longest role or name kept in a described target (the workflow schema allows 500). */
const MAX_DESCRIPTION = 200;

const clean = (s: string | undefined): string | undefined => {
  const v = s?.replace(/\s+/g, ' ').trim();
  // Text with template braces cannot be stored literally in a workflow; leave it out.
  if (!v || v.includes('{{') || v.includes('}}')) return undefined;
  return v.length > MAX_DESCRIPTION ? v.slice(0, MAX_DESCRIPTION) : v;
};

/** A described target for `target` as resolved in `result`; undefined when it can only be found by its ref. */
export function describeTarget(target: ElementTarget, resolved: ActionResult['target']): ElementTarget | undefined {
  if (resolved) {
    const role = clean(resolved.role);
    const name = clean(resolved.name);
    if (name) return { ...(role && { role }), name };
    // No accessible name: fall back to the label or placeholder the model used, then visible text.
    const text = clean(resolved.text);
    const placeholder = clean(resolved.placeholder);
    if (role && (text || placeholder)) return { role, ...(text ? { text } : { placeholder: placeholder! }) };
  }
  const { ref: _ref, ...rest } = target;
  const described: ElementTarget = {};
  for (const k of ['role', 'name', 'text', 'label', 'placeholder', 'selector'] as const) {
    const v = clean(rest[k]);
    if (v) described[k] = v;
  }
  if (!Object.keys(described).length) return undefined;
  if (rest.exact !== undefined) described.exact = rest.exact;
  if (rest.nth !== undefined) described.nth = rest.nth;
  return described;
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The replayable form of a successful action, or undefined when it should
 * not be part of a saved workflow. `pageUrl` is the page the action ran on.
 */
export function recordAction(action: BrowserAction, result: ActionResult, pageUrl: string | undefined): RecordedAction | undefined {
  if (!result.success || NOT_RECORDED.has(action.type)) return undefined;
  const { tabId: _t, timeoutMs: _o, ...rest } = action as BrowserAction & { tabId?: number; timeoutMs?: number };
  const copy = { ...rest } as BrowserAction;
  const host = hostOf(pageUrl);
  if ('target' in copy && copy.target) {
    const described = describeTarget(copy.target, result.target);
    if (!described) return undefined;
    (copy as { target?: ElementTarget }).target = described;
  }
  let sensitive: true | undefined;
  if (copy.type === 'type') {
    copy.text = '';
    if (result.target?.sensitiveField) sensitive = true;
  }
  return { action: copy, ...(host && { host }), ...(sensitive && { sensitive }) };
}

/**
 * What compiling a table row needs besides the action (PERF-12): which column was typed (its name, never the value;
 * absent when the text is not exactly one value), and the pages before and after. Local to the task record.
 */
export function withRowEvidence(r: RecordedAction, e: { action: BrowserAction; variables: Record<string, unknown>; page?: string | undefined; landed?: string | undefined }): RecordedAction {
  const out: RecordedAction = { ...r, ...(e.page && { page: e.page }), ...(e.landed && { landed: e.landed }) };
  if (e.action.type !== 'type' || !e.action.text.trim()) return out;
  const text = e.action.text.trim();
  const same = Object.entries(e.variables).filter(([k, v]) => !k.startsWith('__') && (typeof v === 'string' || typeof v === 'number') && String(v).trim() === text);
  if (same.length === 1 && same[0]![0] !== 'row_number') out.typed = same[0]![0];
  return out;
}
