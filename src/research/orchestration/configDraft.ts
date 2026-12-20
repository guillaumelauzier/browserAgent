/**
 * Project configuration drafts for the side-panel editor (issue #29).
 *
 * The editor works on a draft, never on the stored project. A draft is
 * validated and turned into a preview (the project it would save plus a
 * roster diff); destructive changes must be confirmed; the save is one
 * compare-and-set write (./RegistryStore.ts), so invalid input, a duplicate,
 * a conflict or a cancelled save leaves the stored configuration unchanged.
 * There is no fixed number of researchers.
 *
 * Bulk JSON import/export uses the schema `bia.project-config/v1`. An export
 * contains private conversation links and must stay on the owner's device
 * (#44): it is produced only on an explicit owner action and carries a warning.
 */
import { isRecord } from '../delegation';
import { parseDriveFolder } from '../loop/identity';
import {
  REGISTRY_SCHEMA_VERSION,
  RESEARCHER_PROVIDERS,
  RegistryError,
  STABLE_ID_RE,
  conversationKeyOf,
  newAgentId,
  newProjectId,
  validateProject,
  validateRegistry,
  type RandomSource,
  type RegistryProject,
  type ResearcherAgent,
  type ResearcherProvider,
} from './registry';

export const DRAFT_SCHEMA = 'bia.project-config/v1';
export const MAX_IMPORT_CHARS = 2_000_000;

export interface DraftRow {
  /** Stable ID of an existing researcher; absent for a new row (an ID is allocated on save). */
  id?: string;
  provider: ResearcherProvider;
  label: string;
  conversationUrl: string;
  role: string;
  priority: number;
  enabled: boolean;
  required: boolean;
  /** Gemini account index binding (/u/N). */
  accountIndex?: number;
}

export interface ProjectDraft {
  /** Absent for a new project. */
  projectId?: string;
  /** Revision the draft was made from; null for a new project. */
  baseRevision: number | null;
  name: string;
  description: string;
  coordinatorUrl: string;
  /** Folder URL or ID. */
  driveFolder: string;
  registerSpreadsheetId: string;
  registerRange: string;
  rows: DraftRow[];
}

/**
 * The roster a new project starts with in the editor: one coordinator (the
 * draft's coordinator field) plus four Perplexity and four Gemini researcher
 * rows with empty conversation links for the owner to fill in. It is only a
 * starting point: rows can be added, removed or disabled freely, and the
 * registry has no fixed count (up to REGISTRY_LIMITS.maxPerProvider each).
 */
export const DEFAULT_NEW_ROSTER: Readonly<Record<ResearcherProvider, number>> = Object.freeze({ perplexity: 4, gemini: 4 });

/** A blank draft with no researcher rows (bulk import starts from it). */
export function emptyDraft(): ProjectDraft {
  return { baseRevision: null, name: '', description: '', coordinatorUrl: '', driveFolder: '', registerSpreadsheetId: '', registerRange: '', rows: [] };
}

/** The draft "New project" opens: DEFAULT_NEW_ROSTER rows with empty links, nothing saved. */
export function newProjectDraft(roster: Readonly<Record<ResearcherProvider, number>> = DEFAULT_NEW_ROSTER): ProjectDraft {
  const d = emptyDraft();
  for (const provider of RESEARCHER_PROVIDERS) for (let i = 0; i < roster[provider]; i++) d.rows.push(newRow(provider, d.rows));
  return d;
}

export function newRow(provider: ResearcherProvider, existing: readonly DraftRow[]): DraftRow {
  const n = existing.filter((r) => r.provider === provider).length + 1;
  return { provider, label: `${provider === 'perplexity' ? 'Perplexity' : 'Gemini'} ${n}`, conversationUrl: '', role: '', priority: 50, enabled: true, required: true };
}

export function draftFromProject(p: RegistryProject): ProjectDraft {
  return {
    projectId: p.id,
    baseRevision: p.revision,
    name: p.name,
    description: p.description ?? '',
    coordinatorUrl: p.coordinator.active.conversationUrl,
    driveFolder: p.drive.folderId ?? '',
    registerSpreadsheetId: p.drive.registerSpreadsheetId ?? '',
    registerRange: p.drive.registerRange ?? '',
    rows: p.researchers.map((r) => ({
      id: r.id,
      provider: r.provider,
      label: r.label,
      conversationUrl: r.conversationUrl ?? '',
      role: r.role,
      priority: r.priority,
      enabled: r.enabled,
      required: r.required,
      ...(r.account?.index !== undefined && { accountIndex: r.account.index }),
    })),
  };
}

/* ------------------------------------------------------------------ */
/* Preview                                                             */
/* ------------------------------------------------------------------ */

export interface RosterDiff {
  added: { label: string; provider: ResearcherProvider }[];
  removed: { id: string; label: string }[];
  changed: { id: string; label: string; fields: string[] }[];
}

export interface DraftPreview {
  project: RegistryProject;
  diff: RosterDiff;
  /** Changes that need explicit confirmation before saving. */
  destructive: string[];
  /** Non-blocking notes for the owner (for example above the tested project count); never stop a save. */
  warnings?: string[];
}

/**
 * Recommended soft limit on researcher-pool projects (item 2). Not a cap: a
 * new project above it saves, with a warning. The scale suites cover up to 64
 * projects in the engine (docs/RESEARCH-OWNER-GUIDE.md, "Capacity").
 */
export const SOFT_PROJECT_LIMIT = 20;

export type PreviewResult = { ok: true; preview: DraftPreview } | { ok: false; problems: string[] };

const FIELDS: (keyof ResearcherAgent)[] = ['label', 'conversationUrl', 'role', 'priority', 'enabled', 'required', 'account'];

/**
 * Builds the project a draft would save, without saving it. `others` are the
 * other stored projects (cross-project conversation checks).
 */
export function previewDraft(draft: ProjectDraft, current: RegistryProject | undefined, others: readonly RegistryProject[], now: number, random?: RandomSource): PreviewResult {
  const problems: string[] = [];
  if (draft.projectId && !current) return { ok: false, problems: ['The project no longer exists. Reload it.'] };
  if (current && draft.baseRevision !== current.revision) return { ok: false, problems: [`The project was changed elsewhere (revision ${current.revision}); reload it before saving.`] };
  // Replacing the active coordinator is a rollover (#31), never an edit.
  if (current && conversationKeyOf(draft.coordinatorUrl) !== conversationKeyOf(current.coordinator.active.conversationUrl)) {
    problems.push('The coordinator conversation cannot be changed here. Use "Replace coordinator" so pending work is handed over.');
  }
  const folder = draft.driveFolder.trim() ? parseDriveFolder(draft.driveFolder) : undefined;
  if (draft.driveFolder.trim() && !folder) problems.push('The Drive folder is not a Google Drive folder link or ID.');

  const currentById = new Map((current?.researchers ?? []).map((r) => [r.id, r]));
  const seenIds = new Set<string>();
  for (const [i, row] of draft.rows.entries()) {
    if (row.id === undefined) continue;
    if (!currentById.has(row.id)) problems.push(`Row ${i + 1}: researcher ID "${row.id}" is not part of this project. Remove the ID to add it as a new researcher.`);
    if (seenIds.has(row.id)) problems.push(`Row ${i + 1}: researcher ID "${row.id}" appears twice.`);
    seenIds.add(row.id);
    const cur = currentById.get(row.id);
    if (cur && cur.provider !== row.provider) problems.push(`Row ${i + 1}: a researcher cannot change provider. Add a new row instead.`);
  }
  if (problems.length) return { ok: false, problems };

  const taken = [...(current?.researchers.map((r) => r.id) ?? []), ...(current?.retiredAgentIds ?? [])];
  const researchers: ResearcherAgent[] = draft.rows.map((row) => {
    const cur = row.id ? currentById.get(row.id) : undefined;
    const id = row.id ?? newAgentId(row.provider, taken, random);
    if (!row.id) taken.push(id);
    const url = row.conversationUrl.trim();
    const r: ResearcherAgent = {
      id,
      provider: row.provider,
      label: row.label.trim() || id,
      ...(url && { conversationUrl: url }),
      role: row.role.trim(),
      priority: row.priority,
      enabled: row.enabled,
      required: row.required,
      ...(row.accountIndex !== undefined && { account: { ...cur?.account, index: row.accountIndex } }),
      createdAt: cur?.createdAt ?? now,
      updatedAt: now,
    };
    if (cur && FIELDS.every((f) => JSON.stringify(cur[f]) === JSON.stringify(r[f]))) r.updatedAt = cur.updatedAt;
    return r;
  });

  const kept = new Set(researchers.map((r) => r.id));
  const removed = (current?.researchers ?? []).filter((r) => !kept.has(r.id));
  const project: RegistryProject = {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    id: current?.id ?? draft.projectId ?? newProjectId(random),
    name: draft.name.trim(),
    ...(draft.description.trim() && { description: draft.description.trim() }),
    archived: current?.archived ?? false,
    revision: current?.revision ?? 0,
    coordinator: current ? structuredClone(current.coordinator) : { active: { generation: 1, conversationUrl: draft.coordinatorUrl.trim(), state: 'active', activatedAt: now }, archived: [] },
    researchers,
    retiredAgentIds: [...(current?.retiredAgentIds ?? []), ...removed.map((r) => r.id)],
    drive: {
      ...(folder && { folderId: folder }),
      ...(draft.registerSpreadsheetId.trim() && { registerSpreadsheetId: draft.registerSpreadsheetId.trim() }),
      ...(draft.registerRange.trim() && { registerRange: draft.registerRange.trim() }),
      libraryFolderIds: current?.drive.libraryFolderIds ?? [],
    },
    ...(current?.legacy && { legacy: current.legacy }),
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
  };
  const invalid = [...validateProject(project), ...validateRegistry([...others.filter((o) => o.id !== project.id), project])];
  if (invalid.length) return { ok: false, problems: invalid };

  const diff: RosterDiff = { added: [], removed: removed.map((r) => ({ id: r.id, label: r.label })), changed: [] };
  const destructive: string[] = removed.map((r) => `Remove researcher "${r.label}" (${r.id}); its ID is retired.`);
  for (const r of researchers) {
    const cur = currentById.get(r.id);
    if (!cur) {
      diff.added.push({ label: r.label, provider: r.provider });
      continue;
    }
    const fields = FIELDS.filter((f) => JSON.stringify(cur[f]) !== JSON.stringify(r[f]));
    if (!fields.length) continue;
    diff.changed.push({ id: r.id, label: r.label, fields });
    if (fields.includes('conversationUrl') && cur.conversationUrl) destructive.push(`Move researcher "${r.label}" to a different conversation.`);
    if (cur.required && !r.required) destructive.push(`Make researcher "${r.label}" optional.`);
  }
  if (current && current.drive.folderId && current.drive.folderId !== project.drive.folderId) destructive.push('Change the Drive folder documents are verified in.');
  if (current && current.drive.registerSpreadsheetId !== project.drive.registerSpreadsheetId) destructive.push('Change the authoritative register.');
  const active = others.filter((o) => !o.archived && o.id !== project.id).length + 1;
  const warnings = !current && active > SOFT_PROJECT_LIMIT ? [`This will be researcher-pool project ${active}. Up to ${SOFT_PROJECT_LIMIT} are recommended: every project adds work to each engine step. Archive finished projects to stay under it.`] : [];
  return { ok: true, preview: { project, diff, destructive, ...(warnings.length && { warnings }) } };
}

/** Throws unless destructive changes were confirmed. Call right before the store's compare-and-set save. */
export function assertConfirmed(preview: DraftPreview, confirmDestructive: boolean): void {
  if (preview.destructive.length && !confirmDestructive) {
    throw new RegistryError(`Confirm ${preview.destructive.length} destructive change(s) before saving.`, 'invalid', preview.destructive);
  }
}

/* ------------------------------------------------------------------ */
/* Bulk JSON                                                           */
/* ------------------------------------------------------------------ */

export const EXPORT_WARNING =
  'This file contains your private conversation links, Drive folder and register IDs. Keep it on this device; do not share it, upload it or commit it to a repository.';

/** The draft as JSON, for a local backup or bulk editing. Only on an explicit owner action. */
export function exportDraftJson(draft: ProjectDraft): { warning: string; json: string } {
  const body = {
    schema: DRAFT_SCHEMA,
    warning: EXPORT_WARNING,
    project: { name: draft.name, description: draft.description, coordinator_url: draft.coordinatorUrl, drive_folder: draft.driveFolder, register_spreadsheet_id: draft.registerSpreadsheetId, register_range: draft.registerRange },
    researchers: draft.rows.map((r) => ({ ...(r.id && { id: r.id }), provider: r.provider, label: r.label, conversation_url: r.conversationUrl, role: r.role, priority: r.priority, enabled: r.enabled, required: r.required, ...(r.accountIndex !== undefined && { account_index: r.accountIndex }) })),
  };
  return { warning: EXPORT_WARNING, json: JSON.stringify(body, null, 2) };
}

export type ImportResult = { ok: true; draft: ProjectDraft } | { ok: false; problems: string[] };

const s = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);

/**
 * Reads bulk JSON into a new draft based on `base` (its project and revision).
 * Nothing is saved; on any problem the base draft is untouched.
 */
export function importDraftJson(text: string, base: ProjectDraft): ImportResult {
  if (text.length > MAX_IMPORT_CHARS) return { ok: false, problems: ['The file is too large.'] };
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return { ok: false, problems: ['The file is not valid JSON.'] };
  }
  if (!isRecord(o) || o.schema !== DRAFT_SCHEMA) return { ok: false, problems: [`Expected a "${DRAFT_SCHEMA}" file.`] };
  const problems: string[] = [];
  const unknownTop = Object.keys(o).filter((k) => !['schema', 'warning', 'project', 'researchers'].includes(k));
  if (unknownTop.length) problems.push(`Unknown field(s): ${unknownTop.slice(0, 5).join(', ')}.`);
  const p = isRecord(o.project) ? o.project : {};
  const draft: ProjectDraft = {
    ...base,
    name: s(p.name, 200) ?? base.name,
    description: s(p.description, 10_000) ?? base.description,
    coordinatorUrl: s(p.coordinator_url, 2048) ?? base.coordinatorUrl,
    driveFolder: s(p.drive_folder, 2048) ?? base.driveFolder,
    registerSpreadsheetId: s(p.register_spreadsheet_id, 200) ?? base.registerSpreadsheetId,
    registerRange: s(p.register_range, 200) ?? base.registerRange,
    rows: [],
  };
  if (!Array.isArray(o.researchers)) problems.push('"researchers" must be a list.');
  else if (o.researchers.length > 2 * 50) problems.push('Too many researchers.');
  else {
    const allowed = new Set(['id', 'provider', 'label', 'conversation_url', 'role', 'priority', 'enabled', 'required', 'account_index']);
    for (const [i, r] of o.researchers.entries()) {
      const n = `Researcher ${i + 1}`;
      if (!isRecord(r)) {
        problems.push(`${n} is not an object.`);
        continue;
      }
      const extra = Object.keys(r).filter((k) => !allowed.has(k));
      if (extra.length) problems.push(`${n}: unknown field(s) ${extra.slice(0, 5).join(', ')}.`);
      if (!(RESEARCHER_PROVIDERS as readonly unknown[]).includes(r.provider)) {
        problems.push(`${n}: provider must be "perplexity" or "gemini".`);
        continue;
      }
      if (r.id !== undefined && (typeof r.id !== 'string' || !STABLE_ID_RE.test(r.id))) problems.push(`${n}: "id" is not a stable ID.`);
      const priority = r.priority === undefined ? 50 : r.priority;
      if (typeof priority !== 'number' || !Number.isInteger(priority)) problems.push(`${n}: "priority" must be a whole number.`);
      if (r.account_index !== undefined && (typeof r.account_index !== 'number' || !Number.isInteger(r.account_index) || r.account_index < 0 || r.account_index > 99)) problems.push(`${n}: "account_index" must be 0–99.`);
      draft.rows.push({
        ...(typeof r.id === 'string' && { id: r.id }),
        provider: r.provider as ResearcherProvider,
        label: s(r.label, 80) ?? '',
        conversationUrl: s(r.conversation_url, 2048) ?? '',
        role: s(r.role, 500) ?? '',
        priority: typeof priority === 'number' ? priority : 50,
        enabled: r.enabled !== false,
        required: r.required !== false && r.enabled !== false,
        ...(typeof r.account_index === 'number' && { accountIndex: r.account_index }),
      });
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true, draft };
}
