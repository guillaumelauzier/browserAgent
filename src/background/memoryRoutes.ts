import type { UiRequest, UiResponseMap } from '../shared/types/messages';
import type { MemoryRecordView, MemoryRequest } from '../shared/types/memoryMessages';
import { AgentError } from '../shared/types/results';
import { duplicateKey, importDigest, markDuplicates, parseMemoryImport, MEMORY_EXPORT_FORMAT, type ParsedImport } from '../storage/memory/importFile';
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

/** Parses an import and marks duplicates against what each target project already holds. */
async function planImport(json: unknown, d: MemoryDeps, now: number): Promise<ParsedImport> {
  const parsed = parseMemoryImport(json, now);
  const projects = [...new Set([...parsed.candidates.values()].map((r) => r.projectId))].sort();
  const existing = new Set<string>();
  for (const projectId of projects) for (const r of await d.store.query({ projectId })) existing.add(duplicateKey(r));
  return markDuplicates(parsed, existing);
}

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
        const json = JSON.stringify({ format: MEMORY_EXPORT_FORMAT, schemaVersion: MEMORY_SCHEMA_VERSION, exportedAt: new Date(now()).toISOString(), records }, null, 2);
        const name = `memory-${req.projectId ? req.projectId.replace(/[^A-Za-z0-9._-]+/g, '_') : 'all'}.json`;
        return { name, json };
      }
      case 'memoryCreate': {
        // User-written records are hypotheses like any other; the user verifies them separately.
        const r = req.record;
        const t = now();
        const created = await d.store.create({
          projectId: r.projectId,
          kind: r.kind,
          title: r.title,
          content: r.content,
          ...(r.tags !== undefined && { tags: r.tags }),
          provenance: { source: 'user', actor: 'user', ref: 'side-panel', capturedAt: t },
          retention: { kind: 'pinned' },
        });
        return view(created, now());
      }
      case 'memoryRevise': {
        const p = req.patch;
        const patch = { ...(p.kind !== undefined && { kind: p.kind }), ...(p.title !== undefined && { title: p.title }), ...(p.content !== undefined && { content: p.content }), ...(p.tags !== undefined && { tags: p.tags }) };
        return view(await d.store.revise(req.projectId, req.id, patch, req.revision), now());
      }
      case 'memoryImportPreview': {
        const plan = await planImport(req.json, d, now());
        const counts = { add: 0, duplicate: 0, invalid: 0, expired: 0 };
        for (const item of plan.items) counts[item.action] += 1;
        return { digest: await importDigest(req.json), items: plan.items, counts };
      }
      case 'memoryImportApply': {
        // Approval gate: only the exact file the user previewed and approved is written.
        if (typeof req.json !== 'string' || typeof req.digest !== 'string' || (await importDigest(req.json)) !== req.digest) {
          throw new AgentError('INVALID_STATE', 'The file to import is not the one you approved. Preview it again.', false);
        }
        // Re-planned against the store as it is now, so a duplicate added since the preview is still skipped.
        const plan = await planImport(req.json, d, now());
        // One transaction: either every record is written or none is.
        const added = await d.store.createAll([...plan.candidates.values()]).catch((e: unknown) => {
          if (e instanceof MemoryError) throw e;
          const cause = e instanceof Error && e.message ? ` (${e.message})` : '';
          throw new AgentError('INTERNAL', `The records could not be saved, so nothing was imported${cause}.`, false);
        });
        return { added: added.length, skipped: plan.items.length - added.length, projects: [...new Set(added.map((r) => r.projectId))].sort() };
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
