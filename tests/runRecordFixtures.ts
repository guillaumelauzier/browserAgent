/** CORE-01 (#337): one synthetic run record per kind of project work. Fictional names, example domains. */
import type { CheckRecord, EvidenceRecord, RunKind, RunRecord, StepRecord } from '../src/shared/types/evidence';

export const T = 1_800_000_000_000;

export const evidenceOf = (runId: string, projectId: string, evidenceId: string, stepId: string, p: Partial<EvidenceRecord> = {}): EvidenceRecord => ({
  evidenceId, projectId, runId, stepId, attempt: 1, kind: 'page_state', observedAt: T + 200, summary: `Synthetic observation ${evidenceId}`, privacy: 'private', ...p,
});
export const checkOf = (checkId: string, evidence: string[], p: Partial<CheckRecord> = {}): CheckRecord => ({ checkId, required: true, expected: 'Saved', actual: 'Saved', result: 'passed', method: 'page_state', evidence, ...p });
export const stepOf = (projectId: string, stepId: string, p: Partial<StepRecord> = {}): StepRecord => ({
  stepId, projectId, title: `Step ${stepId}`, required: true, effect: 'read', idempotent: true, status: 'verified',
  attempts: [{ attempt: 1, startedAt: T + 100, endedAt: T + 150, durationMs: 50, outcome: 'done', evidence: [] }], checks: [], ...p,
});

function record(kind: RunKind, p: Partial<RunRecord>): RunRecord {
  return {
    schemaVersion: 1, runId: `run-${kind}`, projectId: `project-${kind}`, kind, objective: `Synthetic ${kind} objective`,
    environment: { build: '0.1.0 (abc1234)', browser: 'Chromium 140', os: 'linux', locale: 'en', viewport: { width: 390, height: 844 } },
    sourceRevision: 'fixture-7', status: 'verified', createdAt: T, updatedAt: T + 1_000, steps: [], evidence: [], statements: [], ...p,
  };
}

/** A page audit: a verified finding, a rule's conclusion and the advice that follows. */
export function pageAudit(): RunRecord {
  const [run, project] = ['run-page_audit', 'project-page_audit'];
  return record('page_audit', {
    steps: [stepOf(project, 'open', { checks: [checkOf('shown', ['e1'], { expected: 'The menu button is inside the viewport', actual: 'It is' })] })],
    evidence: [evidenceOf(run, project, 'e1', 'open', { privacy: 'shareable' }), evidenceOf(run, project, 'e2', 'open', { kind: 'screenshot', localRef: 'shots/e2.png', sha256: 'a'.repeat(64) })],
    statements: [
      { statementId: 's1', type: 'observed', text: 'The menu button is 12 px high.', evidence: ['e1'] },
      { statementId: 's2', type: 'heuristic', text: 'The button is hard to tap.', evidence: ['e1'], rule: 'target-size', ruleVersion: '1' },
      { statementId: 's3', type: 'recommendation', text: 'Make the button at least 24 px high.', basedOn: ['s2'] },
      { statementId: 's4', type: 'observed', text: 'PRIVATE-STATEMENT', evidence: ['e2'] },
      { statementId: 's5', type: 'recommendation', text: 'PRIVATE-ADVICE', basedOn: ['s1', 's4'] },
    ],
  });
}

/** A CRM row written to a sheet and read back. */
export function crmRow(): RunRecord {
  const [run, project] = ['run-crm_row', 'project-crm_row'];
  return record('crm_row', {
    steps: [
      stepOf(project, 'write', {
        effect: 'external', idempotent: false,
        attempts: [
          { attempt: 1, startedAt: T + 10, outcome: 'not_performed', errorCode: 'APPROVAL_REJECTED', evidence: [] },
          { attempt: 2, startedAt: T + 100, endedAt: T + 180, durationMs: 80, approvalWaitMs: 30, outcome: 'done', evidence: ['e1'] },
        ],
        checks: [checkOf('readback', ['e1'], { method: 'external_readback', expected: 'PRIVATE-ROW Fictional Person', actual: 'PRIVATE-ROW Fictional Person' })],
      }),
    ],
    evidence: [evidenceOf(run, project, 'e1', 'write', { kind: 'external_receipt', attempt: 2, summary: 'PRIVATE-RECEIPT' })],
    retainUntil: T + 30 * 86_400_000,
  });
}

/** An application whose submission may or may not have arrived. */
export function application(): RunRecord {
  const [run, project] = ['run-application', 'project-application'];
  return record('application', {
    status: 'uncertain',
    steps: [
      stepOf(project, 'fill', { effect: 'local', checks: [checkOf('fields', ['e1'])] }),
      stepOf(project, 'submit', { effect: 'external', idempotent: false, status: 'uncertain', attempts: [{ attempt: 1, startedAt: T + 300, outcome: 'uncertain', errorCode: 'TIMEOUT', evidence: [] }], checks: [checkOf('receipt', [], { result: 'not_run', actual: undefined as never, method: 'network_receipt' })] }),
    ].map((s) => JSON.parse(JSON.stringify(s)) as StepRecord),
    evidence: [evidenceOf(run, project, 'e1', 'fill')],
  });
}

/** A business record: one fact found, another still missing. */
export function businessRecord(): RunRecord {
  const [run, project] = ['run-business_record', 'project-business_record'];
  return record('business_record', {
    status: 'partial',
    steps: [stepOf(project, 'name', { checks: [checkOf('name', ['e1'])] }), stepOf(project, 'registry', { status: 'blocked', attempts: [{ attempt: 1, startedAt: T + 300, outcome: 'not_performed', errorCode: 'PERMISSION_REQUIRED', evidence: [] }], checks: [] })],
    evidence: [evidenceOf(run, project, 'e1', 'name', { kind: 'document' })],
    statements: [{ statementId: 's1', type: 'observed', text: 'The site names Example Works Ltd.', evidence: ['e1'] }],
  });
}

export const ALL_RUNS: Record<string, () => RunRecord> = { page_audit: pageAudit, crm_row: crmRow, application, business_record: businessRecord };
