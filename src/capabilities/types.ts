/**
 * Typed registration of features that a project run can carry out (#370), and
 * what the panel sees of a run. The background owns the list; the panel only
 * shows it. Order, retry, pause and restart come from the item runs of #345,
 * scope and approval from the project runs of #344.
 */
import type { FindingState } from '../qa/findings/group';
import type { RedactedObservation } from '../qa/findings/redact';
import type { CoverageItem } from '../qa/report/contract';
import type { CoverageView } from '../qa/discovery/map';
import type { MapOwner } from '../qa/discovery/MapStore';
import type { ProjectRunRef, RunPreview, ScopeAction } from '../projects/types';

export const CAPABILITY_IDS = ['quick_smoke', 'ux_audit', 'site_map', 'retest', 'crm_review', 'job_shortlist', 'business_research'] as const;
export type CapabilityId = (typeof CAPABILITY_IDS)[number];
export const isCapabilityId = (v: unknown): v is CapabilityId => CAPABILITY_IDS.includes(v as CapabilityId);

export const CAPABILITY_LABELS: Record<CapabilityId, string> = {
  quick_smoke: 'Quick smoke check',
  ux_audit: 'Full UX audit',
  site_map: 'Site map and coverage',
  retest: 'Retest',
  crm_review: 'CRM review',
  job_shortlist: 'Job shortlist and drafts',
  business_research: 'Business research',
};

export type Availability = { ok: true } | { ok: false; reason: 'not_installed' | 'not_configured' | 'permission_missing'; message: string };

export interface CapabilityItem {
  /** Same work, same id: after a restart too. */
  id: string;
  url: string;
  /** All start pages, when the run is one item. */
  urls?: string[];
}

/** What the run does beyond opening and reading pages. Shown before approval. */
export interface CapabilityPlan {
  steps: string[];
  /** What stays on this device. */
  localDrafts: string[];
  /** Always empty for now: a capability only reads. An external write needs its own approval, never the run's. */
  externalWrites: string[];
}

export interface ItemContext {
  run: ProjectRunRef;
  /** For observations: says nothing about the project. */
  evidence: { projectKey: string; runId: string };
  tabId: number;
  /** One of several background tabs. The caller slows down when a site limits requests. */
  background: boolean;
  signal: AbortSignal;
  /** Project, environment and test role of the run. */
  owner: MapOwner;
  /** Shows the run again: something was saved. */
  progress(): void;
}

export interface Capability<S = unknown> {
  id: CapabilityId;
  description: string;
  /** Project actions it needs. The environment must allow all of them. */
  actions: readonly ScopeAction[];
  /** More of them, for what the owner turned on in the settings. */
  moreActions?(settings: S): readonly ScopeAction[];
  /** Asked for every list, review and start. */
  availability(): Promise<Availability>;
  /** Refuses unknown fields and values. Saved settings go through it as well. */
  parseSettings(input: unknown): { ok: true; settings: S } | { ok: false; errors: string[] };
  /** Expected working time per item, for the first estimate. */
  itemMs(settings: S): number;
  /** The owner chose to check several pages at once, in background tabs. */
  background?(settings: S): boolean;
  /** No side effect. */
  plan(settings: S): CapabilityPlan;
  /** The work of one item. It only reads: it may be repeated after an interruption. */
  runItem(item: CapabilityItem, settings: S, ctx: ItemContext): Promise<{ observations: RedactedObservation[]; leftOut: number; /** What was covered, when the item is not one page. */ coverage?: CoverageItem[] }>;
  /** The run is one item with all start pages, not one item per page. The feature saves its own progress. */
  oneItem?: true;
  /** The map the run made so far, for features that make one. */
  mapOf?(planId: string, settings: S, owner: MapOwner): Promise<CoverageView | undefined>;
  /** Deletes what the feature kept of a run. */
  forget?(planId: string): Promise<void>;
  /** Set: a run that ends with at least one result is saved as a QA report (#355), with what this kind of run never covers. */
  report?: { notCovered: readonly (Pick<CoverageItem, 'area' | 'name'> & { reason: string })[] };
  records?: undefined;
}

/* ---------------- Work on records ---------------- */

/** Panels where the owner reviews and approves prepared records. */
export type RecordPanel = 'crm' | 'applications';

/** What the run works on, as the owner saw it in the plan. */
export interface RecordSource {
  /** Changes when it is another source. Names nothing. */
  key: string;
  /** Kept with the run: names nothing private. */
  label: string;
  /** Shown in the plan only, and not kept. */
  detail?: string;
  /** Runs with the same one are compared. Default: the key. */
  series?: string;
}

export interface RecordCount {
  label: string;
  count: number;
}

/**
 * A feature that works on records instead of pages. Its run is one item, takes
 * no tab and opens no page. It **only prepares**: approval, writing to a sheet,
 * submitting and sending stay in the panel named in `open`, with their own rules.
 */
export interface RecordCapability<S = unknown> extends Omit<Capability<S>, 'runItem' | 'records' | 'oneItem' | 'background' | 'moreActions' | 'mapOf' | 'report'> {
  records: {
    open: RecordPanel;
    /** Asked at the review, at the start and right before the work. Another key stops the run. */
    source(settings: S): Promise<RecordSource>;
    /** May be repeated after an interruption. Returns numbers only: no name, address or value of a record. */
    prepare(settings: S, ctx: { signal: AbortSignal; /** Key that was reviewed. */ source: string }): Promise<{ counts: RecordCount[] }>;
  };
}

export type AnyCapability = Capability | RecordCapability;

/* ---------------- What the panel sees ---------------- */

export interface CapabilityInfo {
  id: CapabilityId;
  label: string;
  description: string;
  availability: Availability;
  /** Works on records: no pages, no tab. */
  records?: true;
}

export interface SavedSetup {
  projectId: string;
  capability: CapabilityId;
  environmentId: string;
  /** The test role, if one was chosen. */
  roleId?: string;
  startUrls: string[];
  settings: unknown;
}

export interface CapabilityReview {
  preview: RunPreview;
  capability: CapabilityId;
  plan: CapabilityPlan;
  /** Set for work on records: what it works on. Such a run takes no tab. */
  source?: string;
}

export type ItemViewState = 'waiting' | 'running' | 'retrying' | 'completed' | 'blocked' | 'failed';
export interface ItemView {
  id: string;
  url: string;
  state: ItemViewState;
  message?: string;
}

/** waiting: nothing can start before `nextAttemptAt`. needs_you: a person has to act before it can resume. */
export type RunViewStatus = 'running' | 'waiting' | 'paused' | 'needs_you' | 'finished' | 'stopped';

export interface FindingView {
  fingerprint: string;
  title: string;
  state: FindingState;
  priority: string;
  expected: string;
  actual: string;
  routes: readonly string[];
}

export interface RunChanges {
  comparedWith: number;
  /** Found now, not found then. */
  added: string[];
  /** Found both times. */
  remaining: string[];
  /** Found then; the same check passed now on every page where it failed. */
  gone: string[];
  /** Found then; not checked again on every page. */
  notChecked: string[];
}

export interface CapabilityRunView {
  planId: string;
  capability: CapabilityId;
  label: string;
  projectId: string;
  projectName: string;
  environmentId: string;
  environmentLabel: string;
  roleId?: string;
  status: RunViewStatus;
  message?: string;
  items: ItemView[];
  /** Working time, without pauses and waiting. */
  activeMs: number;
  /** Pages are checked in background tabs, several at once. */
  background?: { running: number; waiting: number };
  /** Estimate from the finished items, or from the settings before the first one. */
  remainingMs?: number;
  nextAttemptAt?: number;
  defects: FindingView[];
  hypotheses: FindingView[];
  untested: FindingView[];
  /** Observations that could not be redacted and were not kept. */
  leftOut: number;
  changes?: RunChanges;
  /** Saved as a QA report, or why it could not be. */
  report?: { saved: true } | { saved: false; reason: string };
  /** The pages found, for a site map. */
  map?: CoverageView;
  /** Set for work on records: what was prepared, and where the owner goes on. */
  prepared?: { source: string; open?: RecordPanel; counts: (RecordCount & { /** In the last finished run on the same source. */ before?: number })[] };
  startedAt: number;
  endedAt?: number;
}

export interface CapabilityOverview {
  capabilities: CapabilityInfo[];
  saved: SavedSetup[];
  /** Newest first. */
  runs: CapabilityRunView[];
}

export interface GoalReading {
  capability?: CapabilityId;
  projectId?: string;
  environmentId?: string;
  startUrls: string[];
  audience?: string;
  /** What the goal asks for that this run will not do, or that the person has to decide. */
  notes: string[];
}
