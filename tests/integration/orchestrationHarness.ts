/**
 * Deterministic certification harness for expanded research orchestration
 * (#42). It drives the real orchestration modules — registry (#28), master
 * prompt library (#30), rollover (#31), assignment protocol (#35), scheduler
 * and leases (#36) — against a simulated coordinator and simulated
 * researchers. Nothing touches a browser, network or real account.
 *
 * An independent oracle records every dispatch and checks the invariants
 * separately from the code under test.
 */
import { ASSIGNMENT_PROTOCOL, newWaveNonce, parseWaveEnvelope, type WaveEnvelope } from '../../src/research/orchestration/assignmentProtocol';
import { MemoryLeaseStore, type LeaseStore } from '../../src/research/orchestration/leases';
import { MemoryPromptStore, PromptLibrary, DEFAULT_MASTER_TEMPLATE, renderMasterPrompt } from '../../src/research/orchestration/promptLibrary';
import { snapshotRoster, type RegistryProject, type RosterSnapshot } from '../../src/research/orchestration/registry';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemoryRolloverStore, RolloverManager, type PendingWork } from '../../src/research/orchestration/rollover';
import {
  DEFAULT_SCHEDULER_CONFIG,
  MemorySchedulerStateStore,
  acquireForPlan,
  commitDispatch,
  emptySchedulerState,
  enqueueWave,
  markFinished,
  planDispatch,
  type SchedulerConfig,
  type SchedulerState,
} from '../../src/research/orchestration/scheduler';
import { FOLDER_ID, T0, chatgptUrl } from '../orchestrationFixtures';

export interface DispatchRecord {
  at: number;
  projectId: string;
  waveId: string;
  assignmentId: string;
  agentId: string;
  conversationKey: string;
  fencingToken: number;
  coordinatorGeneration: number;
}

/** Independent oracle: what actually reached a (simulated) conversation. */
export class Oracle {
  readonly dispatches: DispatchRecord[] = [];
  readonly nexts: { projectId: string; waveId: string; generation: number; at: number }[] = [];
  readonly violations: string[] = [];
  private readonly active = new Map<string, string>();

  dispatch(r: DispatchRecord): void {
    const key = `${r.projectId}/${r.waveId}/${r.assignmentId}`;
    if (this.dispatches.some((d) => `${d.projectId}/${d.waveId}/${d.assignmentId}` === key)) this.violations.push(`duplicate dispatch ${key}`);
    const holder = this.active.get(r.conversationKey);
    if (holder) this.violations.push(`conversation ${r.conversationKey} used concurrently by ${holder} and ${key}`);
    this.active.set(r.conversationKey, key);
    this.dispatches.push(r);
  }
  finish(conversationKey: string): void {
    this.active.delete(conversationKey);
  }
  /** Every required researcher of the roster got work in the wave, every dispatch was to a roster member. */
  checkWave(roster: RosterSnapshot): void {
    const sent = this.dispatches.filter((d) => d.projectId === roster.projectId && d.waveId === roster.waveId);
    const members = new Map(roster.agents.map((a) => [a.agentId, a]));
    for (const d of sent) {
      const m = members.get(d.agentId);
      if (!m) this.violations.push(`${d.assignmentId} sent to non-member ${d.agentId}`);
      else if (m.conversationKey !== d.conversationKey) this.violations.push(`${d.assignmentId} sent to the wrong conversation`);
    }
    for (const a of roster.agents) if (a.required && !sent.some((d) => d.agentId === a.agentId)) this.violations.push(`required ${a.agentId} got no work in ${roster.waveId}`);
  }
}

/** A coordinator that answers "Next" with one assignment per roster member (and optional extras). */
export function coordinatorReply(roster: RosterSnapshot, nonce: string, wave: number, extraFor: string[] = []): string {
  const waveId = `W-${String(wave).padStart(3, '0')}`;
  const assignments = [...roster.agents.map((a) => a.agentId), ...extraFor].map((agentId, i) => {
    const a = roster.agents.find((x) => x.agentId === agentId)!;
    return { assignment_id: `${waveId}-A${i + 1}`, agent_id: agentId, provider: a.provider, prompt: `## ${waveId} task ${i + 1}\nInvestigate topic ${i + 1}.`, evidence_ids: [`EV-${waveId}-${i + 1}`] };
  });
  return '```json\n' + JSON.stringify({ type: 'research_assignments', protocol: ASSIGNMENT_PROTOCOL, project_id: roster.projectId, wave_id: waveId, wave, nonce, assignments, completion: false }) + '\n```';
}

export interface ProjectRun {
  projectId: string;
  lastWave: number;
  usedWaveIds: string[];
  usedAssignmentIds: string[];
  /** Assignments dispatched but not yet delivered. */
  open: Map<string, { item: { id: string; conversationKey: string; agentId: string; waveId: string; assignmentId: string }; token: number }>;
  rosters: RosterSnapshot[];
  delivered: Set<string>;
}

export class World {
  clock = T0;
  readonly registry = new MemoryRegistryStore();
  readonly rolloverStore = new MemoryRolloverStore();
  readonly prompts = new PromptLibrary(new MemoryPromptStore());
  leases: LeaseStore = new MemoryLeaseStore();
  readonly schedulerStore = new MemorySchedulerStateStore();
  scheduler: SchedulerState = emptySchedulerState();
  readonly oracle = new Oracle();
  readonly runs = new Map<string, ProjectRun>();
  readonly holder: string;
  private nonceSeed = 1;

  constructor(
    readonly config: SchedulerConfig = DEFAULT_SCHEDULER_CONFIG,
    holder = 'worker-1',
  ) {
    this.holder = holder;
  }

  now = () => this.clock;
  tick(ms = 1_000) {
    this.clock += ms;
  }

  rollover() {
    return new RolloverManager({ intents: this.rolloverStore, registry: this.registry, now: this.now, random: () => `r${this.nonceSeed++}` });
  }

  async addProject(p: RegistryProject) {
    await this.registry.save(p, null);
    this.runs.set(p.id, { projectId: p.id, lastWave: 0, usedWaveIds: [], usedAssignmentIds: [], open: new Map(), rosters: [], delivered: new Set() });
  }

  async setupPrompt() {
    const v = await this.prompts.createVersion('global', DEFAULT_MASTER_TEMPLATE, this.clock);
    await this.prompts.activate('global', v.id, this.clock);
    return v;
  }

  /** "Next": blocked while a rollover is in progress or the previous wave is not fully delivered. */
  async requestNext(projectId: string, extraFor: string[] = []): Promise<{ ok: true; envelope: WaveEnvelope; roster: RosterSnapshot } | { ok: false; reason: string }> {
    const run = this.runs.get(projectId)!;
    if (await this.rollover().isFrozen(projectId)) return { ok: false, reason: 'frozen' };
    const prev = run.rosters.at(-1);
    if (prev) {
      const required = this.oracle.dispatches.filter((d) => d.projectId === projectId && d.waveId === prev.waveId);
      if (required.some((d) => !run.delivered.has(d.assignmentId)) || this.scheduler.queue.some((q) => q.projectId === projectId)) return { ok: false, reason: 'barrier' };
    }
    const project = (await this.registry.get(projectId))!;
    const wave = run.lastWave + 1;
    const waveId = `W-${String(wave).padStart(3, '0')}`;
    const roster = snapshotRoster(project, waveId, this.clock);
    const nonce = newWaveNonce(() => ((this.nonceSeed++ * 0.6180339887) % 1));
    const reply = coordinatorReply(roster, nonce, wave, extraFor);
    const parsed = parseWaveEnvelope(reply, { roster, expectedNonce: nonce, authorizedFolderIds: [FOLDER_ID], usedWaveIds: run.usedWaveIds, usedAssignmentIds: run.usedAssignmentIds, lastWave: run.lastWave });
    if (parsed.kind !== 'wave') return { ok: false, reason: parsed.kind === 'invalid' ? parsed.error : 'complete' };
    this.oracle.nexts.push({ projectId, waveId, generation: project.coordinator.active.generation, at: this.clock });
    run.lastWave = wave;
    run.usedWaveIds.push(waveId);
    run.usedAssignmentIds.push(...parsed.envelope.assignments.map((a) => a.assignmentId));
    run.rosters.push(roster);
    this.scheduler = enqueueWave(this.scheduler, parsed.envelope, roster, this.clock);
    await this.persist();
    return { ok: true, envelope: parsed.envelope, roster };
  }

  /** One scheduling tick: plan, lease, fence-check, dispatch. */
  async dispatchTick(): Promise<number> {
    const plan = planDispatch(this.scheduler, this.config, this.clock, await this.leases.live(this.clock));
    const { started } = await acquireForPlan(plan, this.leases, this.holder, this.clock, 60 * 60_000);
    this.scheduler = commitDispatch(this.scheduler, started.map((s) => s.item), this.clock, this.config);
    for (const { item, lease } of started) {
      const fence = await this.leases.validateFence(item.conversationKey, lease.fencingToken, this.clock);
      if (!fence.ok) continue;
      const project = (await this.registry.get(item.projectId))!;
      this.oracle.dispatch({ at: this.clock, projectId: item.projectId, waveId: item.waveId, assignmentId: item.assignmentId, agentId: item.agentId, conversationKey: item.conversationKey, fencingToken: lease.fencingToken, coordinatorGeneration: project.coordinator.active.generation });
      this.runs.get(item.projectId)!.open.set(item.assignmentId, { item, token: lease.fencingToken });
    }
    await this.persist();
    return started.length;
  }

  /** Researchers finish: deliveries are verified (simulated) and conversations released. */
  async deliverAll(projectId?: string, filter: (assignmentId: string) => boolean = () => true): Promise<number> {
    let n = 0;
    for (const run of this.runs.values()) {
      if (projectId && run.projectId !== projectId) continue;
      for (const [aid, o] of [...run.open]) {
        if (!filter(aid)) continue;
        run.open.delete(aid);
        run.delivered.add(aid);
        this.scheduler = markFinished(this.scheduler, o.item.id);
        await this.leases.release(o.item.conversationKey, o.token, this.clock);
        this.oracle.finish(o.item.conversationKey);
        n++;
      }
    }
    await this.persist();
    return n;
  }

  /** Runs ticks and deliveries until the project's queue drains. */
  async drain(projectId?: string, maxTicks = 200) {
    for (let i = 0; i < maxTicks; i++) {
      this.tick();
      await this.dispatchTick();
      this.tick();
      await this.deliverAll(projectId);
      if (!this.scheduler.queue.some((q) => !projectId || q.projectId === projectId) && !this.scheduler.running.some((r) => !projectId || r.item.projectId === projectId)) return;
    }
    throw new Error('did not drain');
  }

  async persist() {
    this.scheduler = await this.schedulerStore.save(this.scheduler);
  }

  /** Simulated restart: in-memory state is rebuilt from the durable stores. */
  async restart() {
    this.scheduler = (await this.schedulerStore.load())!;
  }

  /** Rollover with the pending work of the project; returns the activated generation. */
  async rolloverCoordinator(projectId: string, newKey: string) {
    const run = this.runs.get(projectId)!;
    const pending: PendingWork[] = [...run.open.values()].map((o) => ({ assignmentId: o.item.assignmentId, agentId: o.item.agentId, waveId: o.item.waveId, status: 'in_progress' }));
    const m = this.rollover();
    let i = await m.begin(projectId, 'context_exhausted', { pending, waves: { lastWaveId: run.usedWaveIds.at(-1), lastWave: run.lastWave, usedWaveIds: run.usedWaveIds } });
    await m.captureConversation(i.id, chatgptUrl(newKey));
    const project = (await this.registry.get(projectId))!;
    const v = (await this.prompts.resolve(projectId))!;
    const rendered = renderMasterPrompt(v, { project, roster: run.rosters.at(-1)!, pending: pending.map((p) => ({ assignmentId: p.assignmentId, agentId: p.agentId, waveId: p.waveId })), governanceLinks: [] });
    await m.prepareHandoff(i.id, rendered.text);
    i = await m.recordSubmit(i.id, 'sent');
    return { manager: m, intent: i, pending };
  }

  async finishRollover(manager: RolloverManager, intentId: string) {
    const i = (await this.rolloverStore.get(intentId))!;
    await manager.verify(intentId, '```json\n' + JSON.stringify({ type: 'coordinator_ready', protocol: ASSIGNMENT_PROTOCOL, project_id: i.projectId, nonce: i.nonce }) + '\n```');
    return manager.activate(intentId);
  }
}
