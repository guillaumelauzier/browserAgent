import type { UiRequest, UiResponseMap } from '../shared/types/messages';
import type { MemoryRecordView, MemoryRequest } from '../shared/types/memoryMessages';
import { AgentError } from '../shared/types/results';
import { isTrusted } from '../storage/memory/records';
import type { MemoryStore } from '../storage/memory/MemoryStore';
import { MEMORY_SCHEMA_VERSION, MemoryError, type MemoryRecord } from '../storage/memory/types';

export interface MemoryDeps {
  store: MemoryStore;
  now?: () => number;
}

export function isMemoryRequest(req: UiRequest): req is MemoryRequest {
  return req.type.startsWith('memory');
}

const view = (r: MemoryRecord, now: number): MemoryRecordView => ({ ...r, trusted: isTrusted(r, now) });

/**
 * Project memory review (M9, #10): list, verify, reject, export and delete.
 * Verification here is the user's own confirmation, bound to the revision they
 * saw; deletion is physical. Nothing in these routes sends memory to a model.
 */
export async function routeMemory(req: MemoryRequest, d: MemoryDeps): Promise<UiResponseMap[MemoryRequest['type']]> {
  const now = d.now ?? Date.now;
  try {
    switch (req.type) {
      case 'memoryProjects':
        return await d.store.listProjects();
      case 'memoryList':
        return (await d.store.query({ projectId: req.projectId })).map((r) => view(r, now()));
      case 'memoryVerify': {
        const note = typeof req.note === 'string' ? req.note.trim() : '';
        if (!note) throw new AgentError('INVALID_ACTION', 'Say how you checked this record; your note is kept as its evidence.', false);
        const r = await d.store.verify(req.projectId, req.id, [{ kind: 'user_confirmation', ref: 'side-panel', summary: note, observedAt: now() }], req.revision);
        return view(r, now());
      }
      case 'memoryReject':
        return view(await d.store.reject(req.projectId, req.id, req.reason), now());
      case 'memoryDelete':
        return await d.store.delete(req.projectId, req.id);
      case 'memoryDeleteProject':
        return await d.store.deleteProject(req.projectId);
      case 'memoryExport': {
        const projects = req.projectId !== undefined ? [req.projectId] : await d.store.listProjects();
        const records: MemoryRecordView[] = [];
        for (const projectId of projects) records.push(...(await d.store.query({ projectId })).map((r) => view(r, now())));
        const json = JSON.stringify({ format: 'browser-agent-memory', schemaVersion: MEMORY_SCHEMA_VERSION, exportedAt: new Date(now()).toISOString(), records }, null, 2);
        const name = `memory-${req.projectId ? req.projectId.replace(/[^A-Za-z0-9._-]+/g, '_') : 'all'}.json`;
        return { name, json };
      }
    }
  } catch (e) {
    if (e instanceof MemoryError) {
      const code = e.code === 'not_found' ? 'NOT_FOUND' : e.code === 'conflict' ? 'INVALID_STATE' : 'INVALID_ACTION';
      throw new AgentError(code, e.message, false, { memoryCode: e.code });
    }
    throw e;
  }
}
