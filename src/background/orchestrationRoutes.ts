import { assertConfirmed, previewDraft, type PreviewResult } from '../research/orchestration/configDraft';
import { RegistryError, migrateLegacyLoopProject, type RegistryProject } from '../research/orchestration/registry';
import type { RegistryStore } from '../research/orchestration/RegistryStore';
import type { LoopRollover } from '../research/loop/coordinatorRollover';
import type { LoopRepository } from '../research/loop/LoopRepository';
import { AgentError } from '../shared/types/results';
import type { RestoreResult } from '../research/orchestration/backupRestore';
import { applyFullRestore, exportFullBackup, planFullRestore, type BackupSources } from '../research/orchestration/fullBackup';
import type { SchedulerSettingsStore } from '../research/orchestration/schedulerSettings';
import {
  DEFAULT_MASTER_TEMPLATE,
  MAX_TEMPLATE_CHARS,
  PromptLibraryError,
  parsePromptScope,
  placeholderList,
  projectScope,
  promptPins,
  scopeView,
  validateTemplate,
  type PromptLibrary,
  type PromptLibraryView,
  type PromptScope,
} from '../research/orchestration/promptLibrary';
import { registerSharingView, setRegisterSharing, type RegisterSharingView } from '../research/verification/registerSharing';
import { checkProjectIsolation, DRIVE_ID_RE, normalizeProfile, validateProfile } from '../research/verification/projectProfile';
import type { VerificationProfileStore } from '../research/verification/profileStore';
import type { UiRequest, UiResponseMap } from '../shared/types/messages';

/** Project registry (#28) and its editor (#29). Local-only data; nothing here leaves the extension. */
export interface OrchestrationDeps {
  registry: RegistryStore;
  loops: Pick<LoopRepository, 'getProject'>;
  /** Master prompt library (#30). Absent: prompt requests are refused. */
  prompts?: PromptLibrary;
  now?: () => number;
  /** Coordinator rollover of loops, linked or not (#31). Absent: rollover requests are refused. */
  rollover?: Pick<LoopRollover, 'status' | 'start' | 'capture' | 'confirm' | 'cancel' | 'approveAuto'>;
  /**
   * After a pool was saved: session tabs for the loops linked to it (#66,
   * autoOpenOnSave). Navigation only; it runs after the response and its
   * failure never fails the save.
   */
  afterSave?(registryProjectId: string): Promise<void>;
  /** Owner-editable research scheduling (#36). Absent: scheduling requests are refused. */
  scheduler?: SchedulerSettingsStore;
  /** Local verification profiles, for the register sharing setting (#42). Absent: its requests are refused. */
  recoveryAccount?: () => Promise<string | undefined>;
  profiles?: Pick<VerificationProfileStore, 'all' | 'get' | 'put'>;
  /**
   * Full local backup (item 10): the other stores a version 2 backup covers.
   * Each is optional; the registry is always included. The scheduling
   * settings come from `scheduler`.
   */
  backup?: Omit<BackupSources, 'registry' | 'scheduler'>;
}

function backupSources(d: OrchestrationDeps): BackupSources {
  return { registry: d.registry, ...d.backup, ...(d.scheduler && { scheduler: d.scheduler }) };
}

function schedulerOf(d: OrchestrationDeps): SchedulerSettingsStore {
  if (!d.scheduler) throw new AgentError('INVALID_STATE', 'Research scheduling settings are not available here.');
  return d.scheduler;
}

/** Reads the register sharing setting of a saved project, after changing it when `shared` is given. */
async function registerSharing(d: OrchestrationDeps, projectId: unknown, shared?: unknown): Promise<RegisterSharingView> {
  if (!d.profiles) throw new AgentError('INVALID_STATE', 'Register sharing is not available here.');
  const project = (await d.registry.list()).find((p) => p.id === projectId);
  if (!project) throw new RegistryError('No such research project.', 'not_found');
  if (shared !== undefined) {
    if (typeof shared !== 'boolean') throw new AgentError('INVALID_ACTION', 'Register sharing must be on or off.');
    await setRegisterSharing(project.id, shared, d.profiles);
  }
  return (await registerSharingView(project.id, await d.registry.list(), d.profiles))!;
}

const LOOP_ID = /^[\w:.-]{1,200}$/;
const MAX_REPLY_CHARS = 200_000;

function rolloverOf(d: OrchestrationDeps, loopId: unknown): { r: NonNullable<OrchestrationDeps['rollover']>; id: string } {
  if (!d.rollover) throw new AgentError('INVALID_STATE', 'Coordinator rollover is not available here.');
  if (typeof loopId !== 'string' || !LOOP_ID.test(loopId)) throw new AgentError('INVALID_ACTION', 'Unknown research loop.');
  return { r: d.rollover, id: loopId };
}

function text(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string' || !v.trim()) throw new AgentError('INVALID_ACTION', `Paste ${what} first.`);
  if (v.length > max) throw new AgentError('INVALID_ACTION', `The ${what} is too long.`);
  return v;
}

type OrchRequest = Extract<UiRequest, { type: `orch${string}` }>;

export function isOrchestrationRequest(req: UiRequest): req is OrchRequest {
  return req.type.startsWith('orch');
}

export async function routeOrchestration(req: OrchRequest, d: OrchestrationDeps): Promise<UiResponseMap[OrchRequest['type']]> {
  const now = (d.now ?? Date.now)();
  switch (req.type) {
    case 'orchList':
      return d.registry.list();
    case 'orchPreview':
      return preview(req.draft, d, now);
    case 'orchSave': {
      const r = await preview(req.draft, d, now);
      if (!r.ok) throw new RegistryError(r.problems[0]!, 'invalid', r.problems);
      assertConfirmed(r.preview, req.confirmDestructive === true);
      const saved = await d.registry.save(r.preview.project, req.draft.baseRevision);
      if (d.afterSave) void d.afterSave(saved.id).catch(() => undefined);
      return saved;
    }
    case 'orchMigrateLegacy': {
      const lp = await d.loops.getProject(req.loopId);
      if (!lp) throw new RegistryError('No such research loop.', 'not_found');
      const p = migrateLegacyLoopProject(lp, now);
      const existing = await d.registry.get(p.id);
      return existing ?? d.registry.save(p, null);
    }
    case 'orchRolloverStatus': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.status(id);
    }
    case 'orchRolloverStart': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.start(id);
    }
    case 'orchRolloverCapture': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.capture(id, text(req.url, 'the new conversation link', 2_000).trim());
    }
    case 'orchRolloverConfirm': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.confirm(id, text(req.reply, "the new coordinator's reply", MAX_REPLY_CHARS));
    }
    case 'orchRolloverCancel': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.cancel(id);
    }
    case 'orchRolloverAuto': {
      const { r, id } = rolloverOf(d, req.loopId);
      const rolloverId = req.rolloverId;
      if (rolloverId !== undefined && (typeof rolloverId !== 'string' || rolloverId.length > 300)) throw new AgentError('INVALID_ACTION', 'Unknown rollover.');
      return r.approveAuto(id, rolloverId === undefined ? {} : { rolloverId });
    }
    case 'orchPromptList':
    case 'orchPromptValidate':
    case 'orchPromptCreate':
    case 'orchPromptActivate':
    case 'orchPromptRollback':
      return routePrompts(req, d, now);
    case 'orchBackupExport':
      if (req.confirmed !== true) throw new AgentError('INVALID_ACTION', 'Exporting the registry needs your explicit confirmation.');
      return exportFullBackup(backupSources(d), true, now);
    case 'orchBackupPreview':
      return planFullRestore(req.json, backupSources(d), now);
    case 'orchBackupRestore':
      return restore(req, d, now);
    case 'orchSchedulerGet':
      return schedulerOf(d).view();
    case 'orchSchedulerSet':
      return schedulerOf(d).set(req.config);
    case 'orchSchedulerReset':
      return schedulerOf(d).reset();
    case 'orchRecoveryGet':
    case 'orchRecoverySet': {
      if (!d.profiles) throw new AgentError('INVALID_STATE', 'Recovery settings are not available here.');
      const project = await d.registry.get(req.projectId);
      if (!project) throw new AgentError('INVALID_ACTION', 'No such research project.');
      const profile = await d.profiles.get(project.id);
      if (req.type === 'orchRecoveryGet') return { enabled: !!profile?.recovery && profile.recovery.rootFolderId === project.drive.folderId, folders: profile?.submissionFolders ?? {} };
      if (req.confirmed !== true || typeof req.enabled !== 'boolean' || req.revision !== project.revision) throw new AgentError('INVALID_ACTION', 'Confirm the saved project revision before changing recovery.');
      if (!req.enabled) {
        if (profile) await d.profiles.put({ ...profile, recovery: undefined });
        return { enabled: false, folders: profile?.submissionFolders ?? {} };
      }
      if (project.archived || !project.drive.folderId || !req.folders || typeof req.folders !== 'object' || Array.isArray(req.folders)) throw new AgentError('INVALID_ACTION', 'Recovery needs a saved project with a research root.');
      const accountId = await d.recoveryAccount?.();
      if (!accountId || (profile?.accountId && profile.accountId !== accountId)) throw new AgentError('AUTH_REQUIRED', 'Connect the matching Google account with the existing Drive publishing permission before enabling recovery.');
      const entries = Object.entries(req.folders);
      const enabled = project.researchers.filter((r) => r.enabled).map((r) => r.id);
      if (!enabled.length || entries.length !== enabled.length || entries.some(([r, f]) => !enabled.includes(r) || typeof f !== 'string' || !DRIVE_ID_RE.test(f) || f === project.drive.folderId) ||
          new Set(entries.map(([, f]) => f)).size !== entries.length) throw new AgentError('INVALID_ACTION', 'Enter one distinct submission folder ID for every enabled researcher.');
      const folders = Object.fromEntries(entries);
      const next = normalizeProfile({ ...profile, projectId: project.id, accountId, submissionFolders: folders,
        recovery: { accountId, rootFolderId: project.drive.folderId, submissionFolders: folders } }, now);
      if (validateProfile(next, project).length) throw new AgentError('INVALID_ACTION', 'The recovery submission folders or account are not valid.');
      const profiles = new Map((await d.profiles.all()).map((x) => [x.projectId, x]));
      profiles.set(project.id, next);
      const isolation = checkProjectIsolation((await d.registry.list()).map((project) => ({ project, profile: profiles.get(project.id) })));
      if (isolation.problems.some((x) => x.severity === 'error' && x.projectIds.includes(project.id))) throw new AgentError('INVALID_ACTION', 'Recovery folders overlap another project or the project configuration is invalid.');
      if ((await d.registry.get(project.id))?.revision !== req.revision) throw new AgentError('INVALID_STATE', 'The project changed. Review the saved project and confirm again.');
      await d.profiles.put(next);
      return { enabled: true, folders };
    }
    case 'orchRegisterSharingGet':
      return registerSharing(d, req.projectId);
    case 'orchRegisterSharingSet':
      return registerSharing(d, req.projectId, req.shared ?? null);
  }
}

/**
 * Applies a planned restore (#44 G6, item 10). Re-plans against the current
 * device state, refuses unless the owner confirmed and nothing changed since
 * the preview, then writes every project in one all-or-nothing step, then the
 * other sections of a version 2 backup.
 */
async function restore(req: Extract<OrchRequest, { type: 'orchBackupRestore' }>, d: OrchestrationDeps, now: number): Promise<RestoreResult> {
  if (req.confirmed !== true) return { ok: false, code: 'not_confirmed', problemCount: 1 };
  if (!d.registry.saveMany) throw new AgentError('INVALID_STATE', 'Restoring a backup is not available here.');
  return applyFullRestore(req.json, req.stateToken, req.confirmed, backupSources(d), now);
}

type PromptRequest = Extract<OrchRequest, { type: `orchPrompt${string}` }>;

/** Master prompt library (#30): every edit is a new immutable version; activation and rollback only move the active pointer. */
async function routePrompts(req: PromptRequest, d: OrchestrationDeps, now: number): Promise<UiResponseMap[PromptRequest['type']]> {
  const lib = d.prompts;
  if (!lib) throw new PromptLibraryError('The master prompt library is not available.');
  const scopeOf = async (raw: unknown): Promise<PromptScope> => {
    const scope = parsePromptScope(raw, (await d.registry.list()).map((p) => p.id));
    if (!scope) throw new PromptLibraryError('Unknown master prompt scope: use "global" or a stored project.');
    return scope;
  };
  switch (req.type) {
    case 'orchPromptList': {
      const projects = await d.registry.list();
      if (req.projectId !== undefined && !projects.some((p) => p.id === req.projectId)) throw new RegistryError('No such project.', 'not_found');
      const global = await scopeView(lib, 'global');
      const project = req.projectId === undefined ? undefined : await scopeView(lib, projectScope(req.projectId));
      const ids = new Set([...global.versions, ...(project?.versions ?? [])].map((v) => v.id));
      const view: PromptLibraryView = { global, ...(project && { project }), pins: promptPins(projects, ids), placeholders: placeholderList(), defaultTemplate: DEFAULT_MASTER_TEMPLATE };
      return view;
    }
    case 'orchPromptValidate':
      return typeof req.template === 'string' ? validateTemplate(req.template) : ['The master prompt must be text.'];
    case 'orchPromptCreate': {
      const scope = await scopeOf(req.scope);
      if (typeof req.template !== 'string') return { ok: false, problems: ['The master prompt must be text.'] };
      // validateTemplate also checks the length; this bound keeps the work small for oversized input.
      if (req.template.length > MAX_TEMPLATE_CHARS * 2) return { ok: false, problems: [`The master prompt is longer than ${MAX_TEMPLATE_CHARS} characters.`] };
      const problems = validateTemplate(req.template);
      if (problems.length) return { ok: false, problems };
      const note = typeof req.note === 'string' ? req.note : undefined;
      return { ok: true, version: await lib.createVersion(scope, req.template, now, note) };
    }
    case 'orchPromptActivate': {
      const scope = await scopeOf(req.scope);
      if (typeof req.versionId !== 'string') throw new PromptLibraryError('Choose a version to activate.');
      const [versions, current] = await Promise.all([lib.history(scope), lib.activation(scope)]);
      const target = versions.find((v) => v.id === req.versionId);
      const active = versions.find((v) => v.id === current?.activeVersionId);
      // Re-activating an older version is a rollback; the history records it as such.
      return lib.activate(scope, req.versionId, now, target && active && target.version < active.version ? 'rollback' : 'activate');
    }
    case 'orchPromptRollback':
      return lib.rollback(await scopeOf(req.scope), now);
  }
}

async function preview(draft: Parameters<typeof previewDraft>[0], d: OrchestrationDeps, now: number): Promise<PreviewResult> {
  const all: RegistryProject[] = await d.registry.list();
  const current = draft.projectId ? all.find((p) => p.id === draft.projectId) : undefined;
  return previewDraft(draft, current, all, now);
}
