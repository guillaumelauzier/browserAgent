import type { InspectPageAction } from '../shared/types/actions';
import type { PageInspection } from '../shared/types/results';
import type { PagePart, Plan, TaskEvidence, TaskRecord, TaskReport, TaskScope, TaskSpec } from './types';
import { formatFastPathAnswer } from './readOnly';
import { hostOf } from './scope';

/**
 * Page-read tasks (#144): the current tab is read directly and the answer is
 * built from what was read. The model never chooses actions for them, so it
 * cannot click, navigate, explore or ask about page elements.
 */

/** Parts that the browser's own tab record answers, with no access to the page. */
const TAB_PARTS: readonly PagePart[] = ['title', 'url'];

/** Whether the request is answered from the tab record alone (title, address). */
export function tabInfoOnly(scope: TaskScope): boolean {
  return scope.answer === 'format' && !!scope.parts?.length && scope.parts.every((p) => TAB_PARTS.includes(p));
}

/** The single read of a page-read task. */
export function pageReadAction(scope: TaskScope): InspectPageAction {
  if (tabInfoOnly(scope)) return { type: 'inspectPage', include: [] };
  const named = (scope.parts ?? []).filter((p): p is Exclude<PagePart, 'title' | 'url'> => !TAB_PARTS.includes(p));
  if (scope.answer === 'format') {
    return { type: 'inspectPage', include: named, ...(named.includes('links') && { maxLinks: 100 }), ...(named.includes('text') && { maxTextLength: 6_000 }) };
  }
  // A question or summary about "this page": its main content, not the navigation around it; links only when asked.
  const include: InspectPageAction['include'] = ['meta', 'headings', 'text', ...(named.includes('links') ? (['links'] as const) : [])];
  return { type: 'inspectPage', include, maxTextLength: 6_000, ...(named.includes('links') && { maxLinks: 60 }), mainOnly: !named.includes('links') };
}

const PART_LABEL: Record<PagePart, string> = { title: 'title', url: 'address', headings: 'headings', links: 'links', meta: 'metadata', text: 'visible text' };

export function describeRead(scope: TaskScope): string {
  if (tabInfoOnly(scope)) return `Read the ${scope.parts!.map((p) => PART_LABEL[p]).join(' and ')} of the current tab from the browser (read-only)`;
  if (scope.answer === 'format') return `Read the ${scope.parts!.map((p) => PART_LABEL[p]).join(', ')} of the current page (read-only)`;
  return 'Read the current page (main content) and answer from it (read-only)';
}

export function pageReadSpec(instruction: string): TaskSpec {
  return {
    goal: instruction.trim(),
    inputs: {},
    constraints: ['Read-only: only the current tab is read; nothing is clicked, typed, submitted or navigated.'],
    successCriteria: ['The requested information is reported from a read of the page the task started on.'],
    readOnly: true,
  };
}

export function pageReadPlan(scope: TaskScope): Plan {
  return { steps: [{ id: 's1', kind: 'subgoal', description: describeRead(scope), idempotent: true, direct: pageReadAction(scope) }], revision: 1 };
}

/** The parts a read covers: the tab record gives title and address; an inspection also what it included. */
export function partsCovered(evidence: readonly TaskEvidence[]): Set<PagePart> {
  const out = new Set<PagePart>();
  for (const e of evidence) if (e.sameDocument) for (const p of e.parts) out.add(p);
  return out;
}

/** The answer of a page read that names its parts, formatted from the read (no model). */
export function formatPageRead(scope: TaskScope, p: PageInspection): string {
  const parts = scope.parts ?? [];
  const lines: string[] = [];
  if (parts.includes('title')) lines.push(`Title: ${p.title || '(the page has no title)'}`);
  if (parts.includes('url')) lines.push(`Address: ${p.url}`);
  const sections = (['headings', 'links', 'meta', 'text'] as const).filter((k) => parts.includes(k));
  if (!lines.length && sections.length) lines.push(`Page: ${p.title || '(untitled)'}`);
  const body = sections.map((k) => formatFastPathAnswer(k, p).split('\n').slice(2).join('\n').trim()).filter(Boolean);
  return [lines.join('\n'), ...body].filter(Boolean).join('\n\n');
}

/** Element references and agent-internal wording never reach the user (#144). */
const REF = /\b(?:ref\s*=\s*)?(?:f\d+:)?e\d+\b/gi;
const URL_RE = /\bhttps?:\/\/[^\s"'<>)\]]+/gi;
export function userFacingText(text: string): string {
  return text
    .replace(/\s*Take a new snapshot\.?/gi, '')
    .replace(REF, 'an element')
    .replace(/\(\s*"?an element"?\s*\)/g, '')
    .replace(URL_RE, (u) => hostOf(u))
    .replace(/\b(call|use)\s+(ask_user|give_up|step_done|inspect_page|extract_text|delegate_task)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Whether a text mentions an element reference (a question the user could not answer). */
export const mentionsRef = (text: string): boolean => /\b(?:f\d+:)?e\d+\b|\bref(erence)?s?\b|\belement id\b/i.test(text);

/**
 * The final report, computed from the task's records (#144): what was executed
 * and verified, whether everything stayed in scope, and whether the requested
 * result is backed by evidence. The model's own words are never the source.
 */
export function computeReport(task: TaskRecord, now: number): TaskReport {
  const refused = task.log.filter((e) => e.kind === 'result' && e.text.startsWith('REFUSED')).length;
  const blocked = (task.safety ?? []).filter((s) => s.kind !== 'document_changed');
  const changed = (task.safety ?? []).some((s) => s.kind === 'document_changed');
  const scope = task.scope;
  let objective: TaskReport['objective'];
  if (scope?.mode === 'page_read') {
    const covered = partsCovered(task.evidence ?? []);
    const want = scope.answer === 'format' ? scope.parts ?? [] : [];
    const missing = want.filter((p) => !covered.has(p));
    const read = (task.evidence ?? []).some((e) => e.sameDocument);
    if (!read || missing.length) objective = { status: 'not_met', detail: !read ? 'The page was not read.' : `Not read: ${missing.map((p) => PART_LABEL[p]).join(', ')}.` };
    else if (scope.answer === 'format') objective = { status: 'met', detail: `Read from the ${tabInfoOnly(scope) ? "browser's tab record" : 'page'} the task started on.` };
    else objective = { status: 'unverified', detail: 'The page was read (verified); the answer was written by the model from that read.' };
  } else {
    objective = { status: 'unverified', detail: 'Reported by the model; the action results above are what was verified.' };
  }
  const identity: TaskReport['identity'] = changed ? 'changed' : (task.evidence ?? []).length ? 'same_document' : 'not_checked';
  return {
    objective,
    actions: { executed: task.stats.actions, verified: task.stats.verified, failed: task.stats.failed, refused },
    authorization: blocked.length
      ? { status: 'violation', scope: scope?.mode ?? 'unknown', detail: blocked.map((b) => b.detail).join(' ') }
      : { status: 'within_scope', scope: scope?.mode ?? 'unknown', detail: scope?.mode === 'page_read' ? 'Only the starting tab was read; nothing was changed or navigated.' : scope?.mode === 'read' ? 'Only read-only actions were executed.' : 'Actions stayed within the approvals and the security policy.' },
    identity,
    modelCalls: task.stats.modelCalls,
    durationMs: Math.max(0, (task.activeMs ?? 0) || now - task.createdAt),
  };
}
