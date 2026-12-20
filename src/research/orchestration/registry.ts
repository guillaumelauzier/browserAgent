/**
 * Project registry for expanded research orchestration (issue #28).
 *
 * The Milestone 7 loop (src/research/loop) drives one coordinator and exactly
 * one Perplexity and one Gemini conversation per project. This module is the
 * versioned schema that replaces that fixed roster:
 *
 *  - stable project IDs and stable, opaque researcher IDs that are distinct
 *    from the provider and never derived from array positions;
 *  - arbitrary arrays of Perplexity and Gemini researchers (any number per
 *    provider), each enabled/disabled and required/optional;
 *  - exactly one active ChatGPT coordinator generation plus archived ones
 *    (rollover, #31, archives instead of deleting);
 *  - Drive folder and register mappings;
 *  - an explicit, lossless migration from the legacy two-agent LoopConfig.
 *
 * Every value here is private owner configuration (#44): it lives only in the
 * extension's local IndexedDB and is never sent anywhere. Pure functions; the
 * store (./RegistryStore.ts) persists with compare-and-set on `revision`.
 */
import { conversationIdentity, parseDriveFolder } from '../loop/identity';
import type { LoopProject, LoopStatus } from '../loop/types';

export const REGISTRY_SCHEMA_VERSION = 1 as const;

export const RESEARCHER_PROVIDERS = ['perplexity', 'gemini'] as const;
export type ResearcherProvider = (typeof RESEARCHER_PROVIDERS)[number];

export const REGISTRY_LIMITS = {
  /** Researchers per provider in one project (the UI default is four). */
  maxPerProvider: 50,
  maxArchivedGenerations: 200,
  maxRetiredIds: 1_000,
  maxLabelChars: 80,
  maxRoleChars: 500,
  maxNameChars: 200,
  maxDescriptionChars: 10_000,
};

/**
 * Archives `old` and keeps the newest REGISTRY_LIMITS.maxArchivedGenerations
 * archived generations: the oldest are dropped and counted in
 * `prunedArchived`, so a coordinator rollover never fails because the history
 * is full. Pure.
 */
export function archiveGeneration(c: RegistryProject['coordinator'], old: CoordinatorGeneration): Pick<RegistryProject['coordinator'], 'archived' | 'prunedArchived'> {
  const all = [...c.archived, old];
  const drop = Math.max(0, all.length - REGISTRY_LIMITS.maxArchivedGenerations);
  const pruned = (c.prunedArchived ?? 0) + drop;
  return { archived: all.slice(drop), ...(pruned > 0 && { prunedArchived: pruned }) };
}

/** Opaque IDs: lowercase letters, digits and dashes, starting with a letter. */
export const STABLE_ID_RE = /^[a-z][a-z0-9-]{1,63}$/;

export interface ResearcherAgent {
  /** Stable, opaque, unique in the project, never reused after removal. */
  id: string;
  provider: ResearcherProvider;
  /** Owner-facing name ("Perplexity 3"). */
  label: string;
  /** The persistent conversation this researcher works in. */
  conversationUrl?: string;
  role: string;
  /** Higher runs first when the scheduler must choose (0–100). */
  priority: number;
  enabled: boolean;
  /** A required researcher must deliver before the wave may advance (#21 barrier). */
  required: boolean;
  /**
   * Account/profile binding: for Gemini the `/u/N` account index the
   * conversation must stay on; for others a local label of the signed-in
   * profile. Never used to switch accounts to evade limits.
   */
  account?: { index?: number; label?: string };
  createdAt: number;
  updatedAt: number;
}

export type GenerationState = 'active' | 'archived';

export interface CoordinatorGeneration {
  /** 1, 2, … in activation order. */
  generation: number;
  conversationUrl: string;
  state: GenerationState;
  /**
   * Master prompt version this generation was briefed with (#30): set once,
   * when it is first briefed or by the rollover that started it, and never
   * changed afterwards. Absent while it has only seen the built-in template.
   */
  promptVersionId?: string;
  /** SHA-256 digest (hex) of that version's template. */
  promptDigest?: string;
  activatedAt: number;
  archivedAt?: number;
  archiveReason?: 'rollover' | 'owner' | 'migration';
}

export interface RegistryDriveMapping {
  /** Folder researchers publish into. */
  folderId?: string;
  /** Authoritative master register spreadsheet (#38). */
  registerSpreadsheetId?: string;
  /** A1 range of the register, e.g. "Register!A1:H". */
  registerRange?: string;
  /** Permanent library folders, read-only for verification. */
  libraryFolderIds: string[];
}

export interface RegistryProject {
  schemaVersion: typeof REGISTRY_SCHEMA_VERSION;
  /** Stable project ID. */
  id: string;
  name: string;
  description?: string;
  /** Archived projects keep their history and release their conversations. */
  archived: boolean;
  /** Incremented on every save; the store compares it before writing. */
  revision: number;
  /**
   * `archived` keeps at most REGISTRY_LIMITS.maxArchivedGenerations, oldest
   * first; `prunedArchived` counts older generations dropped to stay under
   * that cap (a tombstone count: their conversation links are gone).
   */
  coordinator: { active: CoordinatorGeneration; archived: CoordinatorGeneration[]; prunedArchived?: number };
  researchers: ResearcherAgent[];
  /** IDs of removed researchers: never handed out again. */
  retiredAgentIds: string[];
  drive: RegistryDriveMapping;
  /** Set when the project was migrated from a legacy two-agent loop. */
  legacy?: { loopProjectId: string; migratedAt: number; agentIds: Partial<Record<ResearcherProvider, string>> };
  createdAt: number;
  updatedAt: number;
}

export class RegistryError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid' | 'conflict' | 'not_found' | 'cross_project',
    readonly problems: string[] = [],
  ) {
    super(message);
    this.name = 'RegistryError';
  }
}

const PROVIDER_LABEL: Record<ResearcherProvider, string> = { perplexity: 'Perplexity', gemini: 'Gemini' };

/* ------------------------------------------------------------------ */
/* IDs                                                                 */
/* ------------------------------------------------------------------ */

export type RandomSource = () => string;

const defaultRandom: RandomSource = () => {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => (b % 36).toString(36)).join('');
};

/**
 * A new researcher ID: provider prefix plus random suffix. Unique against the
 * project's current and retired IDs. Never computed from a position, so
 * reordering or removing rows cannot change another researcher's identity.
 */
export function newAgentId(provider: ResearcherProvider, taken: Iterable<string>, random: RandomSource = defaultRandom): string {
  const used = new Set(taken);
  for (let i = 0; i < 100; i++) {
    const id = `${provider}-${random().toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    if (STABLE_ID_RE.test(id) && !used.has(id)) return id;
  }
  throw new RegistryError('Could not allocate a unique researcher ID.', 'invalid');
}

export function newProjectId(random: RandomSource = defaultRandom): string {
  return `prj-${random().toLowerCase().replace(/[^a-z0-9]/g, '')}`;
}

const takenIds = (p: Pick<RegistryProject, 'researchers' | 'retiredAgentIds'>) => [...p.researchers.map((r) => r.id), ...p.retiredAgentIds];

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

/** `platform:key` of a conversation URL, or undefined. */
export function conversationKeyOf(url: string | undefined): string | undefined {
  const id = conversationIdentity(url);
  return id ? `${id.platform}:${id.key}` : undefined;
}

const geminiAccountIndex = (url: string | undefined): number | undefined => {
  const id = conversationIdentity(url);
  if (!id || id.platform !== 'gemini') return undefined;
  const m = id.key.match(/^u(\d+):/);
  return m ? Number(m[1]) : undefined;
};

/** Problems with one project's own data; empty when it is valid. */
export function validateProject(p: RegistryProject): string[] {
  const out: string[] = [];
  if (p.schemaVersion !== REGISTRY_SCHEMA_VERSION) out.push(`Unsupported registry schema version ${String(p.schemaVersion)}.`);
  if (!STABLE_ID_RE.test(p.id)) out.push(`Project ID "${p.id}" is not a stable ID.`);
  if (!p.name?.trim()) out.push('The project needs a name.');
  else if (p.name.length > REGISTRY_LIMITS.maxNameChars) out.push('The project name is too long.');
  if ((p.description?.length ?? 0) > REGISTRY_LIMITS.maxDescriptionChars) out.push('The description is too long.');
  if (!Number.isInteger(p.revision) || p.revision < 0) out.push('The revision must be a whole number.');

  // Coordinator generations: exactly one active, unique increasing numbers.
  const gens = [p.coordinator.active, ...p.coordinator.archived];
  if (p.coordinator.active.state !== 'active') out.push('The current coordinator generation is not marked active.');
  if (p.coordinator.archived.some((g) => g.state !== 'archived')) out.push('More than one coordinator generation is active.');
  if (new Set(gens.map((g) => g.generation)).size !== gens.length) out.push('Two coordinator generations share a number.');
  if (p.coordinator.archived.some((g) => g.generation >= p.coordinator.active.generation)) out.push('An archived coordinator generation is newer than the active one.');
  if (p.coordinator.archived.length > REGISTRY_LIMITS.maxArchivedGenerations) out.push('Too many archived coordinator generations.');
  if (p.coordinator.prunedArchived !== undefined && (!Number.isInteger(p.coordinator.prunedArchived) || p.coordinator.prunedArchived < 0)) out.push('The count of pruned coordinator generations is not valid.');
  for (const g of gens) if (g.promptDigest !== undefined && (!g.promptVersionId || !/^[0-9a-f]{64}$/.test(g.promptDigest))) out.push(`Coordinator generation ${g.generation} has a master prompt digest that is not valid.`);
  const coordKey = conversationKeyOf(p.coordinator.active.conversationUrl);
  if (!coordKey?.startsWith('chatgpt:')) out.push('The coordinator must be an existing ChatGPT conversation.');

  // Researchers.
  const ids = new Set<string>();
  const retired = new Set(p.retiredAgentIds);
  const conv = new Map<string, string>();
  if (coordKey) conv.set(coordKey, 'the coordinator');
  for (const g of p.coordinator.archived) {
    const k = conversationKeyOf(g.conversationUrl);
    if (k) conv.set(k, `coordinator generation ${g.generation}`);
  }
  const perProvider: Record<ResearcherProvider, number> = { perplexity: 0, gemini: 0 };
  for (const r of p.researchers) {
    const who = `Researcher "${r.label || r.id}"`;
    if (!STABLE_ID_RE.test(r.id)) out.push(`${who}: ID "${r.id}" is not a stable ID.`);
    if (ids.has(r.id)) out.push(`Duplicate researcher ID "${r.id}".`);
    if (retired.has(r.id)) out.push(`Researcher ID "${r.id}" was retired and cannot be reused.`);
    ids.add(r.id);
    if (!(RESEARCHER_PROVIDERS as readonly string[]).includes(r.provider)) {
      out.push(`${who}: unknown provider "${String(r.provider)}".`);
      continue;
    }
    perProvider[r.provider]++;
    if ((r.label?.length ?? 0) > REGISTRY_LIMITS.maxLabelChars) out.push(`${who}: the label is too long.`);
    if ((r.role?.length ?? 0) > REGISTRY_LIMITS.maxRoleChars) out.push(`${who}: the role is too long.`);
    if (!Number.isInteger(r.priority) || r.priority < 0 || r.priority > 100) out.push(`${who}: priority must be 0–100.`);
    if (r.required && !r.enabled) out.push(`${who} is required but disabled.`);
    if (r.conversationUrl) {
      const k = conversationKeyOf(r.conversationUrl);
      if (!k || !k.startsWith(`${r.provider}:`)) out.push(`${who}: the conversation link is not an existing ${PROVIDER_LABEL[r.provider]} conversation.`);
      else if (conv.has(k)) out.push(`${who} uses the same conversation as ${conv.get(k)}.`);
      else conv.set(k, `researcher "${r.label || r.id}"`);
      const idx = geminiAccountIndex(r.conversationUrl);
      if (r.provider === 'gemini' && r.account?.index !== undefined && idx !== r.account.index) out.push(`${who}: the conversation is on Google account /u/${idx ?? 0}, not the bound /u/${r.account.index}.`);
    } else if (r.enabled) out.push(`${who} is enabled but has no conversation link.`);
  }
  for (const prov of RESEARCHER_PROVIDERS) if (perProvider[prov] > REGISTRY_LIMITS.maxPerProvider) out.push(`More than ${REGISTRY_LIMITS.maxPerProvider} ${PROVIDER_LABEL[prov]} researchers.`);
  if (p.retiredAgentIds.length > REGISTRY_LIMITS.maxRetiredIds) out.push('Too many retired researcher IDs.');

  if (p.drive.folderId !== undefined && parseDriveFolder(p.drive.folderId) !== p.drive.folderId) out.push('The Drive folder is not a folder ID.');
  if (p.drive.registerSpreadsheetId !== undefined && !/^[A-Za-z0-9_-]{10,200}$/.test(p.drive.registerSpreadsheetId)) out.push('The register spreadsheet is not a spreadsheet ID.');
  for (const f of p.drive.libraryFolderIds) if (parseDriveFolder(f) !== f) out.push(`Library folder "${f}" is not a folder ID.`);
  return out;
}

/**
 * Problems across projects: duplicate project IDs, and the same conversation
 * (any role, archived coordinators included) used by two unarchived projects.
 */
export function validateRegistry(projects: readonly RegistryProject[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const owner = new Map<string, string>();
  for (const p of projects) {
    if (seen.has(p.id)) out.push(`Duplicate project ID "${p.id}".`);
    seen.add(p.id);
    if (p.archived) continue;
    for (const url of projectConversationUrls(p)) {
      const k = conversationKeyOf(url);
      if (!k) continue;
      const other = owner.get(k);
      if (other && other !== p.id) out.push(`Projects "${other}" and "${p.id}" use the same conversation.`);
      else owner.set(k, p.id);
    }
  }
  return out;
}

export function projectConversationUrls(p: RegistryProject): string[] {
  return [p.coordinator.active.conversationUrl, ...p.coordinator.archived.map((g) => g.conversationUrl), ...p.researchers.flatMap((r) => (r.conversationUrl ? [r.conversationUrl] : []))];
}

export function assertValid(p: RegistryProject): void {
  const problems = validateProject(p);
  if (problems.length) throw new RegistryError(`The project configuration is not valid: ${problems[0]}`, 'invalid', problems);
}

/* ------------------------------------------------------------------ */
/* Edits (pure: each returns a new project with revision + 1)          */
/* ------------------------------------------------------------------ */

const bump = (p: RegistryProject, now: number): RegistryProject => ({ ...structuredClone(p), revision: p.revision + 1, updatedAt: now });

export interface NewResearcherInput {
  provider: ResearcherProvider;
  label?: string;
  conversationUrl?: string;
  role?: string;
  priority?: number;
  enabled?: boolean;
  required?: boolean;
  account?: ResearcherAgent['account'];
  /** Only for migration/import: keep an existing stable ID. */
  id?: string;
}

export function addResearcher(p: RegistryProject, input: NewResearcherInput, now: number, random?: RandomSource): RegistryProject {
  const next = bump(p, now);
  const id = input.id ?? newAgentId(input.provider, takenIds(p), random);
  const count = p.researchers.filter((r) => r.provider === input.provider).length + 1;
  const enabled = input.enabled ?? !!input.conversationUrl;
  next.researchers.push({
    id,
    provider: input.provider,
    label: input.label?.trim() || `${PROVIDER_LABEL[input.provider]} ${count}`,
    ...(input.conversationUrl && { conversationUrl: input.conversationUrl.trim() }),
    role: input.role?.trim() ?? '',
    priority: input.priority ?? 50,
    enabled,
    required: input.required ?? enabled,
    ...(input.account && { account: input.account }),
    createdAt: now,
    updatedAt: now,
  });
  assertValid(next);
  return next;
}

export type ResearcherPatch = Partial<Pick<ResearcherAgent, 'label' | 'conversationUrl' | 'role' | 'priority' | 'enabled' | 'required' | 'account'>>;

export function updateResearcher(p: RegistryProject, id: string, patch: ResearcherPatch, now: number): RegistryProject {
  const next = bump(p, now);
  const r = next.researchers.find((x) => x.id === id);
  if (!r) throw new RegistryError(`No researcher "${id}" in this project.`, 'not_found');
  Object.assign(r, patch, { updatedAt: now });
  if (patch.conversationUrl === undefined && 'conversationUrl' in patch) delete r.conversationUrl;
  assertValid(next);
  return next;
}

/** Removes a researcher; its ID is retired forever. Waves already started keep their own roster snapshot. */
export function removeResearcher(p: RegistryProject, id: string, now: number): RegistryProject {
  if (!p.researchers.some((r) => r.id === id)) throw new RegistryError(`No researcher "${id}" in this project.`, 'not_found');
  const next = bump(p, now);
  next.researchers = next.researchers.filter((r) => r.id !== id);
  next.retiredAgentIds.push(id);
  assertValid(next);
  return next;
}

export interface NewProjectInput {
  name: string;
  description?: string;
  coordinatorUrl: string;
  researchers?: NewResearcherInput[];
  drive?: Partial<RegistryDriveMapping>;
  id?: string;
}

export function createProject(input: NewProjectInput, now: number, random?: RandomSource): RegistryProject {
  let p: RegistryProject = {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    id: input.id ?? newProjectId(random),
    name: input.name.trim(),
    ...(input.description?.trim() && { description: input.description.trim() }),
    archived: false,
    revision: 0,
    coordinator: { active: { generation: 1, conversationUrl: input.coordinatorUrl.trim(), state: 'active', activatedAt: now }, archived: [] },
    researchers: [],
    retiredAgentIds: [],
    drive: { libraryFolderIds: [], ...input.drive },
    createdAt: now,
    updatedAt: now,
  };
  assertValid(p);
  for (const r of input.researchers ?? []) p = addResearcher(p, r, now, random);
  return { ...p, revision: 0 };
}

/* ------------------------------------------------------------------ */
/* Lookup and isolation                                                */
/* ------------------------------------------------------------------ */

/**
 * The researcher `agentId` of project `projectId`. A researcher ID resolves
 * only inside its own project: asking another project for it is refused, so a
 * wave of one project can never address another project's conversation.
 */
export function resolveResearcher(projects: readonly RegistryProject[], projectId: string, agentId: string): ResearcherAgent {
  const p = projects.find((x) => x.id === projectId);
  if (!p) throw new RegistryError(`No project "${projectId}".`, 'not_found');
  const r = p.researchers.find((x) => x.id === agentId);
  if (r) return r;
  if (projects.some((x) => x.id !== projectId && x.researchers.some((y) => y.id === agentId))) {
    throw new RegistryError(`Researcher "${agentId}" belongs to another project.`, 'cross_project');
  }
  throw new RegistryError(`No researcher "${agentId}" in project "${projectId}".`, 'not_found');
}

/* ------------------------------------------------------------------ */
/* Wave roster snapshots                                               */
/* ------------------------------------------------------------------ */

export interface RosterEntry {
  agentId: string;
  provider: ResearcherProvider;
  required: boolean;
  priority: number;
  conversationKey: string;
}

export interface RosterSnapshot {
  projectId: string;
  waveId: string;
  /** Registry revision the snapshot was taken from. */
  revision: number;
  coordinatorGeneration: number;
  agents: readonly RosterEntry[];
  takenAt: number;
}

/**
 * The roster a wave is frozen to: enabled researchers with a conversation, at
 * this revision. Later edits to the registry (adding, disabling or removing a
 * researcher) never change a snapshot already taken.
 */
export function snapshotRoster(p: RegistryProject, waveId: string, now: number): RosterSnapshot {
  assertValid(p);
  const agents = p.researchers
    .filter((r) => r.enabled && r.conversationUrl)
    .map((r) => Object.freeze({ agentId: r.id, provider: r.provider, required: r.required, priority: r.priority, conversationKey: conversationKeyOf(r.conversationUrl)! }));
  return Object.freeze({ projectId: p.id, waveId, revision: p.revision, coordinatorGeneration: p.coordinator.active.generation, agents: Object.freeze(agents), takenAt: now });
}

/* ------------------------------------------------------------------ */
/* Legacy migration                                                    */
/* ------------------------------------------------------------------ */

const LEGACY_FINISHED: readonly LoopStatus[] = ['completed', 'stopped'];

/** The registry project ID a legacy loop project migrates to (deterministic; the loop ID itself when it is a stable ID). */
export function legacyRegistryProjectId(loopProjectId: string): string {
  return STABLE_ID_RE.test(loopProjectId) ? loopProjectId : `legacy-${loopProjectId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40) || 'project'}`;
}

/**
 * Explicit, lossless migration of a legacy two-agent loop project. The legacy
 * researcher keys `perplexity` and `gemini` become the researchers' stable IDs,
 * so assignments and turns recorded with `agent: 'perplexity'` keep pointing at
 * the same researcher. The loop project ID becomes the registry project ID
 * when it is a stable ID. A disabled agent is kept, disabled. A master
 * register configured for the legacy delivery gate (#8) becomes the pool's
 * register. Running it again
 * on the same input gives the same project.
 */
export function migrateLegacyLoopProject(lp: Pick<LoopProject, 'id' | 'config' | 'status' | 'createdAt' | 'updatedAt'>, now: number): RegistryProject {
  const c = lp.config;
  const id = legacyRegistryProjectId(lp.id);
  const researchers: ResearcherAgent[] = [];
  const agentIds: Partial<Record<ResearcherProvider, string>> = {};
  for (const provider of RESEARCHER_PROVIDERS) {
    const a = c.agents[provider];
    if (!a) continue;
    const enabled = a.enabled && !!a.url;
    agentIds[provider] = provider;
    researchers.push({
      id: provider,
      provider,
      label: PROVIDER_LABEL[provider],
      ...(a.url && { conversationUrl: a.url }),
      role: a.role ?? '',
      priority: 50,
      enabled,
      required: enabled,
      createdAt: lp.createdAt,
      updatedAt: lp.updatedAt,
    });
  }
  const p: RegistryProject = {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    id,
    name: c.projectName,
    ...(c.description && { description: c.description }),
    archived: LEGACY_FINISHED.includes(lp.status),
    revision: 0,
    coordinator: { active: { generation: 1, conversationUrl: c.coordinatorUrl, state: 'active', activatedAt: lp.createdAt }, archived: [] },
    researchers,
    retiredAgentIds: [],
    // The legacy delivery gate's master register (#8) is the pool's register: nothing configured is lost.
    drive: { ...(c.driveFolderId && { folderId: c.driveFolderId }), ...(c.deliveryGate?.register && { registerSpreadsheetId: c.deliveryGate.register.spreadsheetId, registerRange: c.deliveryGate.register.range }), libraryFolderIds: [] },
    legacy: { loopProjectId: lp.id, migratedAt: now, agentIds },
    createdAt: lp.createdAt,
    updatedAt: now,
  };
  assertValid(p);
  return p;
}
