/** Types for scripts/live/smoke-preflight.mjs (#5). */
export type CheckStatus = 'ok' | 'warn' | 'fail';
export interface Check {
  status: CheckStatus;
  name: string;
  detail: string;
}
export interface CasePlan {
  id: string;
  provider: string;
  account: string;
  spends: boolean;
  plan: 'WILL RUN' | 'NOT_RUN' | 'BLOCKED';
  reason: string;
}
export interface Report {
  checks: Check[];
  variables: { name: string; set: boolean }[];
  cases: CasePlan[];
  unknownCaseIds: string[];
  willRun: number;
  willSpend: number;
  ok: boolean;
}
export function resolveEvidenceDir(raw: string | undefined, ctx: { home: string; cwd: string }): string | undefined;
export function evidenceDirStatus(dir: string | undefined, ctx: { repoRoot: string; isIgnored: (relPath: string) => boolean }): { status: CheckStatus; detail: string; insideRepo: boolean };
export function nodeMatches(version: string, nvmrc: string): boolean;
export function buildReport(f: {
  env: Readonly<Record<string, string | undefined>>;
  matrix: unknown;
  nodeVersion: string;
  nvmrc: string;
  headSha: string | undefined;
  dirtyCount: number | undefined;
  evidence: { status: CheckStatus; detail: string };
}): Report;
export function formatReport(r: Report): string;
export function withoutSecretValues(text: string, env: Readonly<Record<string, string | undefined>>): string;
export function gitIsIgnored(repoRoot: string, relPath: string): boolean;
