/**
 * Sanitized, dated evidence records for real-service smoke runs (#5), and
 * the redaction check every record must pass before it is written.
 *
 * A record holds aliases, kinds, HTTP statuses, counts and OAuth scope
 * names: never credentials, prompts, answers, URLs, e-mail addresses or
 * Drive/conversation identifiers. Records that fail the check are reduced
 * to a BLOCKED stub instead of being written with the leak.
 */
import { scrubSecrets } from '../../security/credentials';
import type { DispatchOutcome } from '../types';
import type { ProviderErrorKind } from './providerErrors';
import type { SmokeAccount, SmokeCapability, SmokeExpectation, SmokeProvider } from './smokeMatrix';

export const EVIDENCE_SCHEMA = 'bia.real-service-smoke/v1' as const;

export type SmokeResult = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_RUN';
export type SmokeInterface = 'openai-compatible-api' | 'google-oauth-tokeninfo' | 'google-drive-v3';

export interface SmokeObservation {
  kind?: ProviderErrorKind | 'success';
  httpStatus?: number;
  /** Provider machine error code (safe token only). */
  code?: string;
  dispatchStatus?: DispatchOutcome['status'];
  citationCount?: number;
  grantedScopes?: string[];
  missingScopes?: string[];
  excessScopes?: string[];
  latencyMs?: number;
}

export interface SmokeEvidence {
  schema: typeof EVIDENCE_SCHEMA;
  caseId: string;
  provider: SmokeProvider;
  account: SmokeAccount;
  capability: SmokeCapability;
  interface: SmokeInterface;
  /** UTC day of the run, YYYY-MM-DD. */
  date: string;
  /** Commit under test: hex SHA, or `unknown`. */
  candidateSha: string;
  expected: SmokeExpectation;
  observed: SmokeObservation;
  result: SmokeResult;
  notes: string[];
}

const SHA = /^([0-9a-f]{7,40}|unknown)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** OAuth scope names are URLs and are allowed, but only as Google auth scopes. */
const SCOPE_URL = /^https:\/\/www\.googleapis\.com\/auth\/[a-z0-9._-]+$/;
const URL_ANY = /\b(?:https?|wss?|file|chrome-extension):\/\/[^\s"']+/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
/** Opaque identifiers (Drive file IDs, conversation IDs, raw keys): long unbroken tokens mixing case and digits. */
const OPAQUE_RUN = /[A-Za-z0-9_-]{20,}/g;
const hasOpaqueId = (v: string) => (v.match(OPAQUE_RUN) ?? []).some((t) => (/[A-Z]/.test(t) && /[0-9]/.test(t)) || (t.length >= 32 && (t.match(/[0-9]/g) ?? []).length >= 8));
const MAX_NOTE = 200;
const MAX_NOTES = 10;

/**
 * Leaks in a record: the given secrets verbatim, token-shaped strings, URLs
 * (other than OAuth scope names in scope fields), e-mail addresses and
 * opaque identifiers. Empty when the record is safe to write.
 */
export function redactionFindings(record: unknown, secrets: readonly (string | undefined)[] = []): string[] {
  const findings: string[] = [];
  const visit = (v: unknown, path: string, key: string | undefined) => {
    if (typeof v === 'string') {
      if (key === 'candidateSha') {
        if (!SHA.test(v)) findings.push(`${path}: not a hex commit SHA`);
        return;
      }
      if (secrets.some((s) => s && s.length >= 4 && v.includes(s))) findings.push(`${path}: contains a credential`);
      else if (scrubSecrets(v) !== v) findings.push(`${path}: contains a token-shaped string`);
      const scopeField = path.includes('Scopes[');
      if (scopeField ? !SCOPE_URL.test(v) && URL_ANY.test(v) : URL_ANY.test(v)) findings.push(`${path}: contains a URL`);
      if (EMAIL.test(v)) findings.push(`${path}: contains an e-mail address`);
      if (!scopeField && hasOpaqueId(v)) findings.push(`${path}: contains an opaque identifier`);
      return;
    }
    if (Array.isArray(v)) v.forEach((x, i) => visit(x, `${path}[${i}]`, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) visit(x, path ? `${path}.${k}` : k, k);
  };
  visit(record, '', undefined);
  return findings;
}

/** Problems with the record's shape (independent of redaction). */
export function evidenceShapeErrors(r: SmokeEvidence): string[] {
  const e: string[] = [];
  if (r.schema !== EVIDENCE_SCHEMA) e.push('schema');
  if (!DATE.test(r.date)) e.push('date must be YYYY-MM-DD');
  if (!SHA.test(r.candidateSha)) e.push('candidateSha must be a hex SHA or "unknown"');
  if (r.notes.length > MAX_NOTES || r.notes.some((n) => n.length > MAX_NOTE)) e.push('notes too long');
  return e;
}

export interface EvidenceDraft extends Omit<SmokeEvidence, 'schema' | 'date' | 'notes' | 'candidateSha'> {
  at: number;
  candidateSha?: string;
  notes?: string[];
}

/**
 * Builds the dated record, scrubbing notes, and runs the redaction check.
 * A record that still leaks is replaced by a BLOCKED stub that keeps only
 * the case identity, so the leak is never written.
 */
export function buildEvidence(d: EvidenceDraft, secrets: readonly (string | undefined)[] = []): { record: SmokeEvidence; findings: string[] } {
  const sha = d.candidateSha?.trim().toLowerCase();
  const base = {
    schema: EVIDENCE_SCHEMA,
    caseId: d.caseId,
    provider: d.provider,
    account: d.account,
    capability: d.capability,
    interface: d.interface,
    date: new Date(d.at).toISOString().slice(0, 10),
    candidateSha: sha && SHA.test(sha) ? sha : 'unknown',
    expected: d.expected,
  };
  const notes = (d.notes ?? []).slice(0, MAX_NOTES).map((n) => scrubSecrets(n, secrets).slice(0, MAX_NOTE));
  const record: SmokeEvidence = { ...base, observed: d.observed, result: d.result, notes };
  const findings = redactionFindings(record, secrets);
  if (!findings.length) return { record, findings };
  return { record: { ...base, observed: {}, result: 'BLOCKED', notes: [`Evidence withheld: redaction check failed (${findings.length} finding(s)).`] }, findings };
}

/** File name for a record: `<date>_<caseId>.json`. */
export function evidenceFileName(r: Pick<SmokeEvidence, 'date' | 'caseId'>): string {
  return `${r.date}_${r.caseId}.json`;
}
