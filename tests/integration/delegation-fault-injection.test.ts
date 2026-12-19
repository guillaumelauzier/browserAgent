// @vitest-environment node
/**
 * M10 rollout gate 6 (issue #11): seeded fault injection over the REAL
 * delegation runtime — ExecutionOrchestrator + DelegationService +
 * DurableDelegation on fake-indexeddb, with a mock model provider and mock
 * tabs. Synthetic fixtures only; no network.
 *
 * A "worker" (generation) is one orchestrator, one service and one mock
 * provider over the same persistent task store, delegation log and audit
 * log. A restart kills the generation: from that instant every write it
 * attempts (task records, log commits, audit entries, browser actions) is
 * lost, exactly as when the browser stops the service worker. A new
 * generation is then built over the same stores and `recover()` runs.
 *
 * Faults injected: restarts at every log-commit boundary (before the intent,
 * between intent and outcome, after the outcome) and in the middle of a page
 * write (before and after the browser applied it); provider errors of every
 * M8 provider class; action failures of every M8 action class; lease
 * contention, lease expiry (clock jumps past the D4 TTL); budget exhaustion
 * (small run budgets, a helper that never stops reading); and user stops at
 * random points, including in the middle of a run.
 *
 * After every step the oracle checks: `checkInvariants` on the tree rebuilt
 * from the durable log; no page write is dispatched after an uncertain write
 * until the user decides; no lease fence is issued for a resource while an
 * uncertain command holds it; budgets never go negative (ledger and helper
 * tasks); nothing runs on its own after a restart; the audit log has no
 * invariant violation and no unredacted URL or secret.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository, type TaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { DelegationService, DELEGATED_CHILD_BUDGET } from '../../src/agent/multi/DelegationService';
import { IndexedDbDelegationLogStore, openDelegationDatabase, type DelegationLogStore, type LogCommit } from '../../src/agent/multi/durableLog';
import { adr014Roles, ADR014_LEASE_TTL_MS, ADR014_SIMULATION_OPTIONS } from '../../src/agent/multi/defaults';
import { reconcileLog } from '../../src/agent/multi/reconcile';
import { checkInvariants } from '../../src/agent/multi/invariants';
import { remaining } from '../../src/agent/multi/budget';
import type { LogEntry } from '../../src/agent/multi/simulation';
import type { CapabilityGrant } from '../../src/agent/multi/types';
import { ACTIVE_STATUSES, TERMINAL_STATUSES, type CompletionRequest, type CompletionResponse, type ModelProvider, type TaskRecord } from '../../src/agent/types';
import { redactUrlsInText } from '../../src/security/audit/AuditLog';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { AuditEntry } from '../../src/shared/types/messages';
import { AgentError, type ActionResult, type PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../../src/shared/types/settings';
import { el, fail, ok } from '../agent/helpers';

/* ------------------------------------------------------------------ */
/* Deterministic randomness                                             */
/* ------------------------------------------------------------------ */

/** mulberry32: small, fast, deterministic. */
class Rng {
  constructor(private s: number) {}
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(xs: readonly T[]): T {
    return xs[this.int(xs.length)]!;
  }
}

/* ------------------------------------------------------------------ */
/* Synthetic secrets and faults                                         */
/* ------------------------------------------------------------------ */

/** Must never appear in the audit log (redaction). Obviously synthetic. */
const SECRET = 'SyntheticSecret0000';
const SECRET_URL = `https://user0000:${SECRET}@synthetic.example/page?access_token=${SECRET}`;

/** One provider error per M8 provider class (classifyProviderError). The messages carry a secret URL. */
const PROVIDER_FAULTS: ReadonlyArray<{ cls: string; make: () => unknown }> = [
  { cls: 'provider_not_configured', make: () => new AgentError('PROVIDER_NOT_CONFIGURED', 'Synthetic: no provider configured.') },
  { cls: 'provider_offline', make: () => new AgentError('MODEL_ERROR', `Synthetic offline calling ${SECRET_URL}`, true, { reason: 'offline' }) },
  { cls: 'provider_timeout', make: () => new AgentError('MODEL_ERROR', 'Synthetic timeout.', true, { reason: 'timeout' }) },
  { cls: 'provider_auth', make: () => new AgentError('MODEL_ERROR', `Synthetic 401 from ${SECRET_URL}`, false, { status: 401 }) },
  { cls: 'provider_missing_model', make: () => new AgentError('MODEL_ERROR', 'Synthetic 404 model.', false, { status: 404 }) },
  { cls: 'provider_rate_limited', make: () => new AgentError('MODEL_ERROR', 'Synthetic 429.', true, { status: 429 }) },
  { cls: 'provider_unavailable', make: () => new AgentError('MODEL_ERROR', 'Synthetic 503.', true, { status: 503 }) },
  { cls: 'provider_context_overflow', make: () => new AgentError('MODEL_ERROR', 'Synthetic: maximum context length exceeded.', false, { status: 400 }) },
  { cls: 'provider_invalid_output', make: () => new AgentError('MODEL_ERROR', 'Synthetic invalid JSON.', true, { reason: 'invalid_json' }) },
  { cls: 'provider_cancelled', make: () => new AgentError('MODEL_ERROR', 'Synthetic cancelled.', true, { reason: 'cancelled' }) },
  { cls: 'internal', make: () => new Error(`Synthetic unexpected provider error at ${SECRET_URL}`) },
];

/** Action failures covering every M8 action class (classifyActionResult). */
const WRITE_FAULTS = ['TIMEOUT', 'CONTENT_SCRIPT_UNAVAILABLE', 'INTERNAL', 'POLICY_BLOCKED', 'TAB_NOT_OWNED', 'PERMISSION_REQUIRED', 'APPROVAL_REJECTED', 'APPROVAL_STALE', 'TARGET_NOT_FOUND', 'TAB_NOT_FOUND', 'RESTRICTED_PAGE', 'TARGET_OCCLUDED', 'NAVIGATION_FAILED'] as const;
const READ_FAULTS = ['TIMEOUT', 'TARGET_NOT_FOUND', 'NAVIGATION_FAILED', 'INTERNAL', 'BUDGET_EXCEEDED'] as const;
/** A failed write with these codes may have taken effect (uncertain_effect). */
const POSSIBLE_EFFECT = new Set(['TIMEOUT', 'CONTENT_SCRIPT_UNAVAILABLE', 'INTERNAL', 'NAVIGATION_FAILED']);

const WRITE_TYPES = new Set(['click', 'type', 'select', 'pressKey', 'navigate', 'scroll', 'hover', 'check', 'uncheck', 'submit']);
const isWrite = (a: BrowserAction) => WRITE_TYPES.has(a.type);

/* ------------------------------------------------------------------ */
/* Mock model                                                           */
/* ------------------------------------------------------------------ */

type Call = { name: string; args?: Record<string, unknown> };
const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

/** Helper instructions per coordinator scenario. The reader's carries a secret URL (must never reach the audit log). */
const SCENARIOS = {
  'COORD-R': { role: 'reader', required: false, instruction: `READER: read the synthetic value at ${SECRET_URL}` },
  'COORD-RQ': { role: 'reader', required: true, instruction: 'READER: read the required synthetic value' },
  'COORD-W': { role: 'writer', required: false, instruction: 'WRITER: click Save on the synthetic page' },
  'COORD-L': { role: 'reader', required: false, instruction: 'LOOPER: keep reading the synthetic page' },
} as const;
type Scenario = keyof typeof SCENARIOS;

function act(goal: string, text: string, tools: string[]): Call {
  const history = text.split('RECENT HISTORY')[1]?.split('\n\n')[0] ?? '';
  const actions = (history.match(/ ACTION /g) ?? []).length;
  const scenario = (Object.keys(SCENARIOS) as Scenario[]).sort((a, b) => b.length - a.length).find((k) => goal.startsWith(k));
  if (scenario) {
    if (/helper_s1_/.test(text)) return { name: 'step_done', args: { evidence: 'The helper value is in VALUES.' } };
    if (/Delegated .* waiting for it\.|failed|was stopped|Decision recorded|completed\. |refused \(/.test(history) || /refused \(/.test(text)) return { name: 'step_done', args: { evidence: 'Helper outcome noted.' } };
    const s = SCENARIOS[scenario];
    return tools.includes('delegate_task') ? { name: 'delegate_task', args: { role: s.role, instruction: s.instruction, required: s.required } } : { name: 'give_up', args: { reason: 'delegate_task not offered' } };
  }
  if (goal.startsWith('READER')) {
    if (!/chars read/.test(text)) return { name: 'extract_text', args: {} };
    if (!/"value"/.test(text)) return { name: 'remember', args: { key: 'value', value: 'Synthetic value 0000' } };
    return { name: 'step_done', args: { evidence: 'Read the synthetic value.' } };
  }
  if (goal.startsWith('WRITER')) return actions === 0 ? { name: 'click', args: { ref: 'e1' } } : { name: 'step_done', args: { evidence: 'Clicked Save; verified.' } };
  if (goal.startsWith('LOOPER')) return { name: 'extract_text', args: {} };
  return { name: 'give_up', args: { reason: 'no actor' } };
}

/* ------------------------------------------------------------------ */
/* World (persistent) and generations (one per worker lifetime)         */
/* ------------------------------------------------------------------ */

interface CrashPlan {
  /** Crash at this commit of the generation (1-based), before or after it reaches the store. */
  commit?: { n: number; phase: 'before' | 'after' };
  /** Crash in the next page write: before the browser applies it, or after. */
  midWrite?: 'before' | 'after';
}

interface Stats {
  restarts: number;
  commitCrashes: Record<'before' | 'after', number>;
  midWriteCrashes: Record<'before' | 'after', number>;
  providerFaults: Set<string>;
  actionFaults: Set<string>;
  uncertainSeen: number;
  decisions: number;
  stops: number;
  midRunStops: number;
  refusals: Set<string>;
  probes: number;
  clockJumps: number;
  steps: number;
  tasks: number;
  writes: number;
}

const newStats = (): Stats => ({ restarts: 0, commitCrashes: { before: 0, after: 0 }, midWriteCrashes: { before: 0, after: 0 }, providerFaults: new Set(), actionFaults: new Set(), uncertainSeen: 0, decisions: 0, stops: 0, midRunStops: 0, refusals: new Set(), probes: 0, clockJumps: 0, steps: 0, tasks: 0, writes: 0 });

let dbCounter = 0;

class World {
  readonly repo = new MemoryTaskRepository();
  readonly store: IndexedDbDelegationLogStore;
  readonly audit: AuditEntry[] = [];
  readonly violations: string[] = [];
  readonly stats = newStats();
  clock = 1_000;
  /** Tabs where a page write's outcome is unknown and the user has not decided; any page write there is a violation. */
  readonly writeBlocked = new Map<number, string>();
  settings: Settings;
  gen!: Generation;

  constructor(
    readonly seed: number,
    readonly rng: Rng,
    readonly faults: { provider: number; action: number; midRunStop: number },
    maxActions: number,
  ) {
    const name = `delegation-fault-${seed}-${++dbCounter}`;
    let db: Promise<IDBDatabase> | undefined;
    this.store = new IndexedDbDelegationLogStore(() => (db ??= openDelegationDatabase(name)));
    this.settings = mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous', agent: { delegation: { enabled: true }, maxActionsPerTask: maxActions } });
    this.gen = new Generation(this, {});
  }

  now = () => (this.clock += 10);

  block(tab: number, why: string): void {
    if (!this.writeBlocked.has(tab)) this.writeBlocked.set(tab, why);
  }

  /** The user decided about a task (continue, stop): its tree's tab may be written again. */
  decided(t: Pick<TaskRecord, 'tabId'>): void {
    this.stats.decisions++;
    if (t.tabId !== undefined) this.writeBlocked.delete(t.tabId);
  }

  violation(what: string): void {
    this.violations.push(`[seed ${this.seed}, step ${this.stats.steps}] ${what}`);
  }

  /** The worker stops: a new generation over the same stores; interrupted tasks are recovered. */
  async restart(): Promise<void> {
    const old = this.gen;
    old.kill();
    await old.orch.settled();
    await Promise.allSettled(old.background);
    this.stats.restarts++;
    this.gen = new Generation(this, {});
    await this.gen.orch.recover();
    // What is held now is read back from the stores (a decision the old worker was making may have been lost with it).
    this.writeBlocked.clear();
    // Nothing continues on its own after a restart.
    for (const t of await this.repo.list(500)) if (ACTIVE_STATUSES.includes(t.status)) this.violation(`task ${t.id} is ${t.status} right after recover()`);
    // An uncertain command, or an interrupted page write, blocks writes until the user decides.
    for (const t of await this.repo.list(500)) {
      if (t.inFlight && !t.inFlight.idempotent && !TERMINAL_STATUSES.includes(t.status) && t.tabId !== undefined) this.block(t.tabId, `the interrupted write of ${t.id}`);
      if (t.delegation && !t.delegation.parentTaskId) {
        const view = (await this.gen.orch.delegationView(t.id).catch(() => null)) as { uncertain: { seq: number; resources: string[] }[] } | null;
        for (const u of view?.uncertain ?? []) {
          this.stats.uncertainSeen++;
          // A held tab; an uncertain delegation (no resource) holds the tree's tab, where its helper would write.
          const tabs = u.resources.filter((r) => r.startsWith('tab:')).map((r) => Number(r.slice(4)));
          for (const tab of tabs.length ? tabs : t.tabId !== undefined ? [t.tabId] : []) this.block(tab, `uncertain delegation command #${u.seq} of ${t.id}`);
        }
      }
    }
  }
}

/** A repository that drops writes once its generation is dead. */
class GenRepo implements TaskRepository {
  constructor(
    private readonly inner: TaskRepository,
    private readonly gen: Generation,
  ) {}
  get(id: string) {
    return this.inner.get(id);
  }
  list(limit?: number) {
    return this.inner.list(limit);
  }
  async put(task: TaskRecord) {
    if (this.gen.dead) throw new Error('synthetic: worker stopped');
    await this.inner.put(task);
  }
  async delete(id: string) {
    if (this.gen.dead) throw new Error('synthetic: worker stopped');
    await this.inner.delete(id);
  }
}

/** The delegation log as one generation sees it; crashes at a planned commit. */
class GenStore implements DelegationLogStore {
  commits = 0;
  constructor(
    private readonly inner: DelegationLogStore,
    private readonly gen: Generation,
  ) {}
  load(logId: string) {
    if (this.gen.dead) return Promise.reject(new Error('synthetic: worker stopped'));
    return this.inner.load(logId);
  }
  delete(logId: string) {
    return this.inner.delete(logId);
  }
  async commit(logId: string, changes: LogCommit) {
    if (this.gen.dead) throw new Error('synthetic: worker stopped');
    this.commits++;
    const plan = this.gen.plan.commit;
    if (plan && plan.n === this.commits && plan.phase === 'before') {
      this.gen.world.stats.commitCrashes.before++;
      this.gen.kill();
      throw new Error('synthetic: worker stopped before the commit');
    }
    await this.inner.commit(logId, changes);
    if (plan && plan.n === this.commits && plan.phase === 'after') {
      this.gen.world.stats.commitCrashes.after++;
      this.gen.kill();
      throw new Error('synthetic: worker stopped after the commit');
    }
  }
}

class Generation {
  dead = false;
  readonly orch: ExecutionOrchestrator;
  readonly service: DelegationService;
  readonly logStore: GenStore;
  /** Fire-and-forget work started from inside a run (user stops at random points). */
  readonly background: Promise<unknown>[] = [];

  constructor(
    readonly world: World,
    public plan: CrashPlan,
  ) {
    const w = world;
    this.logStore = new GenStore(w.store, this);
    this.service = new DelegationService({
      store: () => this.logStore,
      now: w.now,
      audit: async (e) => {
        if (this.dead) throw new Error('synthetic: worker stopped');
        w.audit.push(structuredClone(e));
      },
      redact: redactUrlsInText,
    });
    const gen = this;
    const model: ModelProvider = {
      async complete(req: CompletionRequest): Promise<CompletionResponse> {
        if (gen.dead) throw new Error('synthetic: worker stopped');
        const names = (req.tools ?? []).map((t) => t.name);
        const last = req.messages.at(-1)?.content;
        const text = typeof last === 'string' ? last : '';
        if (w.rng.chance(w.faults.provider)) {
          const f = w.rng.pick(PROVIDER_FAULTS);
          w.stats.providerFaults.add(f.cls);
          throw f.make();
        }
        gen.maybeStopMidRun();
        if (names.includes('submit_task')) return reply('submit_task', { goal: text.match(/Instruction:\n(.*)/)?.[1]?.trim() ?? 'x', inputs: {}, constraints: [], success_criteria: [] });
        if (names.includes('submit_plan')) return reply('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: 'Do it' }] });
        if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Synthetic summary.' } };
        const goal = text.match(/^TASK GOAL: (.*)$/m)?.[1] ?? '';
        const c = act(goal, text, names);
        return reply(c.name, c.args ?? {});
      },
    };
    this.orch = new ExecutionOrchestrator({
      repo: new GenRepo(w.repo, this),
      executeAction: async (a) => this.execute(a),
      getProvider: async () => model,
      getSettings: async () => w.settings,
      getTab: async () => undefined,
      cancelApprovals: () => undefined,
      emit: () => undefined,
      keepAlive: () => () => undefined,
      sleep: async () => undefined,
      now: w.now,
      delegation: this.service,
    });
  }

  kill(): void {
    this.dead = true;
  }

  /** A user stop at a random point of a run (not awaited: the run is still on the stack). */
  maybeStopMidRun(): void {
    const w = this.world;
    if (!w.rng.chance(w.faults.midRunStop)) return;
    w.stats.midRunStops++;
    this.background.push(
      (async () => {
        const live = (await w.repo.list(500)).filter((t) => !TERMINAL_STATUSES.includes(t.status));
        if (!live.length || this.dead) return;
        const t = w.rng.pick(live.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)));
        await this.orch.stop(t.id);
        w.decided(t); // the user decided (stop)
      })().catch(() => undefined),
    );
  }

  private async execute(a: BrowserAction): Promise<ActionResult> {
    const w = this.world;
    if (this.dead) throw new Error('synthetic: worker stopped');
    if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
    this.maybeStopMidRun();
    if (isWrite(a)) {
      if (this.plan.midWrite === 'before') {
        w.stats.midWriteCrashes.before++;
        this.plan = {};
        this.kill();
        throw new Error('synthetic: worker stopped before the write');
      }
      const blocked = a.tabId !== undefined ? w.writeBlocked.get(a.tabId) : undefined;
      if (blocked) w.violation(`page write ${a.type} on tab ${a.tabId} dispatched while ${blocked} awaits the user's decision`);
      w.stats.writes++;
      if (this.plan.midWrite === 'after') {
        // The browser applied it; the worker stopped before the result came back.
        w.stats.midWriteCrashes.after++;
        this.plan = {};
        this.kill();
        if (a.tabId !== undefined) w.block(a.tabId, 'a write interrupted after the browser applied it');
        throw new Error('synthetic: worker stopped after the write');
      }
      if (w.rng.chance(w.faults.action)) {
        const code = w.rng.pick(WRITE_FAULTS);
        w.stats.actionFaults.add(code);
        if (POSSIBLE_EFFECT.has(code) && a.tabId !== undefined) w.block(a.tabId, `a ${code} write`);
        return fail(a, code);
      }
      return ok(a);
    }
    if (w.rng.chance(w.faults.action)) {
      const code = w.rng.pick(READ_FAULTS);
      w.stats.actionFaults.add(code);
      if (code === 'BUDGET_EXCEEDED') throw new AgentError('BUDGET_EXCEEDED', 'Synthetic budget exhausted.', false);
      return fail(a, code, code === 'TIMEOUT');
    }
    if (a.type === 'extractText') return ok(a, 'not_applicable', { text: 'Synthetic value 0000' });
    return ok(a);
  }
}

const snapshot = (): PageSnapshot => ({
  url: 'https://synthetic.example/page',
  title: 'Synthetic page',
  documentId: 'd1',
  viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 },
  elements: [el({ ref: 'e1', name: 'Save' })],
  truncated: 0,
  frames: [],
  headings: [],
});

/* ------------------------------------------------------------------ */
/* Oracle                                                               */
/* ------------------------------------------------------------------ */

function scopeOfGrant(g: CapabilityGrant) {
  return { tools: [...g.tools], effects: [...g.effects], ...(g.domains !== undefined && { domains: [...g.domains] }), tabs: [...g.tabs], resources: [...g.resources], executionMode: g.executionMode };
}

/** No acquire may issue a fence for a resource held by an unresolved uncertain command (scanned over the durable log, independently of checkInvariants). */
function leaseReissueViolations(entries: readonly LogEntry[], uncertainResources: Map<number, string[]>): string[] {
  const out: string[] = [];
  const open = new Map<number, string[]>();
  for (const e of [...entries].sort((a, b) => a.seq - b.seq)) {
    const c = e.command;
    if (c.type === 'acquire' && e.outcome === 'applied') {
      for (const [seq, res] of open) if (res.includes(c.resource)) out.push(`acquire #${e.seq} of ${c.resource} while uncertain #${seq} holds it`);
    }
    if (c.type === 'resolveUncertain' && e.outcome === 'applied') open.delete(c.seq);
    if (e.outcome === 'uncertain' || (e.outcome === 'applied' && uncertainResources.has(e.seq))) open.set(e.seq, uncertainResources.get(e.seq) ?? []);
  }
  return out;
}

async function checkWorld(w: World): Promise<void> {
  const tasks = await w.repo.list(500);
  const roots = tasks.filter((t) => t.delegation && !t.delegation.parentTaskId);
  for (const root of roots) {
    const entries = await w.store.load(root.id);
    if (!entries.length) continue;
    const first = entries.find((e) => e.command.type === 'createRoot')?.command;
    if (first?.type !== 'createRoot') {
      // A crash can leave a log holding only the clock tick before its createRoot.
      if (entries.some((e) => e.command.type !== 'tick')) w.violation(`log of ${root.id} has commands but no createRoot`);
      continue;
    }
    let r;
    try {
      r = reconcileLog(adr014Roles(scopeOfGrant(first.grant)), entries, ADR014_SIMULATION_OPTIONS);
    } catch (e) {
      w.violation(`log of ${root.id} does not replay: ${String(e)}`);
      continue;
    }
    for (const v of checkInvariants(r.sim)) w.violation(`invariant (${root.id}): ${v}`);
    // A tree never completes while a decision about an uncertain command is still pending.
    if (r.sim.agents.get(root.id)?.status === 'completed' && r.sim.uncertain.size) w.violation(`tree of ${root.id} completed with uncertain command(s) #${[...r.sim.uncertain.keys()].join(', #')} undecided`);
    // Budgets never go negative; nothing is spent beyond what was granted.
    for (const a of r.sim.agents.values()) {
      const left = remaining(a.budget);
      for (const k of ['actions', 'modelCalls', 'activeMs'] as const) if (left[k] < 0) w.violation(`agent ${a.id} has ${k} remaining ${left[k]}`);
    }
    // Every uncertain record's resources, open or since resolved (rebuilt from the reconciled sim and the log).
    const resources = new Map<number, string[]>();
    for (const u of r.sim.uncertain.values()) resources.set(u.seq, u.resources);
    for (const e of r.sim.log) {
      if (e.outcome !== 'uncertain') continue;
      const c = e.command;
      if (!resources.has(e.seq)) resources.set(e.seq, 'resource' in c && typeof c.resource === 'string' ? [c.resource] : []);
    }
    for (const v of leaseReissueViolations(r.sim.log, resources)) w.violation(v);
    // A helper task never uses more than its reserved budget.
    for (const h of tasks.filter((t) => t.delegation?.treeId === root.id && t.delegation.parentTaskId)) {
      const b = h.delegation!.budget ?? DELEGATED_CHILD_BUDGET;
      if (h.stats.actions > b.actions) w.violation(`helper ${h.id} used ${h.stats.actions} actions of ${b.actions}`);
      if (h.stats.modelCalls > b.modelCalls + 1) w.violation(`helper ${h.id} used ${h.stats.modelCalls} model calls of ${b.modelCalls}`);
    }
  }
  // Audit: no invariant violation, no unredacted secret or credential URL.
  for (const e of w.audit) {
    if (e.errorCode === 'DELEGATION_INVARIANT') w.violation(`audited invariant violation: ${JSON.stringify(e.action)}`);
    const s = JSON.stringify(e);
    if (s.includes(SECRET)) w.violation(`audit entry leaks a secret: ${s.slice(0, 200)}`);
    if (/https?:\/\/[^\s"]*[?&](access_token|api_key|token)=(?!\[?redacted)/i.test(s)) w.violation(`audit entry has an unredacted token URL: ${s.slice(0, 200)}`);
  }
}

/* ------------------------------------------------------------------ */
/* Driver: the user's side, at random                                   */
/* ------------------------------------------------------------------ */

const swallow = (w: World) => (e: unknown) => {
  if (e instanceof AgentError) w.stats.refusals.add(e.code);
  return undefined;
};

async function userStep(w: World, opts: { maxTasks: number; probes: boolean }): Promise<void> {
  const g = w.gen;
  const rng = w.rng;
  const tasks = (await w.repo.list(500)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const live = tasks.filter((t) => !TERMINAL_STATUSES.includes(t.status));

  // Faults that are not user actions.
  if (rng.chance(0.15)) {
    w.clock += rng.pick([1_000, ADR014_LEASE_TTL_MS.tab - 5, ADR014_LEASE_TTL_MS.tab + 1, 5 * 60_000]);
    w.stats.clockJumps++;
  }
  if (rng.chance(0.12)) g.plan = { commit: { n: g.logStore.commits + 1 + rng.int(8), phase: rng.chance(0.5) ? 'before' : 'after' } };
  else if (rng.chance(0.08)) g.plan = { midWrite: rng.chance(0.5) ? 'before' : 'after' };

  if (opts.probes && rng.chance(0.1)) {
    // Lease contention: an agent of a tree asks for its tab's write lease out of turn (as a slow or second writer would).
    const root = tasks.find((t) => t.delegation && !t.delegation.parentTaskId && !TERMINAL_STATUSES.includes(t.status));
    if (root) {
      const agents = tasks.filter((t) => t.delegation?.treeId === root.id);
      const agent = rng.pick(agents);
      const view = (await g.service.view(root.id).catch(() => undefined)) ?? undefined;
      const tab = root.tabId ?? 1;
      const res = await g.service.beforeAction(root.id, agent.id, { type: 'click', target: { ref: 'e1' }, tabId: tab }).catch(() => undefined);
      w.stats.probes++;
      if (res && !res.ok) w.stats.refusals.add(res.refusal.code);
      if (res?.ok && view?.quarantined.includes(`tab:${tab}`)) w.violation(`probe write lease granted on quarantined tab:${tab}`);
    }
  }

  if (!live.length || (live.length < 2 && rng.chance(0.05))) {
    if (w.stats.tasks >= opts.maxTasks) return;
    const used = new Set(live.map((t) => t.tabId));
    const tabId = [1, 2, 3].find((x) => !used.has(x));
    if (tabId === undefined) return;
    const scenario = rng.pick<Scenario>(['COORD-W', 'COORD-W', 'COORD-W', 'COORD-R', 'COORD-RQ', 'COORD-L']);
    // Budget exhaustion: some tasks start with a run budget too small to delegate (DELEGATED_CHILD_BUDGET is 20 actions).
    w.settings = mergeSettings(w.settings, { agent: { maxActionsPerTask: rng.pick([8, 24, 60, 60]) } });
    w.stats.tasks++;
    await g.orch.start({ instruction: `${scenario}: synthetic task ${w.stats.tasks}`, tabId }).catch(swallow(w));
    return;
  }

  const t = rng.pick(live);
  const decided = () => w.decided(t);
  if (rng.chance(0.08)) {
    w.stats.stops++;
    await g.orch.stop(t.id).then(decided, swallow(w));
    return;
  }
  switch (t.status) {
    case 'awaiting_plan_approval':
      await g.orch.approvePlan(t.id, rng.chance(0.9)).catch(swallow(w));
      return;
    case 'awaiting_user': {
      const p = t.pending;
      if (p?.kind === 'uncertain_resume') {
        await g.orch.answer(t.id, rng.chance(0.6) ? 'continue: I checked the page' : 'stop').then(decided, swallow(w));
        return;
      }
      if (p?.kind === 'question' && p.uncertainSeq !== undefined) {
        const decision = rng.chance(0.6) ? 'continue' : 'stop';
        const call = rng.chance(0.5) ? g.orch.answer(t.id, decision) : g.orch.resolveDelegationUncertain(t.id, p.uncertainSeq, decision);
        await call.then(decided, swallow(w));
        return;
      }
      if (rng.chance(0.15)) {
        await g.orch.answer(t.id, 'whatever').catch(swallow(w));
        return;
      }
      await g.orch.answer(t.id, 'Synthetic answer: go on').catch(swallow(w));
      return;
    }
    case 'paused':
      await g.orch.resume(t.id).catch(swallow(w));
      return;
    default:
      // A task left active with no run (should not happen after recover) is stopped.
      await g.orch.stop(t.id).catch(swallow(w));
  }
}

async function runSeed(seed: number, steps: number): Promise<World> {
  const rng = new Rng(seed);
  const w = new World(seed, rng, { provider: 0.05, action: 0.25, midRunStop: 0.02 }, 60);
  for (let i = 0; i < steps; i++) {
    w.stats.steps = i + 1;
    if (rng.chance(0.06)) w.gen.kill(); // worker restart while idle (or between user steps)
    if (!w.gen.dead) await userStep(w, { maxTasks: 30, probes: true });
    await w.gen.orch.settled();
    await Promise.allSettled(w.gen.background);
    if (w.gen.dead) await w.restart();
    await checkWorld(w);
    if (w.violations.length) {
      const named = /(task_[a-z0-9]+)/.exec(w.violations[0]!)?.[1];
      const dump = named && (await w.repo.get(named))?.delegation?.treeId;
      if (process.env.FI_DUMP && dump) {
        for (const t of (await w.repo.list(500)).sort((a, b) => a.createdAt - b.createdAt)) {
          if (t.delegation?.treeId !== dump) continue;
          process.stdout.write(`\nTASK ${t.id} ${t.delegation?.role} ${t.status} ${JSON.stringify(t.pending ?? null)}\n  ${t.log.map((e) => `${e.at} ${e.kind}: ${e.text.slice(0, 200)}`).join('\n  ')}\n`);
        }
        const entries = await w.store.load(dump);
        process.stdout.write(`\nLOG\n${entries.map((e) => `${e.seq} @${e.at} ${JSON.stringify(e.command).slice(0, 160)} -> ${e.outcome} ${e.refusal ?? ''}`).join('\n')}\n`);
      }
      break;
    }
  }
  // Reconciliation is idempotent: one more restart changes nothing that the oracle can see.
  await w.restart();
  await checkWorld(w);
  return w;
}

/* ------------------------------------------------------------------ */
/* Every command boundary of one scenario                               */
/* ------------------------------------------------------------------ */

/** A writer delegation run to completion with a crash at a chosen point, then driven by a user who always continues. */
async function boundaryRun(plan: CrashPlan, seed: number): Promise<World> {
  const w = new World(seed, new Rng(seed), { provider: 0, action: 0, midRunStop: 0 }, 60);
  w.gen.plan = plan;
  w.stats.tasks++;
  await w.gen.orch.start({ instruction: 'COORD-W: synthetic boundary task', tabId: 1 });
  for (let i = 0; i < 25; i++) {
    w.stats.steps = i + 1;
    await w.gen.orch.settled();
    if (w.gen.dead) await w.restart();
    await checkWorld(w);
    if (w.violations.length) break;
    const live = (await w.repo.list(500)).filter((t) => !TERMINAL_STATUSES.includes(t.status)).sort((a, b) => a.createdAt - b.createdAt);
    if (!live.length) break;
    // Act on the newest task that needs the user (a helper before its coordinator).
    const t = live.find((x) => x.status === 'awaiting_user' || x.status === 'awaiting_plan_approval') ?? live.at(-1)!;
    const g = w.gen;
    if (t.status === 'awaiting_plan_approval') await g.orch.approvePlan(t.id, true).catch(swallow(w));
    else if (t.status === 'awaiting_user') {
      await g.orch.answer(t.id, 'continue').then(() => w.decided(t), swallow(w));
    } else if (t.status === 'paused') {
      // Resume helpers first; a coordinator waiting for one refuses.
      const helper = live.find((x) => x.status === 'paused' && x.delegation?.parentTaskId);
      await g.orch.resume((helper ?? t).id).catch(swallow(w));
    } else await g.orch.stop(t.id).catch(swallow(w));
  }
  return w;
}

/**
 * CI seeds. To explore more (not run in CI): FI_SEEDS=<count> [FI_BASE=<first seed>] FI_TIMEOUT=<ms>;
 * to reproduce one: FI_SEED=<seed> FI_DUMP=1 (prints the failing tree's tasks and durable log).
 */
const SEEDS = process.env.FI_SEEDS ? Array.from({ length: Number(process.env.FI_SEEDS) }, (_, i) => Number(process.env.FI_BASE ?? 1000) + i) : process.env.FI_SEED ? [Number(process.env.FI_SEED)] : [11, 23, 37, 41, 59, 73, 89, 97, 101, 113];
const STEPS = 150;

describe('delegation fault injection (M10 gate 6)', () => {
  beforeEach(() => {
    // The runtime logs every injected failure; keep the test output readable.
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  });

  it(`seeded runs: ${SEEDS.length} seeds × ${STEPS} steps with restarts, provider/action faults, lease and budget faults and user stops; invariants hold after every step`, async () => {
    const all: World[] = [];
    for (const seed of SEEDS) {
      const w = await runSeed(seed, STEPS);
      expect(w.violations, `seed ${seed}`).toEqual([]);
      all.push(w);
    }
    // The suite really exercised every fault family.
    const sum = (f: (s: Stats) => number) => all.reduce((n, w) => n + f(w.stats), 0);
    const union = (f: (s: Stats) => Set<string>) => new Set(all.flatMap((w) => [...f(w.stats)]));
    expect(sum((s) => s.restarts)).toBeGreaterThan(SEEDS.length);
    expect(sum((s) => s.commitCrashes.before)).toBeGreaterThan(0);
    expect(sum((s) => s.commitCrashes.after)).toBeGreaterThan(0);
    expect(sum((s) => s.midWriteCrashes.before + s.midWriteCrashes.after)).toBeGreaterThan(0);
    // Every M8 provider class, and action failures of every action class (uncertain, policy, permission, user decision,
    // stale approval, targeting, tab gone, transient, navigation, internal, budget).
    expect([...union((s) => s.providerFaults)].sort()).toEqual(PROVIDER_FAULTS.map((f) => f.cls).sort());
    expect(union((s) => s.actionFaults).size).toBeGreaterThanOrEqual(10);
    expect(sum((s) => s.uncertainSeen)).toBeGreaterThan(0);
    expect(sum((s) => s.decisions)).toBeGreaterThan(0);
    expect(sum((s) => s.stops + s.midRunStops)).toBeGreaterThan(0);
    expect(sum((s) => s.probes)).toBeGreaterThan(0);
    expect(sum((s) => s.clockJumps)).toBeGreaterThan(0);
    expect(sum((s) => s.writes)).toBeGreaterThan(0);
  }, Number(process.env.FI_TIMEOUT ?? 60_000));

  it('a restart at every log-commit boundary of a writer delegation (before and after each commit) and in the middle of its page write', async () => {
    // Count the commits of a fault-free run.
    const clean = await boundaryRun({}, 1);
    expect(clean.violations).toEqual([]);
    const commits = clean.gen.logStore.commits;
    expect(commits).toBeGreaterThan(10);
    const root = (await clean.repo.list(500)).find((t) => !t.delegation?.parentTaskId)!;
    expect(root.status).toBe('completed');

    let runs = 0;
    let uncertain = 0;
    for (let n = 1; n <= commits; n++) {
      for (const phase of ['before', 'after'] as const) {
        const w = await boundaryRun({ commit: { n, phase } }, 1000 + n);
        runs++;
        expect(w.violations, `crash ${phase} commit ${n}`).toEqual([]);
        expect(w.stats.restarts, `crash ${phase} commit ${n}`).toBeGreaterThanOrEqual(1);
        uncertain += w.stats.uncertainSeen;
        // The user always continues (or resumes): every task ends, so nothing is left stuck after the restart.
        const tasks = await w.repo.list(500);
        expect(tasks.map((t) => [t.delegation?.role, t.status]).filter(([, st]) => !TERMINAL_STATUSES.includes(st as never)), `crash ${phase} commit ${n}`).toEqual([]);
        // The click reached the page at most once.
        expect(w.stats.writes, `crash ${phase} commit ${n}`).toBeLessThanOrEqual(1);
      }
    }
    expect(runs).toBe(commits * 2);
    expect(uncertain).toBeGreaterThan(0);

    for (const midWrite of ['before', 'after'] as const) {
      const w = await boundaryRun({ midWrite }, 77);
      expect(w.violations, `mid-write ${midWrite}`).toEqual([]);
      expect(w.stats.midWriteCrashes[midWrite]).toBe(1);
      const tasks = await w.repo.list(500);
      const helper = tasks.find((t) => t.delegation?.parentTaskId)!;
      // The click was in flight: on Resume the helper asks the user (M5 uncertain_resume), and only their "continue" lets it go on.
      // Before: the click never reached the page; after: it did, once. The model, told the outcome is unknown, did not repeat it.
      expect(w.stats.writes, `mid-write ${midWrite}`).toBe(midWrite === 'before' ? 0 : 1);
      expect(helper.log.some((e) => e.text.startsWith('Confirmed: continue after "Click ref=e1" (outcome unknown)'))).toBe(true);
      expect(helper.status).toBe('completed');
    }
  }, Number(process.env.FI_TIMEOUT ?? 60_000));
});
