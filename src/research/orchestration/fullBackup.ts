/**
 * Full local backup (item 10): backup version 2.
 *
 * Adds to the registry projects of version 1 (./backupRestore.ts):
 *  - the master prompt library: every version (template text, digest) and the
 *    active-version record of each scope;
 *  - unlinked research loop configurations, without runtime history (no
 *    turns, replies, rounds, assignments, events, tab IDs or checks);
 *  - session-tab preferences (on/off choices);
 *  - the research scheduling settings (./schedulerSettings.ts).
 *
 * Background only (it validates loop configurations with the engine's
 * `buildConfig`); the side panel imports ./backupRestore.ts for its types.
 *
 * The file is an owner-confirmed local download, exactly as version 1: it is
 * never uploaded, synced or sent anywhere. A restore is planned first (counts
 * only, nothing from the file is echoed) and applied only after the owner
 * confirms, against an unchanged device state. Every section is validated
 * before anything is written; then the registry projects are written in one
 * all-or-nothing step and the other sections follow.
 *
 * Restore policy per section:
 *  - prompt versions are immutable: a version already stored with the same
 *    text is skipped; one stored with different text refuses the restore;
 *    activations are restored only for scopes with no active version here
 *    (the owner's current choice is never overridden);
 *  - loops: a configuration whose loop ID exists on this device is kept
 *    unchanged; others are added as new draft loops (never started), and a
 *    conversation already used by another loop refuses the restore;
 *  - session-tab preferences and scheduling settings replace this device's.
 */
import { buildConfig } from '../loop/ResearchLoopEngine';
import { conversationConflict } from '../loop/isolation';
import type { LoopRepository } from '../loop/LoopRepository';
import { normalizeSessionTabPreferences, type SessionTabPreferences } from '../loop/SessionTabPlan';
import type { LoopConfig, LoopProject } from '../loop/types';
import {
  buildRegistryBackup,
  planRegistryRestore,
  restoreWrites,
  type BackupSectionCounts,
  type RegistryBackupFile,
  type RestoreFailure,
  type RestorePlan,
  type RestoreResult,
} from './backupRestore';
import { RegistryError } from './registry';
import type { RegistryStore } from './RegistryStore';
import { TEMPLATE_SCHEMA, parsePromptScope, projectScope, sha256Hex, validateTemplate, type PromptActivation, type PromptScope, type PromptStore, type PromptVersion } from './promptLibrary';
import type { SchedulerConfig } from './scheduler';
import { validateSchedulerSettings, type SchedulerSettingsStore } from './schedulerSettings';

/** The stores a full backup reads and a restore writes. Each section is optional: absent, it is not exported or restored. */
export interface BackupSources {
  registry: RegistryStore;
  loops?: Pick<LoopRepository, 'listProjects' | 'putProject'>;
  prompts?: PromptStore;
  sessionTabs?: { preferences(): Promise<SessionTabPreferences>; setPreferences(p: Partial<SessionTabPreferences>): Promise<SessionTabPreferences> };
  scheduler?: Pick<SchedulerSettingsStore, 'get' | 'set'>;
}

/** A loop configuration in the backup: no runtime state at all. */
export interface LoopConfigBackup {
  id: string;
  config: LoopConfig;
  autoContinue: boolean;
  autoContinueLimit?: number;
  autoOpenOnSave?: boolean;
  createdAt: number;
}

const LOOP_ID = /^[\w:.-]{1,200}$/;
const MAX_LOOPS = 500;
const MAX_PROMPT_VERSIONS = 5_000;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const fail = (code: RestoreFailure['code'], problemCount = 1): RestoreFailure => ({ ok: false, code, problemCount });

/** The configuration part of an unlinked loop. Linked loops are restored through their registry project. */
export function loopConfigBackup(p: LoopProject): LoopConfigBackup {
  return {
    id: p.id,
    config: structuredClone(p.config),
    autoContinue: p.autoContinue,
    ...(p.autoContinueLimit !== undefined && { autoContinueLimit: p.autoContinueLimit }),
    ...(p.autoOpenOnSave !== undefined && { autoOpenOnSave: p.autoOpenOnSave }),
    createdAt: p.createdAt,
  };
}

const scopesOf = (projectIds: readonly string[]): PromptScope[] => ['global', ...projectIds.map(projectScope)];

/** Owner-confirmed export of every section the sources provide. */
export async function exportFullBackup(src: BackupSources, ownerConfirmed: boolean, now: number): Promise<RegistryBackupFile> {
  const projects = await src.registry.list();
  const sections: Parameters<typeof buildRegistryBackup>[3] = {};
  if (src.prompts) {
    const versions: PromptVersion[] = [];
    const activations: PromptActivation[] = [];
    for (const scope of scopesOf(projects.map((p) => p.id))) {
      versions.push(...(await src.prompts.listVersions(scope)));
      const a = await src.prompts.getActivation(scope);
      if (a) activations.push(a);
    }
    sections.promptLibrary = { versions, activations };
  }
  if (src.loops) sections.loops = (await src.loops.listProjects()).filter((p) => !p.orchestration).map(loopConfigBackup);
  if (src.sessionTabs) sections.sessionTabPreferences = await src.sessionTabs.preferences();
  if (src.scheduler) sections.schedulerConfig = await src.scheduler.get();
  return buildRegistryBackup(projects, ownerConfirmed, now, sections);
}

/* ------------------------------------------------------------------ */
/* Planning                                                            */
/* ------------------------------------------------------------------ */

interface SectionPlan {
  counts: BackupSectionCounts;
  addVersions: PromptVersion[];
  putActivations: PromptActivation[];
  addLoops: LoopProject[];
  prefs?: SessionTabPreferences;
  scheduler?: SchedulerConfig;
}

type SectionResult = { ok: true; plan: SectionPlan } | RestoreFailure;

/** Checks one prompt version from the file (shape, scope, template, ID and digest). */
async function promptVersionProblem(raw: unknown, projectIds: readonly string[]): Promise<boolean> {
  if (!isObj(raw) || raw.kind !== 'version' || typeof raw.template !== 'string' || typeof raw.digest !== 'string' || typeof raw.id !== 'string') return true;
  if (!Number.isInteger(raw.version) || (raw.version as number) < 1 || raw.schema !== TEMPLATE_SCHEMA || typeof raw.createdAt !== 'number') return true;
  const scope = parsePromptScope(raw.scope, projectIds);
  if (!scope || raw.id !== `${scope}#${raw.version as number}`) return true;
  if (raw.parentId !== undefined && typeof raw.parentId !== 'string') return true;
  if (raw.note !== undefined && (typeof raw.note !== 'string' || raw.note.length > 500)) return true;
  if (validateTemplate(raw.template).length) return true;
  return raw.digest !== (await sha256Hex(raw.template));
}

function activationProblem(raw: unknown, projectIds: readonly string[], versionScope: ReadonlyMap<string, string>): boolean {
  if (!isObj(raw) || raw.kind !== 'activation' || typeof raw.activeVersionId !== 'string' || !Array.isArray(raw.history) || raw.history.length > 500) return true;
  const scope = parsePromptScope(raw.scope, projectIds);
  if (!scope || raw.id !== `active:${scope}`) return true;
  if (versionScope.get(raw.activeVersionId) !== scope) return true;
  return !raw.history.every((h) => isObj(h) && typeof h.versionId === 'string' && typeof h.at === 'number' && (h.reason === 'activate' || h.reason === 'rollback'));
}

function loopFromBackup(raw: unknown, now: number): LoopProject | undefined {
  if (!isObj(raw) || typeof raw.id !== 'string' || !LOOP_ID.test(raw.id) || !isObj(raw.config) || typeof raw.autoContinue !== 'boolean') return undefined;
  const c = raw.config as unknown as LoopConfig;
  if (typeof c.projectName !== 'string' || typeof c.coordinatorUrl !== 'string' || !isObj(c.agents) || !isObj(c.agents.perplexity) || !isObj(c.agents.gemini) || !isObj(c.verification)) return undefined;
  let config: LoopConfig;
  try {
    // Every field is validated again, exactly as when the owner saves a configuration.
    config = buildConfig(c, { projectName: c.projectName, coordinatorUrl: c.coordinatorUrl });
  } catch {
    return undefined;
  }
  const limit = raw.autoContinueLimit;
  if (limit !== undefined && (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 1_000)) return undefined;
  const created = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : now;
  return {
    id: raw.id,
    config,
    status: 'draft',
    phase: 'configured',
    sessionChecks: {},
    tabs: {},
    corrections: 0,
    autoContinue: raw.autoContinue,
    ...(limit !== undefined && { autoContinueLimit: limit as number }),
    ...(typeof raw.autoOpenOnSave === 'boolean' && { autoOpenOnSave: raw.autoOpenOnSave }),
    createdAt: created,
    updatedAt: now,
  };
}

async function planSections(parsed: Record<string, unknown>, src: BackupSources, projectIds: readonly string[], now: number): Promise<SectionResult> {
  const counts: BackupSectionCounts = {
    promptVersions: { inBackup: 0, added: 0, alreadyPresent: 0 },
    promptActivations: { inBackup: 0, restored: 0, kept: 0 },
    loops: { inBackup: 0, added: 0, kept: 0 },
    sessionTabPreferences: false,
    schedulerSettings: false,
  };
  const plan: SectionPlan = { counts, addVersions: [], putActivations: [], addLoops: [] };

  // Master prompts.
  const lib = parsed.promptLibrary;
  if (lib !== undefined && src.prompts) {
    if (!isObj(lib) || !Array.isArray(lib.versions) || !Array.isArray(lib.activations) || lib.versions.length > MAX_PROMPT_VERSIONS) return fail('invalid_sections');
    let bad = 0;
    for (const v of lib.versions) if (await promptVersionProblem(v, projectIds)) bad++;
    if (bad) return fail('invalid_sections', bad);
    const versions = lib.versions as PromptVersion[];
    if (new Set(versions.map((v) => v.id)).size !== versions.length) return fail('invalid_sections');
    counts.promptVersions.inBackup = versions.length;
    let conflicts = 0;
    const scopeOfVersion = new Map<string, string>();
    for (const v of versions) {
      scopeOfVersion.set(v.id, v.scope);
      const stored = await src.prompts.getVersion(v.id);
      if (!stored) {
        plan.addVersions.push(structuredClone(v));
        counts.promptVersions.added++;
      } else if (stored.digest === v.digest) counts.promptVersions.alreadyPresent++;
      else conflicts++;
    }
    if (conflicts) return fail('conflicts', conflicts);
    for (const scope of scopesOf(projectIds)) for (const v of await src.prompts.listVersions(scope)) if (!scopeOfVersion.has(v.id)) scopeOfVersion.set(v.id, v.scope);
    const badActivations = lib.activations.filter((a) => activationProblem(a, projectIds, scopeOfVersion)).length;
    if (badActivations) return fail('invalid_sections', badActivations);
    counts.promptActivations.inBackup = lib.activations.length;
    for (const a of lib.activations as PromptActivation[]) {
      if (await src.prompts.getActivation(a.scope)) counts.promptActivations.kept++;
      else {
        plan.putActivations.push(structuredClone(a));
        counts.promptActivations.restored++;
      }
    }
  }

  // Unlinked loop configurations.
  if (parsed.loops !== undefined && src.loops) {
    if (!Array.isArray(parsed.loops) || parsed.loops.length > MAX_LOOPS) return fail('invalid_sections');
    const restored = parsed.loops.map((l) => loopFromBackup(l, now));
    const bad = restored.filter((l) => !l).length;
    if (bad) return fail('invalid_sections', bad);
    const loops = restored as LoopProject[];
    if (new Set(loops.map((l) => l.id)).size !== loops.length) return fail('invalid_sections');
    const existing = await src.loops.listProjects();
    const ids = new Set(existing.map((l) => l.id));
    counts.loops.inBackup = loops.length;
    const all = [...existing];
    let conflicts = 0;
    for (const l of loops) {
      if (ids.has(l.id)) {
        counts.loops.kept++;
        continue;
      }
      if (conversationConflict(l.id, l.config, all)) conflicts++;
      all.push(l);
      plan.addLoops.push(l);
      counts.loops.added++;
    }
    if (conflicts) return fail('conflicts', conflicts);
  }

  if (parsed.sessionTabPreferences !== undefined && src.sessionTabs) {
    if (!isObj(parsed.sessionTabPreferences)) return fail('invalid_sections');
    plan.prefs = normalizeSessionTabPreferences(parsed.sessionTabPreferences);
    counts.sessionTabPreferences = true;
  }

  if (parsed.schedulerConfig !== undefined && src.scheduler) {
    const r = validateSchedulerSettings(parsed.schedulerConfig);
    if (!r.ok) return fail('invalid_sections', r.problems.length);
    plan.scheduler = r.config;
    counts.schedulerSettings = true;
  }
  return { ok: true, plan };
}

/** Device identity across every restored store: registry revisions, loop IDs and prompt version IDs. */
async function deviceToken(src: BackupSources, registryToken: string, projectIds: readonly string[]): Promise<string> {
  const parts: string[] = [];
  if (src.loops) parts.push(...(await src.loops.listProjects()).map((l) => `l:${l.id}`).sort());
  if (src.prompts) {
    for (const scope of scopesOf(projectIds)) {
      parts.push(...(await src.prompts.listVersions(scope)).map((v) => `v:${v.id}`));
      const a = await src.prompts.getActivation(scope);
      if (a) parts.push(`a:${a.id}=${a.activeVersionId}`);
    }
  }
  const s = parts.join(',');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${registryToken}|${parts.length}:${h.toString(16).padStart(8, '0')}`;
}

async function planWithSections(json: unknown, src: BackupSources, now: number): Promise<{ plan: RestorePlan; sections?: SectionPlan }> {
  const existing = await src.registry.list();
  const base = planRegistryRestore(json, existing);
  if (!base.ok) return { plan: base };
  const parsed = JSON.parse((json as string).trim()) as Record<string, unknown>;
  // Prompt scopes may name a project of the backup or of this device.
  const projectIds = [...new Set([...existing.map((p) => p.id), ...(parsed.projects as { id: string }[]).map((p) => p.id)])];
  const sections = await planSections(parsed, src, projectIds, now);
  if (!sections.ok) return { plan: sections };
  const stateToken = await deviceToken(src, base.stateToken, existing.map((p) => p.id));
  const version2 = parsed.version !== 1;
  return { plan: { ...base, stateToken, ...(version2 && { counts: { ...base.counts, sections: sections.plan.counts } }) }, sections: sections.plan };
}

/** Plans a restore of every section without writing anything. */
export async function planFullRestore(json: unknown, src: BackupSources, now: number): Promise<RestorePlan> {
  return (await planWithSections(json, src, now)).plan;
}

/**
 * Applies a planned restore: re-plans against the current device state,
 * refuses unless the owner confirmed and nothing changed since the preview,
 * then writes the registry projects (all or nothing) and the other sections.
 */
export async function applyFullRestore(json: unknown, stateToken: unknown, confirmed: unknown, src: BackupSources, now: number): Promise<RestoreResult> {
  if (confirmed !== true) return fail('not_confirmed');
  const saveMany = src.registry.saveMany?.bind(src.registry);
  if (!saveMany) return fail('changed');
  const { plan, sections } = await planWithSections(json, src, now);
  if (!plan.ok) return plan;
  if (plan.stateToken !== stateToken) return fail('changed');
  try {
    await saveMany(restoreWrites(json as string, await src.registry.list()));
  } catch (e) {
    // A concurrent edit or a store-level check: report a fixed code, never the store's message.
    if (e instanceof RegistryError) return fail(e.code === 'conflict' ? 'changed' : 'conflicts', Math.max(1, e.problems.length));
    throw e;
  }
  if (sections) {
    for (const v of sections.addVersions) await src.prompts!.addVersion(v);
    for (const a of sections.putActivations) await src.prompts!.putActivation(a);
    for (const l of sections.addLoops) await src.loops!.putProject(l);
    if (sections.prefs) await src.sessionTabs!.setPreferences(sections.prefs);
    if (sections.scheduler) await src.scheduler!.set(sections.scheduler);
  }
  return { ok: true, counts: plan.counts };
}
