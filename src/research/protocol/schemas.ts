/**
 * Versioned research protocol documents (issue #56).
 *
 * Four document kinds are published as JSON Schema (draft 2020-12) under
 * docs/schemas/ and validated here at runtime without dependencies:
 *
 *  - project-roster.v1        who works on a project (opaque agent ids, provider, required/optional)
 *  - assignment.v1            one validated assignment for one agent in one wave
 *  - receipt.v1               an agent's untrusted delivery claim plus the independent Drive check
 *  - coordinator-recovery.v1  the persisted intent of a coordinator rollover (#31)
 *
 * Every document carries `kind` and an integer `schemaVersion`. Unknown kinds
 * and unknown (including future) versions are rejected explicitly; older
 * versions are upgraded through MIGRATIONS before validation. Objects are
 * closed (unknown fields are errors): a new field means a new version.
 *
 * These are additive contracts. They do not replace the loop's stored types
 * (src/research/loop/types.ts) or IndexedDB records; the importers at the end
 * map the current runtime records onto them. See docs/schemas/README.md for
 * field-name mapping and ADR-013 in docs/ARCHITECTURE-DECISIONS.md.
 */
import { PROTOCOL_LIMITS } from '../loop/protocol';
import { conversationRef } from '../loop/isolation';
import { LOOP_AGENTS, SESSION_PLATFORM, type LoopAssignment, type LoopConfig } from '../loop/types';
import { RESEARCH_PLATFORMS, type ResearchPlatform } from '../types';

export const PROTOCOL_KINDS = ['project-roster', 'assignment', 'receipt', 'coordinator-recovery'] as const;
export type ProtocolKind = (typeof PROTOCOL_KINDS)[number];

/** The version each kind is written in today. */
export const CURRENT_SCHEMA_VERSION: Readonly<Record<ProtocolKind, number>> = {
  'project-roster': 1,
  assignment: 1,
  receipt: 1,
  'coordinator-recovery': 1,
};

/** `$id` of each published schema file (docs/schemas/<kind>.v<version>.json). */
export const SCHEMA_ID_BASE = 'https://browser-agent.invalid/schemas/research/';
export const schemaId = (kind: ProtocolKind, version = CURRENT_SCHEMA_VERSION[kind]) => `${SCHEMA_ID_BASE}${kind}.v${version}.json`;

/* ------------------------------------------------------------------ */
/* Shapes shared by the validator and the JSON Schema files            */
/* ------------------------------------------------------------------ */

export interface ObjectShape {
  readonly required: readonly string[];
  /** Every property the object may have (closed objects). */
  readonly properties: readonly string[];
}

/**
 * Required and allowed properties of every object in each document, keyed by
 * a JSON-pointer-like path ('' is the root, '/agents/items' an array item).
 * The validator enforces these; a unit test checks that the JSON Schema files
 * declare exactly the same `required` and `properties` at the same paths.
 */
export const SCHEMA_SHAPES: Readonly<Record<ProtocolKind, Readonly<Record<string, ObjectShape>>>> = {
  'project-roster': {
    '': { required: ['kind', 'schemaVersion', 'projectId', 'revision', 'coordinator', 'agents'], properties: ['kind', 'schemaVersion', 'projectId', 'revision', 'coordinator', 'agents', 'driveFolderId'] },
    '/coordinator': { required: ['generation', 'provider'], properties: ['generation', 'provider', 'conversationRef'] },
    '/agents/items': { required: ['agentId', 'provider', 'enabled', 'required'], properties: ['agentId', 'provider', 'enabled', 'required', 'role', 'conversationRef'] },
  },
  assignment: {
    '': {
      required: ['kind', 'schemaVersion', 'projectId', 'waveId', 'round', 'researchId', 'assignmentId', 'agentId', 'provider', 'prompt', 'destination', 'expectedFile', 'required', 'idempotencyKey'],
      properties: ['kind', 'schemaVersion', 'projectId', 'waveId', 'round', 'researchId', 'assignmentId', 'agentId', 'provider', 'prompt', 'destination', 'expectedFile', 'required', 'idempotencyKey', 'objective', 'deliverables', 'completionRequirements'],
    },
    '/destination': { required: ['driveFolderId'], properties: ['driveFolderId'] },
  },
  receipt: {
    '': {
      required: ['kind', 'schemaVersion', 'projectId', 'assignmentId', 'agentId', 'researchId', 'round', 'reported', 'verification'],
      properties: ['kind', 'schemaVersion', 'projectId', 'assignmentId', 'agentId', 'researchId', 'round', 'reported', 'verification', 'evidenceIds', 'limitations'],
    },
    '/reported': { required: ['status'], properties: ['status', 'documentTitle', 'driveUrl', 'fileId'] },
    '/verification': { required: ['status', 'checkedAt'], properties: ['status', 'checkedAt', 'method', 'content', 'fileId', 'modifiedTime', 'contentChars', 'message'] },
  },
  'coordinator-recovery': {
    '': {
      required: ['kind', 'schemaVersion', 'projectId', 'fromGeneration', 'toGeneration', 'state', 'previousConversationRef', 'pendingAssignmentIds', 'lastAcceptedRound', 'usedResearchIds', 'frozenAt'],
      properties: ['kind', 'schemaVersion', 'projectId', 'fromGeneration', 'toGeneration', 'state', 'previousConversationRef', 'pendingAssignmentIds', 'lastAcceptedRound', 'usedResearchIds', 'frozenAt', 'successorConversationRef', 'activatedAt', 'rolledBackAt', 'reason', 'masterPromptVersion'],
    },
  },
};

/** Value rules shared with the JSON Schema files (patterns are the same strings). */
export const PATTERNS = {
  /** Opaque stable identifiers (project, wave, assignment, agent). Never derived from array positions. */
  id: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
  /** Same rule as the loop protocol's research_id (src/research/loop/protocol.ts). */
  researchId: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
  /** Same rule as parseDriveFolder/parseDriveFileId (src/research/loop/identity.ts). */
  driveId: '^[A-Za-z0-9_-]{10,200}$',
  /** Non-reversible conversation reference from conversationRef() (src/research/loop/isolation.ts). */
  conversationRef: '^(chatgpt|perplexity|gemini)#[0-9a-f]{8}$',
  driveUrl: '^https://(docs|drive)\\.google\\.com/',
  /** A file name: no slashes or backslashes. */
  fileName: '^[^/\\\\]+$',
} as const;

export const LIMITS = {
  maxRosterAgents: 256,
  maxRoleChars: PROTOCOL_LIMITS.maxItemChars,
  maxPromptChars: PROTOCOL_LIMITS.maxPromptChars,
  maxObjectiveChars: PROTOCOL_LIMITS.maxObjectiveChars,
  maxListItems: PROTOCOL_LIMITS.maxListItems,
  maxItemChars: PROTOCOL_LIMITS.maxItemChars,
  maxFileNameChars: PROTOCOL_LIMITS.maxFileNameChars,
  maxStatusChars: 40,
  maxMessageChars: 2_000,
  maxIds: 1_000,
} as const;

export const VERIFICATION_STATUSES = ['verified', 'missing', 'ambiguous', 'rejected', 'error'] as const;
export const VERIFICATION_METHODS = ['drive_api', 'user_attested'] as const;
export const CONTENT_CHECKS = ['checked', 'metadata_only', 'not_checked'] as const;
export const RECOVERY_STATES = ['frozen', 'successor_pending', 'verifying', 'activated', 'rolled_back'] as const;

/* ------------------------------------------------------------------ */
/* Document types                                                      */
/* ------------------------------------------------------------------ */

export interface RosterAgentV1 {
  agentId: string;
  provider: ResearchPlatform;
  enabled: boolean;
  required: boolean;
  role?: string;
  conversationRef?: string;
}

export interface ProjectRosterV1 {
  kind: 'project-roster';
  schemaVersion: 1;
  projectId: string;
  /** Increases whenever the roster changes; a wave snapshots the revision it started with. */
  revision: number;
  coordinator: { generation: number; provider: ResearchPlatform; conversationRef?: string };
  agents: RosterAgentV1[];
  driveFolderId?: string;
}

export interface AssignmentV1 {
  kind: 'assignment';
  schemaVersion: 1;
  projectId: string;
  waveId: string;
  round: number;
  researchId: string;
  assignmentId: string;
  agentId: string;
  provider: ResearchPlatform;
  prompt: string;
  destination: { driveFolderId: string };
  expectedFile: string;
  required: boolean;
  idempotencyKey: string;
  objective?: string;
  deliverables?: string[];
  completionRequirements?: string[];
}

export interface ReceiptV1 {
  kind: 'receipt';
  schemaVersion: 1;
  projectId: string;
  assignmentId: string;
  agentId: string;
  researchId: string;
  round: number;
  /** What the agent said (untrusted). */
  reported: { status: string; documentTitle?: string; driveUrl?: string; fileId?: string };
  /** What the extension checked itself. Delivery only: says nothing about accuracy (#62). */
  verification: {
    status: (typeof VERIFICATION_STATUSES)[number];
    checkedAt: number;
    method?: (typeof VERIFICATION_METHODS)[number];
    content?: (typeof CONTENT_CHECKS)[number];
    fileId?: string;
    modifiedTime?: string;
    contentChars?: number;
    message?: string;
  };
  evidenceIds?: string[];
  limitations?: string[];
}

export interface CoordinatorRecoveryV1 {
  kind: 'coordinator-recovery';
  schemaVersion: 1;
  projectId: string;
  fromGeneration: number;
  toGeneration: number;
  state: (typeof RECOVERY_STATES)[number];
  previousConversationRef: string;
  pendingAssignmentIds: string[];
  lastAcceptedRound: number;
  usedResearchIds: string[];
  frozenAt: number;
  successorConversationRef?: string;
  activatedAt?: number;
  rolledBackAt?: number;
  reason?: string;
  masterPromptVersion?: string;
}

export interface ProtocolDocuments {
  'project-roster': ProjectRosterV1;
  assignment: AssignmentV1;
  receipt: ReceiptV1;
  'coordinator-recovery': CoordinatorRecoveryV1;
}
export type ProtocolDocument = ProtocolDocuments[ProtocolKind];

export type ValidationResult<T> = { ok: true; value: T; migratedFrom?: number } | { ok: false; errors: string[] };

/* ------------------------------------------------------------------ */
/* Migrations                                                          */
/* ------------------------------------------------------------------ */

type Doc = Record<string, unknown>;
/** `MIGRATIONS[kind][n]` upgrades a version-n document to version n+1. Empty while v1 is the only version. */
export const MIGRATIONS: Readonly<Record<ProtocolKind, Readonly<Record<number, (doc: Doc) => Doc>>>> = {
  'project-roster': {},
  assignment: {},
  receipt: {},
  'coordinator-recovery': {},
};

const isRecord = (v: unknown): v is Doc => typeof v === 'object' && v !== null && !Array.isArray(v);
const isKind = (v: unknown): v is ProtocolKind => typeof v === 'string' && (PROTOCOL_KINDS as readonly string[]).includes(v);

/**
 * Brings a document to its kind's current version. Rejects unknown kinds,
 * a missing or non-integer version, versions newer than this build knows and
 * versions with no migration path. Never guesses: legacy records without a
 * version go through the explicit importers below, not through here.
 */
export function migrateDocument(raw: unknown, migrations: typeof MIGRATIONS = MIGRATIONS, current: typeof CURRENT_SCHEMA_VERSION = CURRENT_SCHEMA_VERSION): { ok: true; doc: Doc; kind: ProtocolKind; from: number } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: 'The document is not a JSON object.' };
  if (!isKind(raw.kind)) return { ok: false, error: `Unknown document kind ${JSON.stringify(raw.kind)}; expected one of ${PROTOCOL_KINDS.join(', ')}.` };
  const kind = raw.kind;
  const v = raw.schemaVersion;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return { ok: false, error: `${kind}: schemaVersion must be a positive integer (legacy records without a version need an explicit importer).` };
  const target = current[kind];
  if (v > target) return { ok: false, error: `${kind}: unsupported schemaVersion ${v}; this build reads up to version ${target}. Update the extension; the document was not changed.` };
  let doc: Doc = structuredClone(raw);
  for (let n = v; n < target; n++) {
    const step = migrations[kind][n];
    if (!step) return { ok: false, error: `${kind}: no migration from schemaVersion ${n} to ${n + 1}.` };
    doc = step(doc);
    if (doc.schemaVersion !== n + 1) return { ok: false, error: `${kind}: the migration from version ${n} did not produce version ${n + 1}.` };
  }
  return { ok: true, doc, kind, from: v };
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

const RE = Object.fromEntries(Object.entries(PATTERNS).map(([k, v]) => [k, new RegExp(v)])) as Record<keyof typeof PATTERNS, RegExp>;

interface StrOpts {
  pattern?: RegExp;
  max?: number;
  min?: number;
}

class Checker {
  readonly errors: string[] = [];
  constructor(private readonly kind: ProtocolKind) {}

  fail(path: string, msg: string): void {
    if (this.errors.length < 50) this.errors.push(`${path || '/'}: ${msg}`);
  }

  /** Required, closed object; returns false when it is not an object at all. */
  object(v: unknown, path: string, shapePath: string): v is Doc {
    if (!isRecord(v)) {
      this.fail(path, 'must be an object');
      return false;
    }
    const shape = SCHEMA_SHAPES[this.kind][shapePath]!;
    for (const k of shape.required) if (!(k in v) || v[k] === undefined) this.fail(`${path}/${k}`, 'is required');
    for (const k of Object.keys(v)) if (!shape.properties.includes(k)) this.fail(`${path}/${k}`, 'is not allowed (unknown field)');
    return true;
  }

  str(o: Doc, key: string, path: string, opts: StrOpts = {}): string | undefined {
    const v = o[key];
    if (v === undefined) return undefined;
    return this.strValue(v, `${path}/${key}`, opts);
  }

  strValue(v: unknown, p: string, opts: StrOpts): string | undefined {
    if (typeof v !== 'string') return void this.fail(p, 'must be a string');
    if (v.length < (opts.min ?? 1)) return void this.fail(p, 'must not be empty');
    if (opts.max !== undefined && v.length > opts.max) return void this.fail(p, `must be at most ${opts.max} characters`);
    if (opts.pattern && !opts.pattern.test(v)) return void this.fail(p, `does not match ${opts.pattern.source}`);
    return v;
  }

  int(o: Doc, key: string, path: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
    const v = o[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return void this.fail(`${path}/${key}`, `must be an integer from ${min} to ${max}`);
    return v;
  }

  bool(o: Doc, key: string, path: string): boolean | undefined {
    const v = o[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') return void this.fail(`${path}/${key}`, 'must be true or false');
    return v;
  }

  oneOf<T extends string>(o: Doc, key: string, path: string, values: readonly T[]): T | undefined {
    const v = o[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || !(values as readonly string[]).includes(v)) return void this.fail(`${path}/${key}`, `must be one of ${values.join(', ')}`);
    return v as T;
  }

  constant(o: Doc, key: string, value: string | number): void {
    if (key in o && o[key] !== value) this.fail(`/${key}`, `must be ${JSON.stringify(value)}`);
  }

  list(o: Doc, key: string, path: string, opts: { maxItems: number; item: StrOpts; unique?: 'exact' | 'caseless' }): string[] | undefined {
    const v = o[key];
    if (v === undefined) return undefined;
    const p = `${path}/${key}`;
    if (!Array.isArray(v)) return void this.fail(p, 'must be an array');
    if (v.length > opts.maxItems) return void this.fail(p, `must have at most ${opts.maxItems} items`);
    const out: string[] = [];
    v.forEach((x, i) => {
      const s = this.strValue(x, `${p}/${i}`, opts.item);
      if (s !== undefined) out.push(s);
    });
    if (opts.unique) {
      const seen = new Set<string>();
      for (const s of out) {
        const k = opts.unique === 'caseless' ? s.toLowerCase() : s;
        if (seen.has(k)) this.fail(p, `contains the duplicate ${JSON.stringify(s)}`);
        seen.add(k);
      }
    }
    return out;
  }
}

const textList = { maxItems: LIMITS.maxListItems, item: { max: LIMITS.maxItemChars } };

function checkRoster(o: Doc, c: Checker): void {
  c.str(o, 'projectId', '', { pattern: RE.id });
  c.int(o, 'revision', '', 1);
  c.str(o, 'driveFolderId', '', { pattern: RE.driveId });
  let coordinatorRef: string | undefined;
  if ('coordinator' in o && c.object(o.coordinator, '/coordinator', '/coordinator')) {
    const co = o.coordinator as Doc;
    c.int(co, 'generation', '/coordinator', 1);
    c.oneOf(co, 'provider', '/coordinator', RESEARCH_PLATFORMS);
    coordinatorRef = c.str(co, 'conversationRef', '/coordinator', { pattern: RE.conversationRef });
  }
  if (!('agents' in o)) return;
  if (!Array.isArray(o.agents)) return c.fail('/agents', 'must be an array');
  if (o.agents.length < 1 || o.agents.length > LIMITS.maxRosterAgents) c.fail('/agents', `must have 1 to ${LIMITS.maxRosterAgents} agents`);
  const ids = new Set<string>();
  const refs = new Map<string, string>();
  o.agents.forEach((a, i) => {
    const p = `/agents/${i}`;
    if (!c.object(a, p, '/agents/items')) return;
    const id = c.str(a, 'agentId', p, { pattern: RE.id });
    c.oneOf(a, 'provider', p, RESEARCH_PLATFORMS);
    const enabled = c.bool(a, 'enabled', p);
    const required = c.bool(a, 'required', p);
    c.str(a, 'role', p, { max: LIMITS.maxRoleChars });
    const ref = c.str(a, 'conversationRef', p, { pattern: RE.conversationRef });
    if (id !== undefined) {
      if (id.toLowerCase() === 'coordinator') c.fail(`${p}/agentId`, '"coordinator" is reserved');
      if (ids.has(id.toLowerCase())) c.fail(`${p}/agentId`, `duplicate agent id ${JSON.stringify(id)}`);
      ids.add(id.toLowerCase());
    }
    if (required === true && enabled === false) c.fail(`${p}/required`, 'a required agent must be enabled');
    if (ref !== undefined) {
      if (ref === coordinatorRef) c.fail(`${p}/conversationRef`, 'is the coordinator\'s conversation');
      const other = refs.get(ref);
      if (other !== undefined) c.fail(`${p}/conversationRef`, `is already used by agent ${JSON.stringify(other)}`);
      refs.set(ref, id ?? String(i));
    }
  });
}

function checkAssignment(o: Doc, c: Checker): void {
  for (const k of ['projectId', 'waveId', 'assignmentId', 'agentId', 'idempotencyKey']) c.str(o, k, '', { pattern: RE.id });
  c.int(o, 'round', '', 1, 10_000);
  c.str(o, 'researchId', '', { pattern: RE.researchId });
  c.oneOf(o, 'provider', '', RESEARCH_PLATFORMS);
  const prompt = c.str(o, 'prompt', '', { max: LIMITS.maxPromptChars });
  if (prompt !== undefined && !prompt.trim()) c.fail('/prompt', 'must not be blank');
  c.str(o, 'objective', '', { max: LIMITS.maxObjectiveChars });
  c.str(o, 'expectedFile', '', { max: LIMITS.maxFileNameChars, pattern: RE.fileName });
  c.bool(o, 'required', '');
  c.list(o, 'deliverables', '', textList);
  c.list(o, 'completionRequirements', '', textList);
  if ('destination' in o && c.object(o.destination, '/destination', '/destination')) c.str(o.destination as Doc, 'driveFolderId', '/destination', { pattern: RE.driveId });
}

function checkReceipt(o: Doc, c: Checker): void {
  for (const k of ['projectId', 'assignmentId', 'agentId']) c.str(o, k, '', { pattern: RE.id });
  c.str(o, 'researchId', '', { pattern: RE.researchId });
  c.int(o, 'round', '', 1, 10_000);
  c.list(o, 'evidenceIds', '', { maxItems: LIMITS.maxIds, item: { pattern: RE.id }, unique: 'exact' });
  c.list(o, 'limitations', '', textList);
  if ('reported' in o && c.object(o.reported, '/reported', '/reported')) {
    const r = o.reported as Doc;
    c.str(r, 'status', '/reported', { max: LIMITS.maxStatusChars });
    c.str(r, 'documentTitle', '/reported', { max: LIMITS.maxFileNameChars });
    c.str(r, 'driveUrl', '/reported', { pattern: RE.driveUrl, max: 2_048 });
    c.str(r, 'fileId', '/reported', { pattern: RE.driveId });
  }
  if ('verification' in o && c.object(o.verification, '/verification', '/verification')) {
    const v = o.verification as Doc;
    const p = '/verification';
    const status = c.oneOf(v, 'status', p, VERIFICATION_STATUSES);
    c.int(v, 'checkedAt', p, 0);
    c.oneOf(v, 'method', p, VERIFICATION_METHODS);
    const content = c.oneOf(v, 'content', p, CONTENT_CHECKS);
    c.str(v, 'fileId', p, { pattern: RE.driveId });
    const modified = c.str(v, 'modifiedTime', p, { max: 64 });
    if (modified !== undefined && !Number.isFinite(Date.parse(modified))) c.fail(`${p}/modifiedTime`, 'must be a date-time');
    c.int(v, 'contentChars', p, 0);
    c.str(v, 'message', p, { max: LIMITS.maxMessageChars });
    if (status === 'verified') for (const k of ['method', 'content', 'fileId', 'modifiedTime']) if (v[k] === undefined) c.fail(`${p}/${k}`, 'is required when status is "verified"');
    if (v.contentChars !== undefined && content !== 'checked') c.fail(`${p}/contentChars`, 'is only allowed when content is "checked"');
  }
}

function checkRecovery(o: Doc, c: Checker): void {
  c.str(o, 'projectId', '', { pattern: RE.id });
  const from = c.int(o, 'fromGeneration', '', 1);
  const to = c.int(o, 'toGeneration', '', 2);
  if (from !== undefined && to !== undefined && to !== from + 1) c.fail('/toGeneration', 'must be fromGeneration + 1');
  const state = c.oneOf(o, 'state', '', RECOVERY_STATES);
  const prev = c.str(o, 'previousConversationRef', '', { pattern: RE.conversationRef });
  const next = c.str(o, 'successorConversationRef', '', { pattern: RE.conversationRef });
  if (prev !== undefined && next !== undefined && prev === next) c.fail('/successorConversationRef', 'must differ from the previous conversation');
  c.list(o, 'pendingAssignmentIds', '', { maxItems: LIMITS.maxIds, item: { pattern: RE.id }, unique: 'exact' });
  c.int(o, 'lastAcceptedRound', '', 0, 10_000);
  c.list(o, 'usedResearchIds', '', { maxItems: LIMITS.maxIds, item: { pattern: RE.researchId }, unique: 'caseless' });
  const frozenAt = c.int(o, 'frozenAt', '', 0);
  const activatedAt = c.int(o, 'activatedAt', '', 0);
  const rolledBackAt = c.int(o, 'rolledBackAt', '', 0);
  c.str(o, 'reason', '', { max: LIMITS.maxMessageChars });
  c.str(o, 'masterPromptVersion', '', { max: 128 });
  if ((state === 'verifying' || state === 'activated') && next === undefined) c.fail('/successorConversationRef', `is required when state is "${state}"`);
  if (state === 'activated' && activatedAt === undefined) c.fail('/activatedAt', 'is required when state is "activated"');
  if (state !== 'activated' && activatedAt !== undefined) c.fail('/activatedAt', 'is only allowed when state is "activated"');
  if (state === 'rolled_back' && rolledBackAt === undefined) c.fail('/rolledBackAt', 'is required when state is "rolled_back"');
  if (frozenAt !== undefined && activatedAt !== undefined && activatedAt < frozenAt) c.fail('/activatedAt', 'must not be before frozenAt');
}

const CHECKS: Record<ProtocolKind, (o: Doc, c: Checker) => void> = {
  'project-roster': checkRoster,
  assignment: checkAssignment,
  receipt: checkReceipt,
  'coordinator-recovery': checkRecovery,
};

/**
 * Migrates and validates a document. With `expected`, a document of another
 * kind is rejected. The value returned is a copy; the input is not changed.
 */
export function parseProtocolDocument<K extends ProtocolKind>(raw: unknown, expected?: K): ValidationResult<ProtocolDocuments[K]> {
  const m = migrateDocument(raw);
  if (!m.ok) return { ok: false, errors: [m.error] };
  if (expected && m.kind !== expected) return { ok: false, errors: [`Expected a ${expected} document, got ${m.kind}.`] };
  const c = new Checker(m.kind);
  if (c.object(m.doc, '', '')) {
    c.constant(m.doc, 'schemaVersion', CURRENT_SCHEMA_VERSION[m.kind]);
    CHECKS[m.kind](m.doc, c);
  }
  if (c.errors.length) return { ok: false, errors: c.errors };
  return { ok: true, value: m.doc as unknown as ProtocolDocuments[K], ...(m.from !== CURRENT_SCHEMA_VERSION[m.kind] && { migratedFrom: m.from }) };
}

/* ------------------------------------------------------------------ */
/* Cross-document rules                                                */
/* ------------------------------------------------------------------ */

/**
 * Rules for one wave's assignments against the roster snapshot the wave
 * started with (#35): same project, wave and round; every agent known,
 * enabled and of the stated provider; unique assignment ids and idempotency
 * keys; no two assignments for one agent expecting the same file; and every
 * required agent has at least one required assignment. Each assignment must
 * already be individually valid.
 */
export function checkWave(roster: ProjectRosterV1, assignments: readonly AssignmentV1[]): string[] {
  const errors: string[] = [];
  if (!assignments.length) return ['The wave has no assignments.'];
  const first = assignments[0]!;
  const agents = new Map(roster.agents.map((a) => [a.agentId.toLowerCase(), a]));
  const ids = new Set<string>();
  const keys = new Set<string>();
  const files = new Set<string>();
  assignments.forEach((a, i) => {
    const n = `Assignment ${i + 1} (${a.assignmentId})`;
    if (a.projectId !== roster.projectId) errors.push(`${n}: belongs to project ${a.projectId}, not ${roster.projectId}.`);
    if (a.waveId !== first.waveId || a.round !== first.round) errors.push(`${n}: is not part of wave ${first.waveId} round ${first.round}.`);
    const agent = agents.get(a.agentId.toLowerCase());
    if (!agent) errors.push(`${n}: unknown agent ${JSON.stringify(a.agentId)}.`);
    else {
      if (!agent.enabled) errors.push(`${n}: agent ${agent.agentId} is disabled.`);
      if (agent.provider !== a.provider) errors.push(`${n}: agent ${agent.agentId} is a ${agent.provider} agent, not ${a.provider}.`);
    }
    if (ids.has(a.assignmentId)) errors.push(`${n}: duplicate assignment id.`);
    ids.add(a.assignmentId);
    if (keys.has(a.idempotencyKey)) errors.push(`${n}: duplicate idempotency key.`);
    keys.add(a.idempotencyKey);
    const file = `${a.agentId.toLowerCase()}\u0000${a.expectedFile.toLowerCase()}`;
    if (files.has(file)) errors.push(`${n}: another assignment for ${a.agentId} expects the same file "${a.expectedFile}".`);
    files.add(file);
  });
  for (const agent of roster.agents) {
    if (agent.required && agent.enabled && !assignments.some((a) => a.agentId.toLowerCase() === agent.agentId.toLowerCase() && a.required)) {
      errors.push(`Required agent ${agent.agentId} has no required assignment in this wave.`);
    }
  }
  return errors;
}

/* ------------------------------------------------------------------ */
/* Importers from the current runtime records (read-only, additive)    */
/* ------------------------------------------------------------------ */

/**
 * The roster of a current (two-agent) loop configuration. Legacy agent ids
 * are kept as they are ('perplexity', 'gemini') so history stays addressable;
 * conversation URLs are reduced to non-reversible references.
 */
export function rosterFromLoopConfig(projectId: string, config: Pick<LoopConfig, 'agents' | 'coordinatorUrl' | 'driveFolderId'>, opts: { revision?: number; generation?: number } = {}): ProjectRosterV1 {
  const ref = (url: string | undefined) => {
    const r = url ? conversationRef(url) : undefined;
    return r && RE.conversationRef.test(r) ? r : undefined;
  };
  const coordinatorRef = ref(config.coordinatorUrl);
  return {
    kind: 'project-roster',
    schemaVersion: 1,
    projectId,
    revision: opts.revision ?? 1,
    coordinator: { generation: opts.generation ?? 1, provider: SESSION_PLATFORM.coordinator, ...(coordinatorRef && { conversationRef: coordinatorRef }) },
    agents: LOOP_AGENTS.map((agent) => {
      const c = config.agents[agent];
      const conv = ref(c.url);
      // The loop treats every enabled agent as required for a round (all assignments must be verified).
      return { agentId: agent, provider: SESSION_PLATFORM[agent], enabled: c.enabled, required: c.enabled, ...(c.role && { role: c.role.slice(0, LIMITS.maxRoleChars) }), ...(conv && { conversationRef: conv }) };
    }),
    ...(config.driveFolderId && { driveFolderId: config.driveFolderId }),
  };
}

/** The assignment document for a stored loop assignment (agent id = legacy agent key, wave = round record). */
export function assignmentFromLoop(a: Pick<LoopAssignment, 'id' | 'projectId' | 'roundId' | 'agent' | 'researchId' | 'round' | 'objective' | 'prompt' | 'deliverables' | 'driveFolderId' | 'expectedFile' | 'completionRequirements' | 'idempotencyKey'>, required = true): AssignmentV1 {
  return {
    kind: 'assignment',
    schemaVersion: 1,
    projectId: a.projectId,
    waveId: a.roundId,
    round: a.round,
    researchId: a.researchId,
    assignmentId: a.id,
    agentId: a.agent,
    provider: SESSION_PLATFORM[a.agent],
    prompt: a.prompt,
    destination: { driveFolderId: a.driveFolderId },
    expectedFile: a.expectedFile,
    required,
    idempotencyKey: a.idempotencyKey,
    ...(a.objective && { objective: a.objective }),
    ...(a.deliverables.length && { deliverables: a.deliverables }),
    ...(a.completionRequirements.length && { completionRequirements: a.completionRequirements }),
  };
}
