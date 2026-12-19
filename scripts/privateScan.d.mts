// Types for scripts/privateScan.mjs (imported by tests/unit/orchestration-privacy.test.ts).
export interface ScanFinding {
  line: number;
  kind: string;
  preview: string;
}
export type AllowFn = (match: string, id: string) => boolean;
export interface AllowEntry {
  literal?: string;
  pattern?: string;
  reason: string;
}
export const PRIVATE_PATTERNS: readonly { kind: string; re: RegExp }[];
export const FICTIONAL_MARKERS: RegExp;
export function redactMatch(match: string, id?: string): string;
export function compileAllowlist(entries?: readonly AllowEntry[]): AllowFn[];
export function scanText(text: string, opts?: { allow?: readonly AllowFn[]; canaries?: readonly string[] }): ScanFinding[];
export function isScannable(path: string): boolean;
