/**
 * Versioned, immutable workflow definitions (issue #18), stored in the
 * existing `workflows` object store (keyPath `id` = `${workflowId}@${version}`;
 * no schema migration).
 *
 * Rules, applied atomically per publish:
 *  - a definition is validated before it is stored, and again when read back;
 *  - a published (id, version) never changes: publishing the same content again
 *    is a no-op, different content under that version is refused;
 *  - a new version must be higher than every published version of that id.
 * Runs record the version they started with, so editing a workflow never
 * changes a run already in progress.
 */
import { STORES, requestToPromise, transactionDone } from '../storage/indexeddb/db';
import { AgentError } from '../shared/types/results';
import { canonicalJson, validateWorkflowDefinition } from './schema';
import type { StoredWorkflowDefinition, WorkflowDefinition } from './types';

export const definitionKey = (workflowId: string, version: number): string => `${workflowId}@${version}`;

export type PublishDecision = { kind: 'insert'; record: StoredWorkflowDefinition } | { kind: 'unchanged'; record: StoredWorkflowDefinition };

/**
 * Pure publish rule. `existing` are the stored versions of the same id.
 * Throws INVALID_ACTION for an invalid definition and INVALID_STATE for a
 * version conflict.
 */
export function decidePublish(raw: unknown, existing: readonly StoredWorkflowDefinition[], now: number): PublishDecision {
  const v = validateWorkflowDefinition(raw);
  if (!v.ok) {
    throw new AgentError('INVALID_ACTION', `Invalid workflow definition: ${v.errors.slice(0, 5).map((e) => `${e.path || '(root)'}: ${e.message}`).join('; ')}`, false, { errors: v.errors });
  }
  const def = v.definition;
  const canonical = canonicalJson(def);
  const same = existing.find((r) => r.version === def.version);
  if (same) {
    if (same.canonical === canonical) return { kind: 'unchanged', record: same };
    throw new AgentError('INVALID_STATE', `Version ${def.version} of workflow "${def.id}" is already published with different content. Publish it as a new version.`, false, { workflowId: def.id, version: def.version });
  }
  const latest = existing.reduce((m, r) => Math.max(m, r.version), 0);
  if (def.version < latest) {
    throw new AgentError('INVALID_STATE', `Workflow "${def.id}" is already at version ${latest}; a new version must be higher.`, false, { workflowId: def.id, version: def.version, latest });
  }
  return { kind: 'insert', record: { id: definitionKey(def.id, def.version), workflowId: def.id, version: def.version, canonical, definition: def, publishedAt: now } };
}

/** Re-validates a stored record; stored data is not trusted (older builds, manual edits, corruption). */
export function checkStored(record: StoredWorkflowDefinition): WorkflowDefinition {
  const v = validateWorkflowDefinition(record.definition);
  if (!v.ok || v.definition.id !== record.workflowId || v.definition.version !== record.version || record.id !== definitionKey(record.workflowId, record.version)) {
    throw new AgentError('INVALID_STATE', `Stored workflow ${record.id} is invalid or does not match its key; it will not be run.`, false, {
      ...(v.ok ? {} : { errors: v.errors }),
    });
  }
  return v.definition;
}

export interface WorkflowDefinitionRepository {
  publish(def: unknown): Promise<PublishDecision>;
  /** A specific version, or the latest when omitted. Validated. */
  get(workflowId: string, version?: number): Promise<WorkflowDefinition | undefined>;
  /** Published versions, ascending. */
  versions(workflowId: string): Promise<number[]>;
  /** One entry per workflow: its latest version's name and description, and every published version. */
  list(): Promise<WorkflowSummary[]>;
}

export interface WorkflowSummary {
  workflowId: string;
  name: string;
  description: string;
  latest: number;
  versions: number[];
  publishedAt: number;
}

function summarize(rows: readonly StoredWorkflowDefinition[]): WorkflowSummary[] {
  const by = new Map<string, StoredWorkflowDefinition[]>();
  for (const r of rows) by.set(r.workflowId, [...(by.get(r.workflowId) ?? []), r]);
  return [...by.values()]
    .map((rs) => {
      const sorted = [...rs].sort((a, b) => a.version - b.version);
      const last = sorted.at(-1)!;
      return { workflowId: last.workflowId, name: last.definition.name, description: last.definition.description, latest: last.version, versions: sorted.map((r) => r.version), publishedAt: last.publishedAt };
    })
    .sort((a, b) => b.publishedAt - a.publishedAt);
}

function isStored(v: unknown): v is StoredWorkflowDefinition {
  return typeof v === 'object' && v !== null && typeof (v as StoredWorkflowDefinition).workflowId === 'string' && typeof (v as StoredWorkflowDefinition).version === 'number';
}

abstract class BaseRepository implements WorkflowDefinitionRepository {
  constructor(protected readonly now: () => number = Date.now) {}
  abstract publish(def: unknown): Promise<PublishDecision>;
  protected abstract all(workflowId: string): Promise<StoredWorkflowDefinition[]>;
  protected abstract everything(): Promise<StoredWorkflowDefinition[]>;

  async list(): Promise<WorkflowSummary[]> {
    return summarize(await this.everything());
  }

  async get(workflowId: string, version?: number): Promise<WorkflowDefinition | undefined> {
    const rows = await this.all(workflowId);
    const pick = version === undefined ? rows.sort((a, b) => b.version - a.version)[0] : rows.find((r) => r.version === version);
    return pick ? checkStored(pick) : undefined;
  }

  async versions(workflowId: string): Promise<number[]> {
    return (await this.all(workflowId)).map((r) => r.version).sort((a, b) => a - b);
  }
}

export class IndexedDbWorkflowDefinitionRepository extends BaseRepository {
  constructor(
    private readonly getDb: () => Promise<IDBDatabase>,
    now?: () => number,
  ) {
    super(now);
  }

  protected async everything(): Promise<StoredWorkflowDefinition[]> {
    const db = await this.getDb();
    const rows = (await requestToPromise(db.transaction(STORES.workflows, 'readonly').objectStore(STORES.workflows).getAll())) as unknown[];
    return rows.filter(isStored);
  }

  protected async all(workflowId: string): Promise<StoredWorkflowDefinition[]> {
    return (await this.everything()).filter((r) => r.workflowId === workflowId);
  }

  /** Read, decide and add in one readwrite transaction, so two contexts cannot publish conflicting versions. */
  async publish(def: unknown): Promise<PublishDecision> {
    const db = await this.getDb();
    const tx = db.transaction(STORES.workflows, 'readwrite');
    const store = tx.objectStore(STORES.workflows);
    const done = transactionDone(tx);
    let decision: PublishDecision;
    try {
      const rows = ((await requestToPromise(store.getAll())) as unknown[]).filter(isStored);
      const id = (def as { id?: unknown } | null)?.id;
      decision = decidePublish(def, rows.filter((r) => r.workflowId === id), this.now());
      // add (not put) fails if the key appeared meanwhile: published versions are never overwritten.
      if (decision.kind === 'insert') store.add(structuredClone(decision.record));
    } catch (err) {
      tx.abort();
      await done.catch(() => undefined);
      throw err;
    }
    await done;
    return decision;
  }
}

export class MemoryWorkflowDefinitionRepository extends BaseRepository {
  readonly rows = new Map<string, StoredWorkflowDefinition>();

  protected async everything(): Promise<StoredWorkflowDefinition[]> {
    return [...this.rows.values()].map((r) => structuredClone(r));
  }

  protected async all(workflowId: string): Promise<StoredWorkflowDefinition[]> {
    return (await this.everything()).filter((r) => r.workflowId === workflowId);
  }

  async publish(def: unknown): Promise<PublishDecision> {
    const id = (def as { id?: unknown } | null)?.id;
    const decision = decidePublish(def, [...this.rows.values()].filter((r) => r.workflowId === id), this.now());
    if (decision.kind === 'insert') this.rows.set(decision.record.id, structuredClone(decision.record));
    return decision;
  }
}
