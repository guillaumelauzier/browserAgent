/**
 * Capacity view of the research loop (audit items 62, 63, 69): project slots
 * and queue, browser-action permits, resource sample and wave metrics, read
 * through one read-only route (`loopCapacity`) and the diagnostics export.
 *
 * Nothing here starts, pauses or sends anything, and nothing calls a model.
 */
import type { LoopRepository } from './LoopRepository';
import type { LimitedChatDriver } from './chatActionLimiter';
import { QUEUED_TEXT, type AdmissionView, type ProjectAdmission } from './projectAdmission';
import type { ResourceMonitor, ResourceSample } from './resourceMonitor';
import { deriveWaveSamples, type MetricSummary, type WaveMetricsStore } from './waveMetrics';

export type ProjectSlotState = 'active' | 'queued' | 'not_running';

export interface LoopCapacityView {
  admission: AdmissionView;
  /** The asked project's slot, when a project was named. */
  project?: { state: ProjectSlotState; position?: number; text: string };
  browserActions?: ReturnType<LimitedChatDriver['stats']>;
  resources?: ResourceSample;
  metrics?: MetricSummary;
}

export interface LoopCapacityDeps {
  admission: Pick<ProjectAdmission, 'view'>;
  monitor: Pick<ResourceMonitor, 'request' | 'latest'>;
  metrics: WaveMetricsStore;
  repo: Pick<LoopRepository, 'listProjects' | 'detail'>;
  chat?: Pick<LimitedChatDriver, 'stats' | 'timingsFor'>;
  now?: () => number;
  /** Least time between two metric collections of one project. */
  collectEveryMs?: number;
}

export function slotText(admission: AdmissionView, projectId: string): { state: ProjectSlotState; position?: number; text: string } {
  const q = admission.queue.find((e) => e.projectId === projectId);
  if (q) return { state: 'queued', position: q.position, text: `${QUEUED_TEXT} (position ${q.position} of ${admission.queue.length}; ${admission.active.length} of ${admission.max} slots in use).` };
  if (admission.active.some((e) => e.projectId === projectId)) return { state: 'active', text: `Active — ${admission.active.length} of ${admission.max} project slots in use.` };
  return { state: 'not_running', text: 'Not running — holds no project slot.' };
}

export class LoopCapacity {
  private readonly lastCollect = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly d: LoopCapacityDeps) {
    this.now = d.now ?? Date.now;
  }

  async view(projectId?: string): Promise<LoopCapacityView> {
    const admission = await this.d.admission.view();
    const resources = await this.d.monitor.request('panel');
    return {
      admission,
      ...(projectId && { project: slotText(admission, projectId), metrics: await this.d.metrics.summary(projectId) }),
      ...(this.d.chat && { browserActions: this.d.chat.stats() }),
      resources,
    };
  }

  /** After an engine tick: wave metrics of running loops (throttled per project) and a resource sample (at most once a minute). */
  async afterTick(): Promise<void> {
    const now = this.now();
    const every = this.d.collectEveryMs ?? 5_000;
    for (const p of await this.d.repo.listProjects()) {
      if (p.status !== 'running' && p.status !== 'awaiting_user') continue;
      if (now - (this.lastCollect.get(p.id) ?? 0) < every) continue;
      this.lastCollect.set(p.id, now);
      const detail = await this.d.repo.detail(p.id, 0);
      if (detail) await this.d.metrics.record(p.id, deriveWaveSamples(detail, this.d.chat && ((tab) => this.d.chat!.timingsFor(tab))), now);
    }
    await this.d.monitor.request('tick');
  }

  /**
   * For the diagnostics export: counts, limits and timings only. Projects are
   * numbered ("project 1", …) in a stable order; no ID, name or link.
   */
  async diagnostics(): Promise<Record<string, unknown>> {
    const admission = await this.d.admission.view();
    const summaries = await this.d.metrics.summaries();
    const ids = Object.keys(summaries).sort();
    return {
      projectSlots: { max: admission.max, active: admission.active.length, queued: admission.queue.length, longestWaitMs: admission.queue.length ? Math.max(0, this.now() - Math.min(...admission.queue.map((q) => q.since))) : 0 },
      ...(this.d.chat && { browserActions: this.d.chat.stats() }),
      ...(this.d.monitor.latest() && { resources: this.d.monitor.latest() }),
      waveMetrics: ids.map((id, i) => ({ project: `project ${i + 1}`, ...summaries[id] })),
    };
  }
}
