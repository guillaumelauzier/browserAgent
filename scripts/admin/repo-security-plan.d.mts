/** Types for scripts/admin/repo-security-plan.mjs (#46). */
export interface PlanResponse {
  status: number;
  body: unknown;
}
export interface Evaluation {
  state: 'PASS' | 'FAIL' | 'UNAVAILABLE';
  observed: string;
}
export interface RulesetRule {
  type: string;
  parameters?: Record<string, unknown>;
}
export interface RulesetBody {
  name: string;
  target: 'branch';
  enforcement: string;
  conditions: { ref_name: { include: string[]; exclude: string[] } };
  bypass_actors: { actor_id: number; actor_type: string; bypass_mode: string }[];
  rules: RulesetRule[];
}
export interface Change {
  id: string;
  title: string;
  proposal: number;
  expected: string;
  ui: string;
  body: () => unknown;
  request: (repo: string, rulesetId?: number) => { method: 'POST' | 'PUT' | 'PATCH'; path: string };
  verifyPath: (repo: string, rulesetId?: number) => string | undefined;
  evaluate: (r: PlanResponse) => Evaluation;
}
export const RULESET_NAME: string;
export const REQUIRED_CHECKS: readonly string[];
export const GITHUB_ACTIONS_APP_ID: number;
export const ADMIN_ROLE_ID: number;
export const CODEQL_LANGUAGES: readonly string[];
export function rulesetBody(): RulesetBody;
export function rulesetProblems(body: object): string[];
export const CHANGES: readonly Change[];
export function getChange(id: string): Change;
export function findRulesetId(r: PlanResponse): number | undefined;
export function cli(argv: readonly string[], stdin?: () => Promise<string>): Promise<string>;
