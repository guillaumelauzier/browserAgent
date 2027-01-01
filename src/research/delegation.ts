import type { Delegation } from './types';

/**
 * Parses the coordinator's reply into a Delegation.
 *
 * The reply is untrusted model output. Only this JSON shape is used:
 *
 *   { "assignments": [{ "session": "<name or id>", "prompt": "<text>" }],
 *     "done": false, "report": "<markdown, when done>" }
 *
 * Nothing else in the reply is acted on: no URL is opened, no code is run,
 * no other instruction is followed. Values are never truncated or rewritten;
 * an unusable part is dropped with a warning, or the whole reply is rejected.
 */

export interface DelegationTarget {
  id: string;
  name: string;
}

export interface DelegationLimits {
  maxAssignments: number;
  maxPerSession: number;
  maxPromptChars: number;
  maxReportChars: number;
  maxReplyChars: number;
}

export const DEFAULT_DELEGATION_LIMITS: DelegationLimits = {
  maxAssignments: 10,
  maxPerSession: 3,
  maxPromptChars: 20_000,
  maxReportChars: 200_000,
  maxReplyChars: 1_000_000,
};

export type DelegationResult = { ok: true; delegation: Delegation } | { ok: false; error: string; warnings: string[] };

const KNOWN_KEYS = new Set(['assignments', 'done', 'report']);
const ASSIGNMENT_KEYS = new Set(['session', 'prompt']);

/** Removes control characters other than tab and newline (they have no place in a prompt). */
export function clean(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
}

/** Returns each top-level balanced {...} substring, skipping braces inside JSON strings. */
function balancedObjects(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"' && depth > 0) inString = true;
    else if (c === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (c === '}' && depth > 0) {
      depth--;
      if (depth === 0) out.push(text.slice(start, i + 1));
    }
  }
  return out;
}

function tryParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const looksLikeDelegation = (v: unknown) => isRecord(v) && ('assignments' in v || 'done' in v);

/**
 * JSON objects in a model reply that `accept` recognises: the whole reply, else
 * fenced code blocks, else bare balanced objects. Shared with the research loop
 * (Milestone 7), whose coordinator speaks a different schema.
 */
export function jsonCandidates(reply: string, accept: (v: unknown) => boolean, includeBare = false): Record<string, unknown>[] {
  const whole = tryParse(reply);
  if (accept(whole)) return [whole as Record<string, unknown>];
  const fenced = [...reply.matchAll(/```(?:json|JSON)?[ \t]*\n([\s\S]*?)```/g)].map((m) => tryParse(m[1]!.trim())).filter(accept);
  if (!includeBare && fenced.length) return fenced as Record<string, unknown>[];
  // Strict readers check both forms so a bare object cannot contradict a
  // fenced object without being noticed. They deduplicate equivalent claims.
  return [...fenced, ...balancedObjects(reply).map(tryParse).filter(accept)] as Record<string, unknown>[];
}

/**
 * Finds the one delegation object in the reply: the whole reply, else fenced
 * code blocks, else bare objects in the text. More than one candidate is
 * ambiguous and rejected, so the user decides rather than the parser guessing.
 */
function locate(reply: string): { value: Record<string, unknown> } | { error: string } {
  const candidates = jsonCandidates(reply, looksLikeDelegation);
  if (candidates.length === 1) return { value: candidates[0]! };
  if (candidates.length > 1) return { error: `The coordinator's reply contains ${candidates.length} delegation objects; expected exactly one.` };
  return { error: 'The coordinator\'s reply contains no delegation JSON ({"assignments": [...], "done": ...}).' };
}

function resolveSession(ref: string, targets: DelegationTarget[]): DelegationTarget | undefined {
  const r = ref.trim();
  return targets.find((t) => t.id === r) ?? targets.find((t) => t.name.toLowerCase() === r.toLowerCase());
}

/**
 * @param researchers the project's enabled researcher sessions: the only valid targets.
 */
export function parseDelegation(reply: string, researchers: DelegationTarget[], limits: DelegationLimits = DEFAULT_DELEGATION_LIMITS): DelegationResult {
  const warnings: string[] = [];
  const fail = (error: string): DelegationResult => ({ ok: false, error, warnings });

  if (typeof reply !== 'string' || !reply.trim()) return fail('The coordinator sent an empty reply.');
  if (reply.length > limits.maxReplyChars) return fail(`The coordinator's reply is longer than ${limits.maxReplyChars} characters.`);

  const found = locate(reply.trim());
  if ('error' in found) return fail(found.error);
  const obj = found.value;

  const extra = Object.keys(obj).filter((k) => !KNOWN_KEYS.has(k));
  if (extra.length) warnings.push(`Ignored unknown field(s): ${extra.slice(0, 5).join(', ')}.`);

  if (obj.done !== undefined && typeof obj.done !== 'boolean') return fail('"done" must be true or false.');
  const done = obj.done === true;

  let report: string | undefined;
  if (obj.report !== undefined && obj.report !== null) {
    if (typeof obj.report !== 'string') return fail('"report" must be text.');
    report = clean(obj.report);
    if (report.length > limits.maxReportChars) return fail(`The report is longer than ${limits.maxReportChars} characters.`);
    if (!report) report = undefined;
  }

  const rawAssignments = obj.assignments ?? [];
  if (!Array.isArray(rawAssignments)) return fail('"assignments" must be a list.');
  if (done && rawAssignments.length) return fail('The coordinator marked the research done but also gave new assignments.');
  if (done && !report) return fail('The coordinator marked the research done without a report.');

  const assignments: Delegation['assignments'] = [];
  const perSession = new Map<string, number>();
  const seen = new Set<string>();
  rawAssignments.forEach((a, i) => {
    const n = i + 1;
    if (!isRecord(a)) return void warnings.push(`Assignment ${n} is not an object.`);
    const unknown = Object.keys(a).filter((k) => !ASSIGNMENT_KEYS.has(k));
    if (unknown.length) warnings.push(`Assignment ${n}: ignored field(s) ${unknown.slice(0, 5).join(', ')}.`);
    if (typeof a.session !== 'string' || !a.session.trim()) return void warnings.push(`Assignment ${n} names no session.`);
    if (typeof a.prompt !== 'string') return void warnings.push(`Assignment ${n} has no prompt.`);
    const target = resolveSession(a.session, researchers);
    if (!target) return void warnings.push(`Assignment ${n}: "${a.session.slice(0, 60)}" is not a researcher in this project.`);
    const prompt = clean(a.prompt);
    if (!prompt) return void warnings.push(`Assignment ${n} (${target.name}) has an empty prompt.`);
    if (prompt.length > limits.maxPromptChars) return void warnings.push(`Assignment ${n} (${target.name}) is longer than ${limits.maxPromptChars} characters and was not used.`);
    const key = `${target.id}\u0000${prompt}`;
    if (seen.has(key)) return void warnings.push(`Assignment ${n} repeats an earlier one for ${target.name}.`);
    if ((perSession.get(target.id) ?? 0) >= limits.maxPerSession) return void warnings.push(`Assignment ${n}: more than ${limits.maxPerSession} for ${target.name}; not used.`);
    if (assignments.length >= limits.maxAssignments) return void warnings.push(`Assignment ${n}: more than ${limits.maxAssignments} assignments in one round; not used.`);
    seen.add(key);
    perSession.set(target.id, (perSession.get(target.id) ?? 0) + 1);
    assignments.push({ sessionId: target.id, prompt });
  });

  if (!done && !assignments.length) return fail(rawAssignments.length ? 'None of the coordinator\'s assignments could be used.' : 'The coordinator gave no assignments and did not mark the research done.');
  return { ok: true, delegation: { assignments, done, ...(report !== undefined && { report }), warnings } };
}
