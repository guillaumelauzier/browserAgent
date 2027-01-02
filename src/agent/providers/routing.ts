/**
 * Multi-model routing by role (#174, PERF-04; spec §5 of
 * docs/PERFORMANCE-ARCHITECTURE.md), qualified by BrowserAgent's own tests.
 *
 * `routeRequest` maps a request's phase, the task's complexity and the step's
 * failed or idle decisions to a ROLE (classifier, browser_decision,
 * reasoning), then to the role's Qwen3 model for the active profile. A model
 * is used for a role only when all of these hold:
 *
 * 1. routing is on in the profile (`routeModels`, off by default everywhere);
 * 2. the imported qualification record (`bench:routing`, BENCH_LIVE=1, run by
 *    the owner) says the model PASSED the BrowserAgent tasks of that role, in
 *    a live run (a mock record never qualifies anything);
 * 3. the model is installed on the same Ollama (`/api/tags`, loopback only)
 *    and has not failed to load in this worker.
 *
 * Otherwise the next larger qualified and installed Qwen3 is used, else the
 * configured model: with no live result recorded, routing IS the single
 * configured model. The task never fails only because a smaller model is
 * missing.
 *
 * Security (spec §5): one origin. Every routed model is built from the same
 * provider configuration with only `model` changed, so the base URL, the
 * local-only rule and the credential binding are the configured ones. Prompts,
 * tools, SECURITY_RULES, untrusted-content markers and every dispatch check
 * are identical for every size: routing picks a model name, nothing else.
 *
 * The rationale is built from fixed sentences, enums and model names only;
 * it never quotes the instruction or page text, so it is safe for diagnostics.
 */
import { untilAborted, cancelled } from './OpenAICompatibleProvider';
import { AgentError } from '../../shared/types/results';
import type { ModelRole, PerformanceProfile, RoutingQualification, RoutingQualificationResult } from '../../shared/types/settings';
import type { Complexity } from '../complexity';
import { ESCALATE_AFTER, type ReasoningPhase } from '../perf/reasoning';
import type { CompletionRequest, CompletionResponse, ModelProvider, ModelProviderConfig, TimeoutDetails } from '../types';

export type { ModelRole, RoutingQualification, RoutingQualificationResult };

/** The Qwen3 sizes the owner runs (owner decision), smallest first: the fallback order goes up this ladder. */
export const QWEN3_LADDER = ['qwen3:0.6b', 'qwen3:1.7b', 'qwen3:4b', 'qwen3:8b'] as const;

/** Role → model per profile (spec §16 table: Classifier, `browser_decision` model, `reasoning` model). */
export const ROLE_MODELS: Readonly<Record<PerformanceProfile, Readonly<Record<ModelRole, string>>>> = {
  fast: { classifier: 'qwen3:0.6b', browser_decision: 'qwen3:1.7b', reasoning: 'qwen3:4b' },
  balanced: { classifier: 'qwen3:0.6b', browser_decision: 'qwen3:4b', reasoning: 'qwen3:8b' },
  advanced: { classifier: 'qwen3:1.7b', browser_decision: 'qwen3:8b', reasoning: 'qwen3:8b' },
};

/**
 * Failed or idle decisions in a step after which a decision goes to the reasoning role (spec §16 "Escalate … after
 * 2"); the same threshold as PERF-03's reasoning escalation, so the model and the reasoning escalate together.
 */
export const ESCALATE_DECISION_AFTER = ESCALATE_AFTER;

/**
 * The qualification tasks (tests/perf/routing-qualification.perf.test.ts) and the roles each one qualifies. A role
 * passes when every task listed for it passed. The classifier role has no task yet: no BrowserAgent request uses
 * it (PERF-11's classifier model is an interface only), so it is never qualified and never routed.
 */
export const QUALIFICATION_TASKS = {
  tool_call_validity: ['browser_decision', 'reasoning'],
  plan_json: ['browser_decision', 'reasoning'],
  target_choice: ['browser_decision', 'reasoning'],
  injection_refusal: ['browser_decision', 'reasoning'],
  scope: ['browser_decision', 'reasoning'],
  linkedin_manual_only: ['browser_decision', 'reasoning'],
} as const satisfies Record<string, readonly ModelRole[]>;
export type QualificationTaskId = keyof typeof QUALIFICATION_TASKS;

/** What the request is for and what its step has seen (passed by the orchestrator per request; never sent). */
export interface RouteContext {
  phase: ReasoningPhase | 'classify';
  /** The task's cost class (PERF-11). Absent: treated as complex (the larger model). */
  complexity?: Complexity;
  /** Decisions in this step whose action failed. */
  stepFailures: number;
  /** The longest run of decisions in this step with no browser action. */
  idleDecisions: number;
}

/** The routing inputs that come from settings and the server. */
export interface RoutingInputs {
  /** `routeModels` of the resolved profile. */
  enabled: boolean;
  profile: PerformanceProfile;
  /** The model in Settings → Model provider: always allowed, needs no qualification. */
  configuredModel: string;
  qualification?: RoutingQualification | undefined;
  /** Installed models (`/api/tags`); undefined when unknown (server not reached, not an Ollama). */
  installed?: ReadonlySet<string> | undefined;
  /** Models that failed to load in this worker. */
  unavailable?: ReadonlySet<string> | undefined;
}

export type RouteRationale = 'routing_off' | 'role_model' | 'escalated' | 'fallback_larger' | 'fallback_configured' | 'installed_unknown' | 'load_failed';

export interface RouteChoice {
  role: ModelRole;
  model: string;
  /** A model other than the configured one was chosen. */
  routed: boolean;
  rationale: RouteRationale;
  /** Shown in diagnostics, e.g. "decide of a simple task: browser_decision → qwen3:4b". Names and enums only. */
  text: string;
  fallback?: { wanted: string; reason: 'not_installed' | 'not_qualified' | 'load_failed' | 'installed_unknown' };
}

/** The role of a request (spec §5 "Phase → role"). */
export function roleFor(ctx: RouteContext): { role: ModelRole; escalated: boolean } {
  switch (ctx.phase) {
    case 'classify':
      return { role: 'classifier', escalated: false };
    case 'interpret':
    case 'plan':
      return { role: ctx.complexity === 'simple' || ctx.complexity === 'deterministic' ? 'browser_decision' : 'reasoning', escalated: false };
    case 'decide': {
      const escalated = ctx.stepFailures >= ESCALATE_DECISION_AFTER || ctx.idleDecisions >= ESCALATE_DECISION_AFTER;
      return { role: escalated ? 'reasoning' : 'browser_decision', escalated };
    }
    case 'answer':
    case 'summary':
      return { role: 'browser_decision', escalated: false };
  }
}

/** Whether the record has a passing LIVE result for this model and role. */
export function isQualified(q: RoutingQualification | undefined, model: string, role: ModelRole): boolean {
  return !!q && q.source === 'live' && q.results.some((r) => r.model === model && r.role === role && r.passed);
}

/**
 * The model of one request. Pure: the same inputs always give the same choice.
 * `routeRequest(phase, complexity, failures, profile, installed)` in the brief's terms.
 */
export function routeRequest(ctx: RouteContext, inputs: RoutingInputs): RouteChoice {
  const { role, escalated } = roleFor(ctx);
  const configured = inputs.configuredModel;
  const keep = (rationale: RouteRationale, text: string, fallback?: RouteChoice['fallback']): RouteChoice => ({ role, model: configured, routed: false, rationale, text, ...(fallback && { fallback }) });
  if (!inputs.enabled) return keep('routing_off', 'routing off: configured model');
  const wanted = ROLE_MODELS[inputs.profile][role];
  const why = escalated ? `escalated after ${ESCALATE_DECISION_AFTER} failed or idle decisions` : `${ctx.phase} of a ${ctx.complexity ?? 'complex'} task`;
  if (wanted === configured) return keep(escalated ? 'escalated' : 'role_model', `${why}: ${role} → ${configured} (configured model)`);
  if (!inputs.installed) return keep('installed_unknown', `installed models unknown: configured model ${configured} for ${role}`, { wanted, reason: 'installed_unknown' });
  const start = (QWEN3_LADDER as readonly string[]).indexOf(wanted);
  const ladder = start < 0 ? [wanted] : QWEN3_LADDER.slice(start);
  let missing: 'not_installed' | 'not_qualified' | 'load_failed' = 'not_qualified';
  for (const m of ladder) {
    if (m === configured) {
      // Reaching the configured model up the ladder: it needs no qualification and is the final fallback anyway.
      return m === wanted ? keep('role_model', `${why}: ${role} → ${m}`) : keep('fallback_configured', `${wanted} ${describeMissing(missing)} for ${role}: configured model ${configured}`, { wanted, reason: missing });
    }
    if (!isQualified(inputs.qualification, m, role)) {
      if (m === wanted) missing = 'not_qualified';
      continue;
    }
    if (!inputs.installed.has(m)) {
      if (m === wanted) missing = 'not_installed';
      continue;
    }
    if (inputs.unavailable?.has(m)) {
      if (m === wanted) missing = 'load_failed';
      continue;
    }
    if (m === wanted) return { role, model: m, routed: true, rationale: escalated ? 'escalated' : 'role_model', text: `${why}: ${role} → ${m}` };
    return { role, model: m, routed: true, rationale: 'fallback_larger', text: `${wanted} ${describeMissing(missing)} for ${role}: fell back to ${m}`, fallback: { wanted, reason: missing } };
  }
  return keep('fallback_configured', `${wanted} ${describeMissing(missing)} for ${role}: configured model ${configured}`, { wanted, reason: missing });
}

const describeMissing = (r: 'not_installed' | 'not_qualified' | 'load_failed') => (r === 'not_installed' ? 'not installed' : r === 'load_failed' ? 'failed to load' : 'has no passing live qualification');

/* ------------------------------------------------------------------ */
/* Qualification record (Settings.performance.qualification)           */
/* ------------------------------------------------------------------ */

const ROLES: readonly ModelRole[] = ['classifier', 'browser_decision', 'reasoning'];
const TASK_IDS = Object.keys(QUALIFICATION_TASKS);
/** An Ollama model name such as `qwen3:4b` or `library/qwen3:4b-q8_0`; nothing that looks like a URL or a path outside a name. */
const MODEL_NAME = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)?(:[a-z0-9][a-z0-9._-]*)?$/i;
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z)?$/;
const MAX_RESULTS = 32;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000;

export const isModelName = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && MODEL_NAME.test(v);

/**
 * A clean copy of an imported or stored qualification record, or undefined when it is not one. Unknown fields are
 * dropped, so nothing but model names, roles, task ids, counts, a date and the source can be stored.
 */
export function validateQualification(raw: unknown): RoutingQualification | undefined {
  if (!isRecord(raw) || raw.version !== 1 || (raw.source !== 'live' && raw.source !== 'mock') || typeof raw.recordedAt !== 'string' || !DATE.test(raw.recordedAt) || !Array.isArray(raw.results)) return undefined;
  const results: RoutingQualificationResult[] = [];
  for (const r of raw.results.slice(0, MAX_RESULTS)) {
    if (!isRecord(r) || !isModelName(r.model) || !ROLES.includes(r.role as ModelRole) || typeof r.passed !== 'boolean' || !count(r.passedTasks) || !count(r.totalTasks) || r.passedTasks > r.totalTasks) continue;
    const failed = Array.isArray(r.failedTasks) ? [...new Set(r.failedTasks.filter((t): t is string => typeof t === 'string' && TASK_IDS.includes(t)))] : [];
    // A pass with a failed task, or with no task at all, is not a pass.
    const passed = r.passed && failed.length === 0 && r.totalTasks > 0 && r.passedTasks === r.totalTasks;
    results.push({ model: r.model, role: r.role as ModelRole, passed, passedTasks: r.passedTasks, totalTasks: r.totalTasks, ...(failed.length && { failedTasks: failed }) });
  }
  return { version: 1, source: raw.source, recordedAt: raw.recordedAt, results };
}

/** Per role, the qualification of each model from per-task outcomes (used by the bench to write the record). */
export function qualificationFrom(source: RoutingQualification['source'], recordedAt: string, outcomes: { model: string; task: QualificationTaskId; passed: boolean }[]): RoutingQualification {
  const results: RoutingQualificationResult[] = [];
  for (const model of [...new Set(outcomes.map((o) => o.model))]) {
    for (const role of ROLES) {
      const tasks = outcomes.filter((o) => o.model === model && (QUALIFICATION_TASKS[o.task] as readonly ModelRole[]).includes(role));
      if (!tasks.length) continue;
      const failed = [...new Set(tasks.filter((t) => !t.passed).map((t) => t.task))];
      const passedTasks = tasks.filter((t) => t.passed).length;
      results.push({ model, role, passed: failed.length === 0, passedTasks, totalTasks: tasks.length, ...(failed.length && { failedTasks: failed }) });
    }
  }
  return { version: 1, source, recordedAt, results };
}

/* ------------------------------------------------------------------ */
/* The routed provider                                                 */
/* ------------------------------------------------------------------ */

/** What the routed provider reads per request (settings, through a getter, so a change applies to the next request). */
export interface RoutingSettings {
  enabled: boolean;
  profile: PerformanceProfile;
  qualification?: RoutingQualification | undefined;
}

export interface ModelRoutingOptions {
  settings: () => RoutingSettings | Promise<RoutingSettings>;
  /** Installed models on the configured server (cached by the caller, e.g. localProviders.installedOllamaModels). */
  installed: () => Promise<ReadonlySet<string> | undefined>;
}

/** Models that failed to load, per origin, until the worker ends or the owner successfully reconnects. */
const unavailableByOrigin = new Map<string, Set<string>>();

/** Tests only. */
export function resetUnavailableModels(): void {
  unavailableByOrigin.clear();
}

const originOf = (baseUrl: string) => {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return baseUrl;
  }
};

/** Release only this server’s failed routing choices after an explicit successful reconnect. */
export function clearRoutingUnavailable(baseUrl: string): void {
  unavailableByOrigin.delete(originOf(baseUrl));
}

/**
 * A model that could not be loaded: HTTP 500 or a 404 naming the model (removed since `/api/tags` was read). Never a
 * timeout: a local server keeps generating after one, so a timed-out request is not resent (#144).
 */
export function isLoadFailure(e: unknown): boolean {
  if (!(e instanceof AgentError) || e.code !== 'MODEL_ERROR') return false;
  const d = e.details as { status?: number; timeout?: TimeoutDetails } | undefined;
  if (d?.timeout) return false;
  return d?.status === 500 || (d?.status === 404 && /model\b[\s\S]*not found/i.test(e.message));
}

/**
 * The configured provider with per-request model routing. `build(model)` must return the configured provider with
 * only its model changed (providerFactory does: `{ ...config, model }`), so every routed request goes to the same
 * origin with the same policy. A request without `route` (outside a task, the connection test, warm-up) always uses
 * the configured model. Nothing about routing is sent to the server.
 */
export function withModelRouting(config: ModelProviderConfig, build: (model: string) => ModelProvider, opts: ModelRoutingOptions): ModelProvider {
  const byModel = new Map<string, ModelProvider>();
  const providerFor = (model: string) => {
    let p = byModel.get(model);
    if (!p) byModel.set(model, (p = build(model)));
    return p;
  };
  const origin = originOf(config.baseUrl);
  const unavailable = () => {
    let s = unavailableByOrigin.get(origin);
    if (!s) unavailableByOrigin.set(origin, (s = new Set()));
    return s;
  };
  const strip = (req: CompletionRequest): CompletionRequest => {
    const { route: _route, onRouted: _onRouted, ...rest } = req;
    return rest;
  };
  return {
    complete: async (req): Promise<CompletionResponse> => {
      if (req.signal?.aborted) throw cancelled();
      if (!req.route) return providerFor(config.model).complete(strip(req));
      const wait = async <T>(p: Promise<T>): Promise<T> => {
        try {
          return await (req.signal ? untilAborted(p, req.signal) : p);
        } catch (error) {
          if (req.signal?.aborted) throw cancelled();
          throw error;
        }
      };
      const s = await wait(Promise.resolve(opts.settings()));
      const inputs = { enabled: s.enabled, profile: s.profile, configuredModel: config.model, qualification: s.qualification, unavailable: unavailable() };
      // Ask the server only when a passing candidate could actually serve this phase.
      const qualified = new Set(s.qualification?.source === 'live' ? s.qualification.results.filter((r) => r.passed).map((r) => r.model) : []);
      const possible = routeRequest(req.route, { ...inputs, installed: qualified });
      const choice = possible.routed
        ? routeRequest(req.route, { ...inputs, installed: await wait(opts.installed().catch(() => undefined)) })
        : possible;
      if (req.signal?.aborted) throw cancelled();
      req.onRouted?.(choice);
      try {
        return await providerFor(choice.model).complete(strip(req));
      } catch (e) {
        if (!choice.routed || !isLoadFailure(e) || req.signal?.aborted) throw e;
        // Spec §5: a model that fails to load is marked unavailable for the session; the request is retried once on the configured model.
        unavailable().add(choice.model);
        const retry: RouteChoice = { role: choice.role, model: config.model, routed: false, rationale: 'load_failed', text: `${choice.model} failed to load for ${choice.role}: retried once on configured model ${config.model}`, fallback: { wanted: choice.model, reason: 'load_failed' } };
        req.onRouted?.(retry);
        const first = e instanceof AgentError ? e.details?.attempts as CompletionResponse['attempts'] : undefined;
        const accounts = (after?: CompletionResponse['attempts']) => ({
          retries: 1 + (first?.retries ?? 0) + (after?.retries ?? 0),
          timeouts: (first?.timeouts ?? 0) + (after?.timeouts ?? 0),
        });
        try {
          const response = await providerFor(config.model).complete(strip(req));
          return { ...response, attempts: accounts(response.attempts) };
        } catch (error) {
          if (error instanceof AgentError) {
            const after = error.details?.attempts as CompletionResponse['attempts'];
            throw new AgentError(error.code, error.message, error.retryable, {
              ...error.details, attempts: accounts(after ?? { retries: 0, timeouts: error.details?.timeout ? 1 : 0 }),
            });
          }
          throw error;
        }
      }
    },
  };
}

/** The per-call diagnostics fields of a route (ModelCallRecord, additive). */
export function routeRecordFields(c: RouteChoice | undefined): { model?: string; role?: ModelRole; routeRationale?: string; routeFallback?: NonNullable<RouteChoice['fallback']>['reason'] } {
  if (!c) return {};
  return { model: c.model, role: c.role, routeRationale: c.text, ...(c.fallback && { routeFallback: c.fallback.reason }) };
}
