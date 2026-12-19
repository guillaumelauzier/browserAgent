/** Types for scripts/repo-security-audit.mjs (#46). */
export type AuditState = 'enabled' | 'disabled' | 'unavailable' | 'unknown' | 'info';
export interface AuditResponse {
  status: number;
  body: unknown;
}
export interface AuditRow {
  setting: string;
  state: AuditState;
  detail: string;
  endpoint: string;
  status: number;
}
export interface AuditEndpoint {
  key: string;
  path: string;
}
export const AUDIT_ENDPOINTS: readonly AuditEndpoint[];
export function endpointPath(endpoint: AuditEndpoint, repo: string, branch?: string): string;
export function assertReadOnlyGhArgs(args: readonly string[]): readonly string[];
export function ghGetArgs(path: string): readonly string[];
export function parseGhInclude(stdout: string | undefined): AuditResponse;
export function classifyResponse(key: string, response: AuditResponse, endpoint: string): AuditRow[];
export function toMarkdown(rows: readonly AuditRow[], meta: { repo: string; date: string }): string;
