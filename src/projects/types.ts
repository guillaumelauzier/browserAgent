/** Local project profiles and reviewed run plans (#344). Validation: ./validate.ts. Decisions: ./scope.ts. Storage: ./ProjectRepository.ts. */

/** What a run does to a page, from harmless to consequential. `mutate` is anything that may change data on the site. */
export type ScopeAction = 'observe' | 'navigate' | 'interact' | 'mutate' | 'capture';
export const SCOPE_ACTIONS: readonly ScopeAction[] = ['observe', 'navigate', 'capture', 'interact', 'mutate'];

export type EnvironmentKind = 'production' | 'staging' | 'test';
export const ENVIRONMENT_KINDS: readonly EnvironmentKind[] = ['production', 'staging', 'test'];

export interface ProjectSite {
  /** Canonical origin: scheme, ASCII host and non-default port, e.g. "https://www.example.test". */
  origin: string;
  /** Also matches hosts below this one (same scheme and port). Only when the owner asked for it. */
  includeSubdomains?: true;
}

export interface ProjectEnvironment {
  id: string;
  label: string;
  kind: EnvironmentKind;
  sites: ProjectSite[];
  /** Path prefixes on segment boundaries; "*" stands for one segment ("/users/*\/edit"). */
  excludedPaths: string[];
  /** Actions a run may ask for here. `mutate` also needs the owner's confirmation for each run, in every environment. */
  allow: ScopeAction[];
}

/** A test role. `accountRef` is a local name for the test account, never an address, a user name or a credential. */
export interface ProjectRole { id: string; label: string; accountRef?: string; signedIn?: AccountMark }
/** Where the site shows the signed-in account, and a salted fingerprint of what it said when the owner confirmed it. Never the text itself. */
export interface AccountMark { selector: string; mark: string }
/** `version` is opaque: equal or changed, never newer or older. */
export interface IcpRef { id: string; version: string }
/** A worksheet by its local name; the spreadsheet itself stays configured where it is used. */
export interface WorksheetRef { ref: string; label: string }

export interface RunLimits {
  maxPages: number;
  /** Everything except reading a page. */
  maxActions: number;
  maxMinutes: number;
  /** Model budget. 0: runs of this project use no model. */
  maxModelCalls: number;
}

export interface ProjectConfig {
  name: string;
  environments: ProjectEnvironment[];
  roles: ProjectRole[];
  icp: IcpRef[];
  /** "owner/name". */
  repository?: string;
  worksheets: WorksheetRef[];
  limits: RunLimits;
}

export const PROJECT_SCHEMA_VERSION = 1;
export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export interface ProjectProfile {
  schemaVersion: number;
  /** Random, unique ignoring case, and never derived from the name: it appears in run records. Matches PROJECT_ID_RE. */
  id: string;
  /** Raised by every change of `config` or `active`. */
  revision: number;
  /** Only active projects claim pages, accounts and destinations. A clone starts inactive. */
  active: boolean;
  config: ProjectConfig;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectProblem { path: string; message: string }

export type ScopeRefusalCode =
  | 'INVALID_URL' | 'MANUAL_ONLY' | 'OUT_OF_SCOPE' | 'AMBIGUOUS_ORIGIN' | 'WRONG_PROJECT'
  | 'EXCLUDED_PATH' | 'ACTION_NOT_ALLOWED' | 'AUTHORIZATION_REQUIRED' | 'REDIRECT_OUT_OF_SCOPE'
  | 'ACCOUNT_MISMATCH' | 'AMBIGUOUS_ACCOUNT' | 'ACCOUNT_CHANGED' | 'ACCOUNT_NOT_SEEN'
  | 'NO_DESTINATION' | 'AMBIGUOUS_REPOSITORY' | 'WRONG_DESTINATION'
  | 'PLAN_NOT_FOUND' | 'PLAN_NOT_APPROVED' | 'PLAN_STALE' | 'PLAN_ENDED' | 'PLAN_EXPIRED' | 'LIMIT_REACHED' | 'TAB_NOT_IN_RUN';

export interface ScopeRefusal { ok: false; code: ScopeRefusalCode; reason: string }

/** What a caller holds after approval. Neither field is trusted: the background looks up the plan and recomputes the digest. */
export interface ProjectRunRef { planId: string; digest: string }

/** Where a run's model calls would go, as configured now. Part of the approved configuration when the run uses a model. */
export interface ModelFacts { configured: boolean; origin?: string; model?: string; textAllowed: boolean; screenshotsAllowed: boolean }

/** What the owner chose for one run, after validation. */
export interface RunChoice {
  environmentId: string;
  roleId?: string;
  startUrls: string[];
  actions: ScopeAction[];
  limits: RunLimits;
  useModel: boolean;
}

export type RunPlanStatus = 'preview' | 'approved' | 'running' | 'stale' | 'stopped' | 'cancelled' | 'finished';

export interface RunPlan extends RunChoice {
  schemaVersion: number;
  id: string;
  projectId: string;
  /** SHA-256 of the project configuration, this run's choices and the model destination. */
  digest: string;
  status: RunPlanStatus;
  /** Why a run was stopped or went stale. */
  statusReason?: string;
  /** Tabs of this run. A tab belongs to at most one run. */
  tabIds: number[];
  /** The browser session the tab ids belong to. */
  browserSession?: string;
  used: { pages: number; actions: number; modelCalls: number };
  createdAt: number;
  approvedAt?: number;
  startedAt?: number;
}

/** What the owner reviews before approving. Everything shown is covered by `plan.digest`. */
export interface RunPreview {
  plan: RunPlan;
  projectName: string;
  environment: Pick<ProjectEnvironment, 'id' | 'label' | 'kind' | 'sites' | 'excludedPaths'>;
  skipped: { url: string; reason: string }[];
  /** Actions this run will not do, and why. */
  refusedActions: { action: ScopeAction; reason: string }[];
  /** The chosen test role. `checked`: the background compares the signed-in account during the run. */
  role?: { label: string; accountRef?: string; checked: boolean };
  /** Upper bounds, not a forecast. */
  estimate: { startPages: number; maxPages: number; maxActions: number; maxMinutes: number };
  model: { used: boolean; maxCalls: number } & Partial<ModelFacts>;
  destinations: { local: string; repository?: string; worksheets: WorksheetRef[] };
}
