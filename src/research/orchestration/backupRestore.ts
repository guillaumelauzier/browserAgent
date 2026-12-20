/**
 * Registry backup and restore for the side panel (#44 G6).
 *
 * Wraps the library functions in `privacy.ts` (`exportRegistryBackup`,
 * `importRegistryBackup`) with the checks a file picked by the owner needs:
 *
 *  - size and shape are checked before any deep parsing (at most
 *    {@link MAX_BACKUP_BYTES}, a JSON object, the right format and version);
 *  - every failure is reduced to a fixed {@link RestoreErrorCode} plus a count,
 *    so nothing from the file (names, URLs, IDs) is ever echoed back;
 *  - a restore is planned first (counts by kind) and applied only with the
 *    owner's explicit confirmation and an unchanged registry since the plan.
 *
 * Conflict policy (the one `importRegistryBackup` implements): a project in
 * the backup replaces the stored project with the same ID; projects on this
 * device that are not in the backup are kept unchanged; the combined registry
 * must still be valid (no conversation used by two active projects), or
 * nothing is written. Nothing is ever deleted by a restore.
 *
 * Version 2 (item 10, ./fullBackup.ts) adds the master prompt library,
 * unlinked loop configurations, session-tab preferences and the scheduling
 * settings; version 1 files (projects only) are still restored. The backup
 * never holds API keys, OAuth client IDs or tokens: those live in other
 * stores, and any key that looks like a secret is stripped on export and
 * refused on import, in every section. It never holds runtime history.
 */
import { BACKUP_FORMAT, READABLE_BACKUP_VERSIONS, exportRegistryBackup, importRegistryBackup, type BackupSections } from './privacy';
import type { RegistryProject } from './registry';

/** Largest backup file accepted for a restore (5 MB). */
export const MAX_BACKUP_BYTES = 5 * 1024 * 1024;

/** Property names that must never appear in a backup (credentials live elsewhere). */
export const SECRET_KEY_RE = /^(api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|client[-_]?secret|client[-_]?id|password|passphrase|authorization|private[-_]?key|credentials?)$/i;

export type RestoreErrorCode =
  | 'empty'
  | 'too_large'
  | 'not_json'
  | 'not_backup'
  | 'unsupported_version'
  | 'secret_fields'
  | 'invalid_projects'
  | 'invalid_sections'
  | 'conflicts'
  | 'changed'
  | 'not_confirmed';

/** Fixed messages for each error code: the panel shows these and nothing from the file. */
export const RESTORE_ERROR_TEXT: Record<RestoreErrorCode, string> = {
  empty: 'The file is empty.',
  too_large: 'The file is larger than 5 MB. A registry backup is much smaller: check that you picked the right file.',
  not_json: 'The file is not a JSON registry backup.',
  not_backup: 'The file is not a BrowserAgent registry backup.',
  unsupported_version: 'The backup was made by a different version of BrowserAgent and cannot be restored here.',
  secret_fields: 'The file contains credential fields (such as API keys or tokens). A registry backup never does, so it was refused.',
  invalid_projects: 'Some projects in the backup are not valid. Nothing was restored.',
  invalid_sections: 'Some master prompts, loop configurations or settings in the backup are not valid. Nothing was restored.',
  conflicts: 'The backup uses conversations that a project kept on this device already uses, or a master prompt version that differs from the one stored here. Nothing was restored.',
  changed: 'The researcher pools changed since the preview. Preview the file again.',
  not_confirmed: 'Confirm the restore first.',
};

export interface RestoreCounts {
  /** Projects in the backup. */
  inBackup: number;
  /** Backup projects with an ID not stored on this device. */
  added: number;
  /** Stored projects that the backup replaces (same ID). */
  replaced: number;
  /** Stored projects not in the backup: left unchanged. */
  kept: number;
  /** Researcher agents across the backup's projects. */
  researchers: number;
  /** Archived coordinator generations across the backup's projects. */
  archivedCoordinators: number;
  /** Version 2 sections (absent for a version 1 file). */
  sections?: BackupSectionCounts;
}

/** What a version 2 restore does with each section besides the projects. */
export interface BackupSectionCounts {
  /** Master prompt versions: added, or already on this device with the same text (versions are immutable). */
  promptVersions: { inBackup: number; added: number; alreadyPresent: number };
  /** Active-version records: restored only for scopes with no active version on this device. */
  promptActivations: { inBackup: number; restored: number; kept: number };
  /** Unlinked loop configurations: added as new draft loops; a loop with the same ID on this device is kept unchanged. */
  loops: { inBackup: number; added: number; kept: number };
  /** Session-tab preferences in the backup replace this device's. */
  sessionTabPreferences: boolean;
  /** Scheduling settings in the backup replace this device's. */
  schedulerSettings: boolean;
}

export interface RestorePlanOk {
  ok: true;
  counts: RestoreCounts;
  /** Names of stored projects that would be replaced (from this device, not from the file). */
  replacedNames: string[];
  /** Opaque token of the registry the plan was made against; the apply step must match it. */
  stateToken: string;
}
export interface RestoreFailure {
  ok: false;
  code: RestoreErrorCode;
  /** How many problems were found (no details: they could echo file contents). */
  problemCount: number;
}
export type RestorePlan = RestorePlanOk | RestoreFailure;
export type RestoreResult = { ok: true; counts: RestoreCounts } | RestoreFailure;

export interface RegistryBackupFile {
  fileName: string;
  json: string;
  warning: string;
  projectCount: number;
  /** Version 2 contents, for the panel's confirmation line. */
  promptVersionCount?: number;
  loopCount?: number;
}

const fail = (code: RestoreErrorCode, problemCount = 1): RestoreFailure => ({ ok: false, code, problemCount });
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Paths of keys that look like credentials, at any depth. */
export function secretKeyPaths(value: unknown, path = '$', out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v, i) => secretKeyPaths(v, `${path}[${i}]`, out));
  else if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) out.push(`${path}.${k}`);
      secretKeyPaths(v, `${path}.${k}`, out);
    }
  }
  return out;
}

function stripSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripSecrets) as T;
  if (isObj(value)) return Object.fromEntries(Object.entries(value).filter(([k]) => !SECRET_KEY_RE.test(k)).map(([k, v]) => [k, stripSecrets(v)])) as T;
  return value;
}

/** Registry identity used to detect changes between plan and apply. */
export function registryStateToken(projects: readonly RegistryProject[]): string {
  const s = projects
    .map((p) => `${p.id}@${p.revision}`)
    .sort()
    .join(',');
  // FNV-1a, 32-bit: short and deterministic; collisions only weaken a convenience check.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${projects.length}:${h.toString(16).padStart(8, '0')}`;
}

/** Owner-confirmed export of the whole registry. Credential-like keys never leave. */
export function buildRegistryBackup(projects: readonly RegistryProject[], ownerConfirmed: boolean, now?: number, sections?: BackupSections): RegistryBackupFile {
  const clean = projects.map((p) => stripSecrets(structuredClone(p)));
  const cleanSections = sections && stripSecrets(structuredClone(sections));
  const out = exportRegistryBackup(clean, { ownerConfirmed, ...(now !== undefined && { now }), ...(cleanSections && { sections: cleanSections }) });
  return {
    fileName: out.fileName,
    json: out.json,
    warning: out.warning,
    projectCount: clean.length,
    ...(cleanSections?.promptLibrary && { promptVersionCount: cleanSections.promptLibrary.versions.length }),
    ...(cleanSections?.loops && { loopCount: cleanSections.loops.length }),
  };
}

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/**
 * Checks and plans a restore without writing anything. The cheap checks run
 * first (type, size, a leading `{`), then one parse for the envelope, then the
 * full validation of `importRegistryBackup`.
 */
export function planRegistryRestore(json: unknown, existing: readonly RegistryProject[]): RestorePlan {
  if (typeof json !== 'string') return fail('not_json');
  // A string of more than MAX code units has at least MAX bytes: skip encoding it.
  if (json.length > MAX_BACKUP_BYTES || byteLength(json) > MAX_BACKUP_BYTES) return fail('too_large');
  const trimmed = json.trim();
  if (!trimmed) return fail('empty');
  if (!trimmed.startsWith('{')) return fail('not_json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return fail('not_json');
  }
  if (!isObj(parsed) || parsed.format !== BACKUP_FORMAT) return fail('not_backup');
  if (!READABLE_BACKUP_VERSIONS.includes(parsed.version as number)) return fail('unsupported_version');
  if (!Array.isArray(parsed.projects)) return fail('not_backup');
  // Every section, not only the projects: a credential-shaped key anywhere refuses the file.
  const secrets = secretKeyPaths({ projects: parsed.projects, promptLibrary: parsed.promptLibrary, loops: parsed.loops, sessionTabPreferences: parsed.sessionTabPreferences, schedulerConfig: parsed.schedulerConfig });
  if (secrets.length) return fail('secret_fields', secrets.length);

  const alone = importRegistryBackup(trimmed, []);
  if (!alone.ok) return fail('invalid_projects', alone.errors.length);
  const together = importRegistryBackup(trimmed, existing);
  if (!together.ok) return fail('conflicts', together.errors.length);

  const stored = new Map(existing.map((p) => [p.id, p]));
  const replaced = together.projects.filter((p) => stored.has(p.id));
  const incoming = new Set(together.projects.map((p) => p.id));
  return {
    ok: true,
    counts: {
      inBackup: together.projects.length,
      added: together.projects.length - replaced.length,
      replaced: replaced.length,
      kept: existing.filter((p) => !incoming.has(p.id)).length,
      researchers: together.projects.reduce((n, p) => n + p.researchers.length, 0),
      archivedCoordinators: together.projects.reduce((n, p) => n + p.coordinator.archived.length, 0),
    },
    replacedNames: replaced.map((p) => stored.get(p.id)!.name),
    stateToken: registryStateToken(existing),
  };
}

/** The projects a planned restore writes, with the revision each stored copy expects. */
export function restoreWrites(json: string, existing: readonly RegistryProject[]): { project: RegistryProject; expectedRevision: number | null }[] {
  const r = importRegistryBackup(json.trim(), existing);
  if (!r.ok) return [];
  const stored = new Map(existing.map((p) => [p.id, p.revision]));
  return r.projects.map((project) => ({ project, expectedRevision: stored.get(project.id) ?? null }));
}
