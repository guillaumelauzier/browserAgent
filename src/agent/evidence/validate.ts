/**
 * CORE-01 (#337): reads a run record from untrusted JSON (storage, an import) or refuses it with the reasons.
 * Strict: an unknown field or version is an error, so nothing is silently dropped or passed on.
 */
import {
  EVIDENCE_KINDS,
  RUN_KINDS,
  RUN_RECORD_VERSIONS_READ,
  STEP_EFFECTS,
  VERIFICATION_METHODS,
  WORK_STATUSES,
  type EvidenceRecord,
  type RunRecord,
} from '../../shared/types/evidence';
import { missingForVerified, runStatusOf, shownNotDone } from './status';

export type ParsedRun = { ok: true; run: RunRecord } | { ok: false; errors: string[] };

type Check = (v: unknown, at: string, errors: string[]) => void;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const text = (max: number): Check => (v, at, e) => {
  if (typeof v !== 'string' || !v.trim()) e.push(`${at} must be text.`);
  else if (v.length > max) e.push(`${at} is longer than ${max} characters.`);
};
const id: Check = (v, at, e) => {
  if (typeof v !== 'string' || !/^[A-Za-z0-9][\w.:-]{0,127}$/.test(v)) e.push(`${at} must be an id (letters, digits, . _ : -).`);
};
const time: Check = (v, at, e) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) e.push(`${at} must be a time or duration in milliseconds.`);
};
const whole: Check = (v, at, e) => {
  if (!Number.isInteger(v) || (v as number) < 1) e.push(`${at} must be a whole number above 0.`);
};
const flag: Check = (v, at, e) => {
  if (typeof v !== 'boolean') e.push(`${at} must be true or false.`);
};
const oneOf = (values: readonly string[]): Check => (v, at, e) => {
  if (typeof v !== 'string' || !values.includes(v)) e.push(`${at} must be one of ${values.join(', ')}.`);
};
const hash: Check = (v, at, e) => {
  if (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) e.push(`${at} must be a SHA-256 in lower-case hex.`);
};
const list = (item: Check, max: number): Check => (v, at, e) => {
  if (!Array.isArray(v)) e.push(`${at} must be a list.`);
  else if (v.length > max) e.push(`${at} has more than ${max} entries.`);
  else v.forEach((x, i) => item(x, `${at}[${i}]`, e));
};
/** Fields by name; a name ending in "?" is optional. */
const object = (fields: Record<string, Check>): Check => {
  const known = new Map(Object.entries(fields).map(([k, c]) => [k.replace(/\?$/, ''), { check: c, optional: k.endsWith('?') }]));
  return (v, at, e) => {
    if (!isObject(v)) return void e.push(`${at} must be an object.`);
    for (const k of Object.keys(v)) if (!known.has(k)) e.push(`${at}.${k} is not a known field.`);
    for (const [k, f] of known) {
      if (v[k] !== undefined) f.check(v[k], `${at}.${k}`, e);
      else if (!f.optional) e.push(`${at}.${k} is missing.`);
    }
  };
};

const ids = list(id, 500);
const evidence = object({
  evidenceId: id, projectId: id, runId: id, 'stepId?': id, 'attempt?': whole, kind: oneOf(EVIDENCE_KINDS), observedAt: time,
  summary: text(4_000), 'localRef?': text(500), 'sha256?': hash, privacy: oneOf(['private', 'shareable']),
});
const check = object({ checkId: id, required: flag, expected: text(2_000), 'actual?': text(2_000), result: oneOf(['passed', 'failed', 'not_run']), method: oneOf(VERIFICATION_METHODS), evidence: ids });
const attempt = object({
  attempt: whole, startedAt: time, 'endedAt?': time, 'durationMs?': time, 'approvalWaitMs?': time,
  outcome: oneOf(['running', 'done', 'not_performed', 'failed', 'uncertain']), 'errorCode?': text(100), evidence: ids,
});
const step = object({ stepId: id, projectId: id, title: text(500), required: flag, effect: oneOf(STEP_EFFECTS), idempotent: flag, status: oneOf(WORK_STATUSES), attempts: list(attempt, 100), checks: list(check, 200) });
const base = { statementId: id, text: text(4_000) };
const STATEMENTS: Record<string, Check> = {
  observed: object({ ...base, type: text(20), evidence: ids }),
  heuristic: object({ ...base, type: text(20), evidence: ids, rule: id, ruleVersion: text(50) }),
  recommendation: object({ ...base, type: text(20), basedOn: ids }),
};
const statement: Check = (v, at, e) => {
  const c = isObject(v) && typeof v.type === 'string' && Object.hasOwn(STATEMENTS, v.type) ? STATEMENTS[v.type] : undefined;
  if (c) c(v, at, e);
  else e.push(`${at} must be an observed, heuristic or recommendation statement.`);
};
const run = object({
  schemaVersion: whole, runId: id, projectId: id, kind: oneOf(RUN_KINDS), objective: text(4_000),
  environment: object({ build: text(200), 'browser?': text(200), 'os?': text(200), 'locale?': text(50), 'viewport?': object({ width: whole, height: whole }) }),
  'sourceRevision?': text(200), status: oneOf(WORK_STATUSES), createdAt: time, updatedAt: time,
  steps: list(step, 2_000), evidence: list(evidence, 10_000), statements: list(statement, 5_000), 'retainUntil?': time,
});

export function parseRunRecord(raw: unknown): ParsedRun {
  if (!isObject(raw)) return { ok: false, errors: ['The record must be an object.'] };
  if (!RUN_RECORD_VERSIONS_READ.includes(raw.schemaVersion as number)) return { ok: false, errors: [`Record version ${JSON.stringify(raw.schemaVersion)} is not supported (this build reads ${RUN_RECORD_VERSIONS_READ.join(', ')}).`] };
  const errors: string[] = [];
  run(raw, 'run', errors);
  if (!errors.length) errors.push(...inconsistencies(raw as unknown as RunRecord));
  return errors.length ? { ok: false, errors } : { ok: true, run: structuredClone(raw) as unknown as RunRecord };
}

/** What the fields say together: references, one project, and no status beyond what the checks show. */
function inconsistencies(r: RunRecord): string[] {
  const out: string[] = [];
  const unique = (values: string[], what: string) => {
    const seen = new Set<string>();
    for (const v of values) seen.has(v) ? out.push(`${what} "${v}" appears twice.`) : seen.add(v);
    return seen;
  };
  unique(r.evidence.map((e) => e.evidenceId), 'Evidence');
  const stepIds = unique(r.steps.map((s) => s.stepId), 'Step');
  const statementIds = unique(r.statements.map((s) => s.statementId), 'Statement');
  const byId = new Map<string, EvidenceRecord>(r.evidence.map((e) => [e.evidenceId, e]));
  const refs = (list: string[], where: string) => {
    for (const x of list) if (!byId.has(x)) out.push(`${where} refers to evidence "${x}", which is not in the record.`);
  };

  if (r.updatedAt < r.createdAt) out.push('The record was updated before it was created.');
  for (const e of r.evidence) {
    if (e.projectId !== r.projectId) out.push(`Evidence "${e.evidenceId}" belongs to another project.`);
    if (e.runId !== r.runId) out.push(`Evidence "${e.evidenceId}" belongs to another run.`);
    if (e.stepId !== undefined && !stepIds.has(e.stepId)) out.push(`Evidence "${e.evidenceId}" refers to step "${e.stepId}", which is not in the record.`);
  }
  for (const s of r.steps) {
    const at = `Step "${s.stepId}"`;
    if (s.projectId !== r.projectId) out.push(`${at} belongs to another project.`);
    unique(s.checks.map((c) => c.checkId), `${at}: check`);
    s.attempts.forEach((a, i) => {
      if (a.attempt !== i + 1) out.push(`${at}: attempts must be numbered 1, 2, … in order.`);
      if (a.endedAt !== undefined && a.endedAt < a.startedAt) out.push(`${at}: attempt ${a.attempt} ended before it started.`);
      refs(a.evidence, `${at}, attempt ${a.attempt}`);
    });
    for (const c of s.checks) {
      refs(c.evidence, `${at}, check "${c.checkId}"`);
      if (c.result !== 'not_run' && c.actual === undefined) out.push(`${at}: check "${c.checkId}" has a result but not what was found.`);
      if (c.result === 'passed' && !c.evidence.length) out.push(`${at}: check "${c.checkId}" passed without evidence.`);
    }
    if (s.status === 'verified') for (const why of missingForVerified(s, byId)) out.push(`${at} is marked verified, but ${why}.`);
    if (s.attempts.at(-1)?.outcome === 'uncertain' && !(s.status === 'uncertain' || s.status === 'verified' || (s.status === 'failed' && shownNotDone(s, byId)))) out.push(`${at} is marked ${s.status}, but its last action may or may not have happened.`);
  }
  for (const s of r.statements) {
    const at = `Statement "${s.statementId}"`;
    if (s.type === 'recommendation') {
      if (!s.basedOn.length) out.push(`${at} is a recommendation without a reason.`);
      for (const b of s.basedOn) if (!statementIds.has(b) || b === s.statementId) out.push(`${at} is based on "${b}", which is not another statement of the record.`);
    } else {
      if (!s.evidence.length) out.push(`${at} has no evidence.`);
      refs(s.evidence, at);
    }
  }
  const best = runStatusOf(r.steps);
  if (r.status === 'verified' && best !== 'verified') out.push(`The run is marked verified, but its steps only show ${best}.`);
  if (r.status === 'executed' && r.steps.some((s) => s.required) && best !== 'executed' && best !== 'verified') out.push(`The run is marked executed, but its steps only show ${best}.`);
  if (best === 'uncertain' && !['uncertain', 'blocked', 'running'].includes(r.status)) out.push(`The run is marked ${r.status}, but one of its actions may or may not have happened.`);
  return out;
}
