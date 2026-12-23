/** CORE-01 (#337): run, evidence and verified-outcome contracts. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exportRun } from '../../src/agent/evidence/exportRun';
import { attemptFromResult, runFromTask } from '../../src/agent/evidence/fromResults';
import { moveStep, NEXT_STATUSES, runStatusOf } from '../../src/agent/evidence/status';
import { parseRunRecord } from '../../src/agent/evidence/validate';
import type { TaskRecord } from '../../src/agent/types';
import { WORK_STATUSES, type EvidenceRecord, type RunRecord, type WorkStatus } from '../../src/shared/types/evidence';
import type { ActionResult } from '../../src/shared/types/results';
import { ALL_RUNS, application, businessRecord, checkOf, crmRow, evidenceOf, pageAudit, stepOf, T } from '../runRecordFixtures';

const errors = (r: unknown): string => {
  const p = parseRunRecord(r);
  return p.ok ? 'accepted' : p.errors.join('\n');
};
const changed = (make: () => RunRecord, edit: (r: any) => void): RunRecord => {
  const r = make();
  edit(r);
  return r;
};

describe('run records', () => {
  it.each(Object.entries(ALL_RUNS))('%s survives a round trip through JSON unchanged', (_kind, make) => {
    const p = parseRunRecord(JSON.parse(JSON.stringify(make())));
    expect(p).toEqual({ ok: true, run: make() });
  });

  it.each<[string, () => RunRecord, (r: any) => void, RegExp]>([
    ['a newer version', pageAudit, (r) => (r.schemaVersion = 2), /version 2 is not supported/],
    ['no version', pageAudit, (r) => delete r.schemaVersion, /not supported/],
    ['an unknown field', pageAudit, (r) => (r.steps[0].password = 'x'), /steps\[0\]\.password is not a known field/],
    ['an unknown statement type', pageAudit, (r) => (r.statements[0].type = 'constructor'), /must be an observed/],
    ['evidence that is not there', pageAudit, (r) => (r.statements[0].evidence = ['nope']), /"nope", which is not in the record/],
    ['evidence for a step that is not there', pageAudit, (r) => (r.evidence[1].stepId = 'nope'), /refers to step "nope"/],
    ['evidence of another project', pageAudit, (r) => (r.evidence[1].projectId = 'other'), /belongs to another project/],
    ['a step of another project', crmRow, (r) => (r.steps[0].projectId = 'other'), /belongs to another project/],
    ['evidence of another run', crmRow, (r) => (r.evidence[0].runId = 'other'), /belongs to another run/],
    ['two pieces of evidence with one id', pageAudit, (r) => (r.evidence[1].evidenceId = 'e1'), /appears twice/],
    ['verified without a required check', crmRow, (r) => (r.steps[0].checks[0].required = false), /no required check/],
    ['verified with a check that was not run', crmRow, (r) => (r.steps[0].checks[0].result = 'not_run'), /was not run/],
    ['verified with a failed check', crmRow, (r) => (r.steps[0].checks[0].result = 'failed'), /failed/],
    ['a passed check without evidence', crmRow, (r) => (r.steps[0].checks[0].evidence = []), /passed without evidence/],
    ['verified by evidence from before the last attempt', crmRow, (r) => (r.evidence[0].observedAt = T + 50), /no evidence from after the last attempt/],
    ['verified by a model’s judgement', crmRow, (r) => (r.steps[0].checks[0].method = 'model_judgement'), /model’s judgement/],
    ['a verified run with a blocked step', businessRecord, (r) => (r.status = 'verified'), /only show blocked/],
    ['a cancelled run that may have submitted', application, (r) => (r.status = 'cancelled'), /may or may not have happened/],
    ['an uncertain action marked failed without looking', application, (r) => ((r.steps[1].status = 'failed'), (r.status = 'failed')), /may or may not have happened/],
    ['a recommendation without a reason', pageAudit, (r) => (r.statements[2].basedOn = []), /without a reason/],
    ['a heuristic without its rule', pageAudit, (r) => delete r.statements[1].rule, /rule is missing/],
  ])('refuses %s', (_name, make, edit, why) => {
    expect(errors(changed(make, edit))).toMatch(why);
  });

  it('refuses what is not a record at all', () => {
    for (const x of [null, [], 'x', 1, { schemaVersion: 1 }]) expect(parseRunRecord(x).ok).toBe(false);
  });
});

describe('status rules', () => {
  /** Written out by hand from the issue, not read from the table under test. */
  const ALLOWED: Record<WorkStatus, string> = {
    queued: 'running blocked cancelled',
    running: 'blocked executed partial failed cancelled verified uncertain',
    blocked: 'running failed partial cancelled',
    executed: 'verified partial failed running',
    partial: 'running blocked cancelled',
    failed: 'running cancelled',
    uncertain: 'verified failed',
    cancelled: '',
    verified: '',
  };
  it('covers every status pair', () => {
    for (const from of WORK_STATUSES) for (const to of WORK_STATUSES) expect(`${from}>${to} ${NEXT_STATUSES[from].includes(to)}`).toBe(`${from}>${to} ${ALLOWED[from].split(' ').includes(to)}`);
  });

  const map = (...e: EvidenceRecord[]) => new Map(e.map((x) => [x.evidenceId, x]));
  const ev = (p: Partial<EvidenceRecord> = {}) => evidenceOf('r', 'p', 'e1', 'send', p);
  const sent = (p = {}) => stepOf('p', 'send', { effect: 'external', idempotent: false, status: 'uncertain', attempts: [{ attempt: 1, startedAt: T + 100, outcome: 'uncertain', evidence: [] }], checks: [checkOf('receipt', ['e1'])], ...p });
  const why = (r: ReturnType<typeof moveStep>) => (r.ok ? 'moved' : r.reason);

  it('having run is not having verified', () => {
    const ran = sent({ status: 'running', attempts: [{ attempt: 1, startedAt: T + 100, outcome: 'done', evidence: [] }], checks: [checkOf('receipt', [], { result: 'not_run' })] });
    expect(why(moveStep(ran, 'executed', map()))).toBe('moved');
    expect(why(moveStep(ran, 'verified', map()))).toMatch(/was not run/);
    expect(why(moveStep({ ...ran, checks: [] }, 'verified', map()))).toMatch(/no required check/);
  });

  it('an uncertain external action is never repeated, only settled by later evidence', () => {
    expect(why(moveStep(sent(), 'running', map(ev())))).toMatch(/cannot become running/);
    expect(why(moveStep(sent(), 'verified', map(ev({ observedAt: T })))).toString()).toMatch(/after the last attempt/);
    expect(why(moveStep(sent(), 'verified', map(ev({ stepId: 'other' }))))).toMatch(/after the last attempt/);
    expect(why(moveStep(sent(), 'verified', map(ev())))).toBe('moved');
    expect(why(moveStep(sent(), 'failed', map(ev())))).toMatch(/settled only by evidence/);
    expect(why(moveStep(sent({ checks: [checkOf('receipt', ['e1'], { result: 'failed', actual: 'No receipt' })] }), 'failed', map(ev())))).toBe('moved');
  });

  it('another attempt at an unrepeatable step needs proof that the last one did not happen', () => {
    const after = (outcome: 'not_performed' | 'failed' | 'done') => sent({ status: 'failed', attempts: [{ attempt: 1, startedAt: T, outcome, evidence: [] }] });
    expect(why(moveStep(after('not_performed'), 'running', map()))).toBe('moved');
    expect(why(moveStep(after('failed'), 'running', map()))).toMatch(/not safe to repeat/);
    expect(why(moveStep({ ...after('failed'), idempotent: true }, 'running', map()))).toBe('moved');
  });

  it('a run never claims more than its steps', () => {
    const of = (...s: WorkStatus[]) => runStatusOf(s.map((status) => ({ status, required: true })));
    expect(of()).toBe('queued');
    expect(of('verified', 'verified')).toBe('verified');
    expect(of('verified', 'executed')).toBe('executed');
    expect(of('verified', 'failed')).toBe('partial');
    expect(of('verified', 'uncertain', 'failed')).toBe('uncertain');
    expect(of('verified', 'blocked')).toBe('blocked');
    expect(of('failed', 'cancelled')).toBe('failed');
    expect(runStatusOf([{ status: 'verified', required: false }])).not.toBe('verified');
    expect(runStatusOf([{ status: 'verified', required: true }, { status: 'uncertain', required: false }])).toBe('uncertain');
  });
});

describe('from existing results', () => {
  const click = { type: 'click', target: { role: 'button', name: 'Send' } } as const;
  const result = (p: Partial<ActionResult>): ActionResult => ({ success: true, action: click, verification: { status: 'verified', evidence: ['dialog opened'] }, timestamp: T, durationMs: 40, ...p });
  const ctx = { runId: 'r', projectId: 'p', stepId: 'send', attempt: 1, evidenceId: 'e1' };
  const fail = (code: string) => result({ success: false, verification: { status: 'not_applicable', evidence: [] }, error: { code: code as never, message: 'x', retryable: false } });

  it.each<[string, ActionResult, string]>([
    ['verified click', result({}), 'done'],
    ['click with no visible change', result({ verification: { status: 'no_observable_change', evidence: [] } }), 'uncertain'],
    ['click that timed out', fail('TIMEOUT'), 'uncertain'],
    ['rejected approval', fail('APPROVAL_REJECTED'), 'not_performed'],
    ['missing button', fail('TARGET_NOT_FOUND'), 'not_performed'],
    ['read', result({ action: { type: 'extractText' }, verification: { status: 'not_applicable', evidence: [] } }), 'done'],
    ['navigation that failed', { ...fail('NAVIGATION_FAILED'), action: { type: 'navigate', url: 'https://example.test/' } }, 'failed'],
  ])('%s', (_n, r, outcome) => {
    expect(attemptFromResult(r, ctx).attempt).toMatchObject({ outcome, startedAt: T, endedAt: T + 40, durationMs: 40 });
  });

  it('keeps typed text out, and marks page evidence private', () => {
    const a = attemptFromResult(result({ action: { type: 'type', target: { name: 'Email' }, text: 'SECRET-TYPED' }, target: { value: 'SECRET-VALUE' } as never }), ctx);
    expect(JSON.stringify(a)).not.toMatch(/SECRET/);
    expect(a.evidence.privacy).toBe('private');
  });

  const old = (p: Partial<TaskRecord>, ...log: [string, boolean, string, string?][]): TaskRecord =>
    ({
      id: 'task_1', instruction: 'Send the form', status: 'completed', completed: [], variables: { secret: 'SECRET-VAR' }, createdAt: T, updatedAt: T + 100,
      log: [{ at: T, kind: 'thought', text: 'SECRET-THOUGHT' }, ...log.map(([actionType, success, verification, errorCode]) => ({ at: T + 10, kind: 'result', text: 'SECRET-TEXT', actionType, outcome: { success, verification, ...(errorCode && { errorCode }) } }))],
      ...p,
    }) as unknown as TaskRecord;

  it('older task history is readable, and is never better than executed', () => {
    const r = runFromTask(old({}, ['navigate', true, 'verified'], ['click', false, 'not_applicable', 'TARGET_NOT_FOUND'], ['click', true, 'verified']), 'p', '0.1.0');
    expect(errors(r)).toBe('accepted');
    expect(r.status).toBe('executed');
    expect(r.steps.map((s) => s.status)).toEqual(['executed', 'failed', 'executed']);
    expect(JSON.stringify(r)).not.toMatch(/SECRET/);
  });

  it.each<[string, TaskRecord, WorkStatus]>([
    ['a completed task with an unconfirmed click', old({}, ['click', true, 'no_observable_change']), 'uncertain'],
    ['a stopped task interrupted in a click', old({ status: 'stopped', inFlight: { stepKey: 's1', action: click, idempotent: false, startedAt: T + 5, summary: '' } as never }), 'uncertain'],
    ['a stopped task', old({ status: 'stopped' }, ['navigate', true, 'verified']), 'cancelled'],
    ['a paused task', old({ status: 'paused' }, ['navigate', true, 'verified']), 'blocked'],
    ['a completed task that recorded no action', old({}), 'executed'],
    ['a task blocked for safety', old({ status: 'safety_violation' }), 'failed'],
  ])('%s', (_n, t, status) => {
    const r = runFromTask(t, 'p', '0.1.0');
    expect(errors(r)).toBe('accepted');
    expect(r.status).toBe(status);
  });
});

describe('export', () => {
  it('a page audit shares only statements whose evidence is all shareable', () => {
    const x = exportRun(pageAudit());
    expect(x.report?.statements.map((s) => s.type)).toEqual(['observed', 'heuristic', 'recommendation']);
    expect(x.report?.withheld).toBe(2);
    const json = JSON.stringify(x);
    for (const secret of ['PRIVATE', 'run-page_audit', 'project-page_audit', 'objective', 'shots/', 'inside the viewport', 'fixture-7']) expect(json).not.toContain(secret);
  });

  it('records about people, applications and companies share counts only', () => {
    for (const make of [crmRow, application, businessRecord]) {
      const x = exportRun(make());
      expect(x.report).toBeUndefined();
      expect(JSON.stringify(x)).not.toMatch(/PRIVATE|Fictional|Example Works|project-|run-crm|run-app|run-bus/);
    }
    expect(exportRun(application())).toMatchObject({ status: 'uncertain', steps: { verified: 1, uncertain: 1 }, checks: { passed: 1, not_run: 1 } });
  });

  it('advice that goes in a circle is not shared', () => {
    const r = changed(pageAudit, (x) => ((x.statements[2].basedOn = ['s5']), (x.statements[4].basedOn = ['s3'])));
    expect(exportRun(r).report?.statements.map((s) => s.type)).toEqual(['observed', 'heuristic']);
  });
});

it('the contracts import no UI, provider, storage or browser code', () => {
  const root = join(__dirname, '../..');
  expect(readFileSync(join(root, 'src/shared/types/evidence.ts'), 'utf8')).not.toMatch(/^import/m);
  for (const f of readdirSync(join(root, 'src/agent/evidence'))) {
    const src = readFileSync(join(root, 'src/agent/evidence', f), 'utf8');
    expect(src, f).not.toMatch(/from '[^']*(\/ui\/|providers|storage|background|browser\/)|\bchrome\./);
  }
});
