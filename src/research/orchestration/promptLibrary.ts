/**
 * Versioned coordinator master prompt library (issue #30).
 *
 * One editable global master prompt plus optional per-project overrides.
 * Every edit creates a new immutable version with a SHA-256 digest; old
 * versions are never changed or deleted, so a coordinator generation (#28,
 * #31) can pin the exact version it was started with and a rollback only
 * moves the active pointer. Templates are validated: only known placeholders,
 * required placeholders present, no private conversation or Drive links
 * written into the template itself (those are rendered from local
 * configuration at send time, #44).
 *
 * Versions and rendered prompts are private owner data: stored only in the
 * local IndexedDB store `orchestrationPrompts`, never logged or uploaded.
 */
import { STORES, requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import { conversationIdentity, parseDriveFileId, parseDriveFolder } from '../loop/identity';
import { envelopeExample, evidencePrefix, rosterForPrompt } from './assignmentProtocol';
import type { RegistryProject, RosterSnapshot } from './registry';

export const TEMPLATE_SCHEMA = 1 as const;
export const MAX_TEMPLATE_CHARS = 50_000;

export const PLACEHOLDERS = {
  'project.id': 'Stable project ID',
  'project.name': 'Project name',
  'project.description': 'Project description',
  'governance.links': 'Governance documents (one per line)',
  roster: 'Researcher IDs, providers and required flags of the current wave (no links)',
  'wave.current': 'Current wave ID and number, or "none yet"',
  'assignments.pending': 'Assignments still open from earlier waves',
  'register.mapping': 'Authoritative register spreadsheet and range',
  'protocol.example': 'The assignments envelope schema the reply must follow',
} as const;
export type Placeholder = keyof typeof PLACEHOLDERS;
export const REQUIRED_PLACEHOLDERS: readonly Placeholder[] = ['roster', 'protocol.example'];

export type PromptScope = 'global' | `project:${string}`;

export interface PromptVersion {
  kind: 'version';
  /** `<scope>#<version>`: unique and never reused. */
  id: string;
  scope: PromptScope;
  version: number;
  schema: typeof TEMPLATE_SCHEMA;
  template: string;
  /** SHA-256 of the template, hex. */
  digest: string;
  /** The version this one was edited from. */
  parentId?: string;
  note?: string;
  createdAt: number;
}

export interface PromptActivation {
  kind: 'activation';
  id: `active:${PromptScope}`;
  scope: PromptScope;
  activeVersionId: string;
  history: { versionId: string; at: number; reason: 'activate' | 'rollback' }[];
}

export class PromptLibraryError extends Error {
  constructor(
    message: string,
    readonly problems: string[] = [],
  ) {
    super(message);
    this.name = 'PromptLibraryError';
  }
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

const PLACEHOLDER_RE = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** Problems with a template; empty when it can be saved. */
export function validateTemplate(template: string): string[] {
  const out: string[] = [];
  if (!template.trim()) return ['The master prompt is empty.'];
  if (template.length > MAX_TEMPLATE_CHARS) out.push(`The master prompt is longer than ${MAX_TEMPLATE_CHARS} characters.`);
  const used = new Set<string>();
  for (const m of template.matchAll(PLACEHOLDER_RE)) {
    const name = m[1]!;
    if (!(name in PLACEHOLDERS)) out.push(`Unknown placeholder {{${name.slice(0, 40)}}}.`);
    used.add(name);
  }
  if (/\{\{|\}\}/.test(template.replace(PLACEHOLDER_RE, ''))) out.push('Unbalanced {{ or }} in the master prompt.');
  for (const r of REQUIRED_PLACEHOLDERS) if (!used.has(r)) out.push(`The master prompt must include {{${r}}}.`);
  for (const m of template.matchAll(/https?:\/\/[^\s)\]>"'`]+/g)) {
    if (conversationIdentity(m[0]) || parseDriveFolder(m[0]) || parseDriveFileId(m[0])) {
      out.push('The master prompt must not contain conversation or Google Drive links; they are filled in from the local project configuration.');
      break;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

export interface PromptStore {
  getVersion(id: string): Promise<PromptVersion | undefined>;
  listVersions(scope: PromptScope): Promise<PromptVersion[]>;
  /** Adds a version; refuses an existing ID (versions are immutable). */
  addVersion(v: PromptVersion): Promise<void>;
  getActivation(scope: PromptScope): Promise<PromptActivation | undefined>;
  putActivation(a: PromptActivation): Promise<void>;
}

export class MemoryPromptStore implements PromptStore {
  readonly records = new Map<string, PromptVersion | PromptActivation>();
  async getVersion(id: string) {
    const r = this.records.get(id);
    return r?.kind === 'version' ? structuredClone(r) : undefined;
  }
  async listVersions(scope: PromptScope) {
    return [...this.records.values()].filter((r): r is PromptVersion => r.kind === 'version' && r.scope === scope).sort((a, b) => a.version - b.version).map((v) => structuredClone(v));
  }
  async addVersion(v: PromptVersion) {
    if (this.records.has(v.id)) throw new PromptLibraryError(`Version ${v.id} already exists; versions are immutable.`);
    this.records.set(v.id, structuredClone(v));
  }
  async getActivation(scope: PromptScope) {
    const r = this.records.get(`active:${scope}`);
    return r?.kind === 'activation' ? structuredClone(r) : undefined;
  }
  async putActivation(a: PromptActivation) {
    this.records.set(a.id, structuredClone(a));
  }
}

export class IndexedDbPromptStore implements PromptStore {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}
  private async store(mode: IDBTransactionMode) {
    const tx = (await this.getDb()).transaction(STORES.orchestrationPrompts, mode);
    return { tx, store: tx.objectStore(STORES.orchestrationPrompts) };
  }
  async getVersion(id: string) {
    const { store } = await this.store('readonly');
    const r = (await requestToPromise(store.get(id))) as PromptVersion | PromptActivation | undefined;
    return r?.kind === 'version' ? r : undefined;
  }
  async listVersions(scope: PromptScope) {
    const { store } = await this.store('readonly');
    const all = (await requestToPromise(store.index('scope').getAll(scope))) as (PromptVersion | PromptActivation)[];
    return all.filter((r): r is PromptVersion => r.kind === 'version').sort((a, b) => a.version - b.version);
  }
  async addVersion(v: PromptVersion) {
    const { tx, store } = await this.store('readwrite');
    // `add` fails on an existing key: an existing version can never be overwritten.
    store.add(structuredClone(v));
    try {
      await transactionDone(tx);
    } catch {
      throw new PromptLibraryError(`Version ${v.id} already exists; versions are immutable.`);
    }
  }
  async getActivation(scope: PromptScope) {
    const { store } = await this.store('readonly');
    const r = (await requestToPromise(store.get(`active:${scope}`))) as PromptActivation | undefined;
    return r?.kind === 'activation' ? r : undefined;
  }
  async putActivation(a: PromptActivation) {
    const { tx, store } = await this.store('readwrite');
    store.put(structuredClone(a));
    await transactionDone(tx);
  }
}

/* ------------------------------------------------------------------ */
/* Library                                                             */
/* ------------------------------------------------------------------ */

export const projectScope = (projectId: string): PromptScope => `project:${projectId}`;

export class PromptLibrary {
  constructor(private readonly store: PromptStore) {}

  /** Saves an edit as a new immutable version (not activated). */
  async createVersion(scope: PromptScope, template: string, now: number, note?: string): Promise<PromptVersion> {
    const problems = validateTemplate(template);
    if (problems.length) throw new PromptLibraryError(problems[0]!, problems);
    const existing = await this.store.listVersions(scope);
    const last = existing.at(-1);
    const version = (last?.version ?? 0) + 1;
    const v: PromptVersion = {
      kind: 'version',
      id: `${scope}#${version}`,
      scope,
      version,
      schema: TEMPLATE_SCHEMA,
      template,
      digest: await sha256Hex(template),
      ...(last && { parentId: last.id }),
      ...(note?.trim() && { note: note.trim().slice(0, 500) }),
      createdAt: now,
    };
    await this.store.addVersion(v);
    return v;
  }

  async activate(scope: PromptScope, versionId: string, now: number, reason: 'activate' | 'rollback' = 'activate'): Promise<PromptActivation> {
    const v = await this.store.getVersion(versionId);
    if (!v || v.scope !== scope) throw new PromptLibraryError(`Version ${versionId} does not belong to ${scope}.`);
    if (v.digest !== (await sha256Hex(v.template))) throw new PromptLibraryError(`Version ${versionId} does not match its digest; it was altered.`);
    const cur = await this.store.getActivation(scope);
    const a: PromptActivation = { kind: 'activation', id: `active:${scope}`, scope, activeVersionId: versionId, history: [...(cur?.history ?? []), { versionId, at: now, reason }].slice(-500) };
    await this.store.putActivation(a);
    return a;
  }

  /** Re-activates the version that was active before the current one. Every version is kept. */
  async rollback(scope: PromptScope, now: number): Promise<PromptActivation> {
    const cur = await this.store.getActivation(scope);
    if (!cur) throw new PromptLibraryError('Nothing to roll back: no version was activated.');
    const previous = [...cur.history].reverse().find((h) => h.versionId !== cur.activeVersionId);
    if (!previous) throw new PromptLibraryError('Nothing to roll back to: only one version was ever active.');
    return this.activate(scope, previous.versionId, now, 'rollback');
  }

  /** The version a new coordinator generation of this project starts with: the project override, else the global prompt. */
  async resolve(projectId: string): Promise<PromptVersion | undefined> {
    for (const scope of [projectScope(projectId), 'global'] as PromptScope[]) {
      const a = await this.store.getActivation(scope);
      if (a) return this.store.getVersion(a.activeVersionId);
    }
    return undefined;
  }

  /** A pinned version, checked against its digest. */
  async pinned(versionId: string): Promise<PromptVersion> {
    const v = await this.store.getVersion(versionId);
    if (!v) throw new PromptLibraryError(`The pinned master prompt version ${versionId} is missing.`);
    if (v.digest !== (await sha256Hex(v.template))) throw new PromptLibraryError(`The pinned master prompt version ${versionId} does not match its digest.`);
    return v;
  }

  history(scope: PromptScope) {
    return this.store.listVersions(scope);
  }

  /** The scope's activation record (active version and read-only activation history), if any. */
  activation(scope: PromptScope): Promise<PromptActivation | undefined> {
    return this.store.getActivation(scope);
  }
}

/* ------------------------------------------------------------------ */
/* Editor view (side panel, #30)                                       */
/* ------------------------------------------------------------------ */

/** A coordinator generation that was started with a version: the version must stay as it is. */
export interface PromptPin {
  versionId: string;
  projectId: string;
  projectName: string;
  generation: number;
  state: 'active' | 'archived';
}

export interface PromptScopeView {
  scope: PromptScope;
  /** Oldest first. Read-only: versions are never edited or deleted. */
  versions: PromptVersion[];
  activeVersionId?: string;
  activationHistory: PromptActivation['history'];
}

export interface PromptLibraryView {
  global: PromptScopeView;
  /** Present when the request named a project. */
  project?: PromptScopeView;
  /** Generations that reference a version of the listed scopes. */
  pins: PromptPin[];
  placeholders: { name: Placeholder; description: string; required: boolean }[];
  /** What coordinators are briefed with while no version is active. */
  defaultTemplate: string;
}

export type PromptCreateResult = { ok: true; version: PromptVersion } | { ok: false; problems: string[] };

/** `global`, or `project:<id>` for a project in `projectIds`; anything else is refused. */
export function parsePromptScope(raw: unknown, projectIds: readonly string[]): PromptScope | undefined {
  if (raw === 'global') return 'global';
  if (typeof raw !== 'string' || !raw.startsWith('project:')) return undefined;
  const id = raw.slice('project:'.length);
  return projectIds.includes(id) ? projectScope(id) : undefined;
}

/** Every coordinator generation that pinned one of `versionIds`. */
export function promptPins(projects: readonly Pick<RegistryProject, 'id' | 'name' | 'coordinator'>[], versionIds: ReadonlySet<string>): PromptPin[] {
  const out: PromptPin[] = [];
  for (const p of projects) {
    for (const g of [p.coordinator.active, ...p.coordinator.archived]) {
      if (g.promptVersionId && versionIds.has(g.promptVersionId)) out.push({ versionId: g.promptVersionId, projectId: p.id, projectName: p.name, generation: g.generation, state: g.state });
    }
  }
  return out;
}

export async function scopeView(lib: PromptLibrary, scope: PromptScope): Promise<PromptScopeView> {
  const [versions, a] = await Promise.all([lib.history(scope), lib.activation(scope)]);
  return { scope, versions, ...(a && { activeVersionId: a.activeVersionId }), activationHistory: a?.history ?? [] };
}

export const placeholderList = (): PromptLibraryView['placeholders'] =>
  (Object.keys(PLACEHOLDERS) as Placeholder[]).map((name) => ({ name, description: PLACEHOLDERS[name], required: REQUIRED_PLACEHOLDERS.includes(name) }));

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

export interface RenderContext {
  project: Pick<RegistryProject, 'id' | 'name' | 'description' | 'drive'>;
  roster: RosterSnapshot;
  wave?: { id: string; number: number };
  pending: { assignmentId: string; agentId: string; waveId: string }[];
  governanceLinks: string[];
}

export interface RenderedPrompt {
  text: string;
  versionId: string;
  digest: string;
}

/** Fills a version's placeholders. The result is sent only to the project's own coordinator conversation. */
export function renderMasterPrompt(v: PromptVersion, ctx: RenderContext): RenderedPrompt {
  const register = ctx.project.drive.registerSpreadsheetId
    ? `Spreadsheet ID ${ctx.project.drive.registerSpreadsheetId}${ctx.project.drive.registerRange ? `, range ${ctx.project.drive.registerRange}` : ''}`
    : 'No register is configured.';
  const values: Record<Placeholder, string> = {
    'project.id': ctx.project.id,
    'project.name': ctx.project.name,
    'project.description': ctx.project.description ?? '',
    'governance.links': ctx.governanceLinks.join('\n'),
    roster: rosterForPrompt(ctx.roster),
    'wave.current': ctx.wave ? `${ctx.wave.id} (wave ${ctx.wave.number})` : 'none yet',
    'assignments.pending': ctx.pending.length ? ctx.pending.map((p) => `- ${p.assignmentId} → ${p.agentId} (${p.waveId})`).join('\n') : 'none',
    'register.mapping': register,
    'protocol.example': '```json\n' + envelopeExample(ctx.project.id) + '\n```\n' + `Start every new evidence ID with "${evidencePrefix(ctx.project.id)}" and never reuse one: evidence IDs must differ between projects.`,
  };
  const text = v.template.replace(PLACEHOLDER_RE, (_m, name: string) => values[name as Placeholder] ?? '');
  return { text, versionId: v.id, digest: v.digest };
}

/** A starting global template the owner can edit. */
export const DEFAULT_MASTER_TEMPLATE = [
  'You are the research coordinator for the project "{{project.name}}" ({{project.id}}).',
  '{{project.description}}',
  '',
  'Governance:',
  '{{governance.links}}',
  '',
  'Researchers in this wave (address them only by these IDs):',
  '{{roster}}',
  '',
  'Current wave: {{wave.current}}',
  'Open assignments: {{assignments.pending}}',
  'Authoritative register: {{register.mapping}}',
  '',
  'Each time you receive "Next" with a nonce, reply with exactly one JSON object in a ```json block, copying the nonce:',
  '{{protocol.example}}',
].join('\n');
