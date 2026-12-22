import { MEMORY_LIMITS, idOf } from '../../storage/memory/records';
import type { MemoryStore } from '../../storage/memory/MemoryStore';
import { MemoryError } from '../../storage/memory/types';
import type { Settings } from '../../shared/types/settings';
import { createLogger } from '../../shared/logging/logger';
import { AgentError } from '../../shared/types/results';
import type { TaskRecord } from '../types';
import { MEMORY_CONTEXT_DEFAULTS, renderVerifiedMemory } from './memory';

const log = createLogger('task-memory');

/** Task outcomes are kept 30 days unless the user verifies and keeps them longer (deletion is always possible). */
export const TASK_OUTCOME_TTL_MS = 30 * 24 * 60 * 60_000;
export const TASK_OUTCOME_TAG = 'task-outcome';

/**
 * Project scope of a task (M9, #10): the site of a page, `site:<host>`, with
 * a leading "www." dropped so example.com and www.example.com share memory.
 * Non-web pages (chrome://, file:, about:) have no project: memory is not used.
 */
export function projectForUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined;
  const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  const id = `site:${host}`;
  return host && id.length <= MEMORY_LIMITS.id && /^[A-Za-z0-9._:-]+$/.test(id) ? id : undefined;
}

/**
 * An explicit project chosen for a task (#135), validated like any memory
 * project id; empty or absent means the default (site of the first page).
 */
export function memoryProjectChoice(v: unknown): string | undefined {
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return undefined;
  try {
    return idOf('memory project', v);
  } catch (e) {
    throw new AgentError('INVALID_ACTION', e instanceof Error ? e.message : 'invalid memory project', false);
  }
}

/** What the orchestrator needs from memory. Absent or disabled: memory is neither read nor written. */
export interface TaskMemoryPort {
  /**
   * The VERIFIED PROJECT MEMORY section for the task's next decision, or ''.
   * Fixes the task's project from `pageUrl` the first time it is called while enabled.
   * A site's memory is given only while the task is on that site; a project the owner picked, everywhere.
   */
  contextFor(task: TaskRecord, pageUrl: string | undefined): Promise<string>;
  /** Saves a completed task as an unverified hypothesis of its project. Never throws. */
  recordOutcome(task: TaskRecord): Promise<void>;
}

export interface TaskMemoryDeps {
  store: Pick<MemoryStore, 'query' | 'create'>;
  getSettings: () => Promise<Settings>;
  now?: () => number;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Connects the agent loop to project memory, behind the `memory.enabled` setting (default off). */
export class TaskMemory implements TaskMemoryPort {
  private readonly now: () => number;

  constructor(private readonly d: TaskMemoryDeps) {
    this.now = d.now ?? Date.now;
  }

  private async enabled(): Promise<boolean> {
    return (await this.d.getSettings()).memory?.enabled === true;
  }

  async contextFor(task: TaskRecord, pageUrl: string | undefined): Promise<string> {
    if (!(await this.enabled())) return '';
    task.memoryProjectId ??= projectForUrl(pageUrl);
    const projectId = task.memoryProjectId;
    if (!projectId) return '';
    // #44 ISO-3: one site's memory never reaches the prompt while the task is on another site (or on no web page).
    const picked = task.memoryProjectPicked === true || !projectId.startsWith('site:');
    if (!picked && projectForUrl(pageUrl) !== projectId) return '';
    const now = this.now();
    const records = await this.d.store.query({ projectId, trustedOnly: true, limit: MEMORY_CONTEXT_DEFAULTS.maxRecords });
    return renderVerifiedMemory(records, { enabled: true, projectId }, now);
  }

  async recordOutcome(task: TaskRecord): Promise<void> {
    try {
      // Table-job rows carry the user's table data: they are not kept as memory.
      if (task.status !== 'completed' || task.jobId || !(await this.enabled())) return;
      const projectId = task.memoryProjectId ?? projectForUrl(task.currentUrl);
      if (!projectId) return;
      const now = this.now();
      const s = task.stats;
      const content = [
        `Instruction: ${task.instruction}`,
        task.summary ? `Outcome (agent summary, unverified): ${task.summary}` : '',
        `Completed ${task.completed.length} plan step(s) with ${s.actions} action(s): ${s.verified} verified, ${s.unverified} unconfirmed, ${s.failed} failed.`,
      ]
        .filter(Boolean)
        .join('\n');
      // Always a hypothesis (MemoryStore.create ignores any status): only the user can verify it.
      await this.d.store.create({
        projectId,
        kind: 'observation',
        title: clip(`Task: ${task.instruction.replace(/\s+/g, ' ')}`, MEMORY_LIMITS.title),
        content: clip(content, MEMORY_LIMITS.content),
        tags: [TASK_OUTCOME_TAG],
        provenance: { source: 'agent', actor: 'agent', ref: task.id, capturedAt: now },
        retention: { kind: 'ttl', expiresAt: now + TASK_OUTCOME_TTL_MS },
      });
    } catch (e) {
      // Credential-shaped text is refused by the store: the outcome is simply not kept.
      log.warn('task outcome not saved to memory', { code: e instanceof MemoryError ? e.code : 'error' });
    }
  }
}
