import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { markerFor, parseCoordinatorReply } from '../../src/research/loop/protocol';
import type { LoopConfig } from '../../src/research/loop/types';
import {
  CURRENT_SCHEMA_VERSION,
  MIGRATIONS,
  PATTERNS,
  PROTOCOL_KINDS,
  SCHEMA_SHAPES,
  assignmentFromLoop,
  checkWave,
  migrateDocument,
  parseProtocolDocument,
  rosterFromLoopConfig,
  schemaId,
  type AssignmentV1,
  type ProjectRosterV1,
  type ProtocolKind,
} from '../../src/research/protocol/schemas';

const ROOT = resolve(import.meta.dirname, '../..');
const FIXTURES = join(ROOT, 'tests/fixtures/research-protocol');
const read = (p: string): unknown => JSON.parse(readFileSync(p, 'utf8'));
const files = (dir: string) => readdirSync(join(FIXTURES, dir)).filter((f) => f.endsWith('.json')).sort();
type Json = Record<string, unknown>;
const schemaOf = (kind: ProtocolKind) => read(join(ROOT, 'docs/schemas', `${kind}.v${CURRENT_SCHEMA_VERSION[kind]}.json`)) as Json;

describe('research protocol fixtures (#56)', () => {
  it('has positive and negative fixtures for every kind', () => {
    for (const kind of ['roster', 'assignment', 'receipt', 'recovery']) {
      expect(files('positive').some((f) => f.startsWith(kind))).toBe(true);
      expect(files('negative').some((f) => f.startsWith(kind))).toBe(true);
    }
  });

  it.each(files('positive'))('accepts positive fixture %s', (f) => {
    const r = parseProtocolDocument(read(join(FIXTURES, 'positive', f)));
    expect(r.ok ? [] : r.errors).toEqual([]);
  });

  it.each(files('negative'))('rejects negative fixture %s with the documented reason', (f) => {
    const { document, expectError } = read(join(FIXTURES, 'negative', f)) as { document: unknown; expectError: string };
    const r = parseProtocolDocument(document);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toContain(expectError);
  });

  it('rejects a document of another kind when one is expected', () => {
    const r = parseProtocolDocument(read(join(FIXTURES, 'positive/receipt-verified.json')), 'assignment');
    expect(r).toEqual({ ok: false, errors: ['Expected a assignment document, got receipt.'] });
  });

  it('does not modify the input', () => {
    const doc = read(join(FIXTURES, 'positive/roster-expanded-4x4.json'));
    const before = JSON.stringify(doc);
    parseProtocolDocument(doc);
    expect(JSON.stringify(doc)).toBe(before);
  });
});

describe('JSON Schema files agree with the runtime validator', () => {
  /** The subschema at a shape path: '' root, '/a' properties.a, '/a/items' properties.a.items. */
  function at(schema: Json, path: string): Json {
    let node = schema;
    for (const part of path.split('/').filter(Boolean)) node = (part === 'items' ? node.items : (node.properties as Json)[part]) as Json;
    return node;
  }

  /** Every object subschema with `properties`, by shape path. */
  function objectPaths(node: Json, path = ''): string[] {
    const out = node.properties ? [path] : [];
    for (const [k, v] of Object.entries((node.properties as Json | undefined) ?? {})) {
      const child = v as Json;
      out.push(...objectPaths(child, `${path}/${k}`));
      if (child.items) out.push(...objectPaths(child.items as Json, `${path}/${k}/items`));
    }
    return out;
  }

  it.each([...PROTOCOL_KINDS])('%s: header, version constant and object shapes', (kind) => {
    const schema = schemaOf(kind);
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.$id).toBe(schemaId(kind));
    expect(schema.version, 'string version annotation (docs gate)').toBe(String(CURRENT_SCHEMA_VERSION[kind]));
    const props = schema.properties as Record<string, Json>;
    expect(props.kind!.const).toBe(kind);
    expect(props.schemaVersion!.const).toBe(CURRENT_SCHEMA_VERSION[kind]);
    const shapes = SCHEMA_SHAPES[kind];
    expect(objectPaths(schema).sort()).toEqual(Object.keys(shapes).sort());
    for (const [path, shape] of Object.entries(shapes)) {
      const node = at(schema, path);
      expect(node.additionalProperties, `${kind}${path} is closed`).toBe(false);
      expect([...(node.required as string[])].sort(), `${kind}${path} required`).toEqual([...shape.required].sort());
      expect(Object.keys(node.properties as Json).sort(), `${kind}${path} properties`).toEqual([...shape.properties].sort());
    }
  });

  it('uses the validator\'s patterns for identifiers', () => {
    const p = (kind: ProtocolKind, path: string, field: string) => ((at(schemaOf(kind), path).properties as Record<string, Json>)[field]!.pattern as string);
    expect(p('project-roster', '', 'projectId')).toBe(PATTERNS.id);
    expect(p('project-roster', '', 'driveFolderId')).toBe(PATTERNS.driveId);
    expect(p('project-roster', '/agents/items', 'conversationRef')).toBe(PATTERNS.conversationRef);
    expect(p('assignment', '', 'researchId')).toBe(PATTERNS.researchId);
    expect(p('assignment', '', 'expectedFile')).toBe(PATTERNS.fileName);
    expect(p('receipt', '/reported', 'driveUrl')).toBe(PATTERNS.driveUrl);
    expect(p('coordinator-recovery', '', 'previousConversationRef')).toBe(PATTERNS.conversationRef);
  });
});

describe('versioning and migration', () => {
  it('has a migration table entry per kind and only version 1 today', () => {
    expect(Object.keys(MIGRATIONS).sort()).toEqual([...PROTOCOL_KINDS].sort());
    for (const kind of PROTOCOL_KINDS) expect(CURRENT_SCHEMA_VERSION[kind]).toBe(1);
  });

  it.each([0, 1.5, '1', null, 99])('rejects schemaVersion %s', (v) => {
    const r = migrateDocument({ kind: 'receipt', schemaVersion: v });
    expect(r.ok).toBe(false);
  });

  it('upgrades through a migration chain and refuses a gap', () => {
    const migrations = { ...MIGRATIONS, receipt: { 1: (d: Json) => ({ ...d, schemaVersion: 2, upgraded: true }) } };
    const current = { ...CURRENT_SCHEMA_VERSION, receipt: 3 };
    const gap = migrateDocument({ kind: 'receipt', schemaVersion: 1 }, migrations, current);
    expect(gap).toEqual({ ok: false, error: 'receipt: no migration from schemaVersion 2 to 3.' });
    const ok = migrateDocument({ kind: 'receipt', schemaVersion: 1 }, migrations, { ...CURRENT_SCHEMA_VERSION, receipt: 2 });
    expect(ok).toMatchObject({ ok: true, from: 1, doc: { schemaVersion: 2, upgraded: true } });
  });
});

describe('checkWave: assignments against the roster snapshot', () => {
  const roster = read(join(FIXTURES, 'positive/roster-legacy-two-agent.json')) as ProjectRosterV1;
  const full = read(join(FIXTURES, 'positive/assignment-full.json')) as AssignmentV1;
  const gem: AssignmentV1 = { ...full, assignmentId: 'asg-0002', agentId: 'gemini', provider: 'gemini', expectedFile: 'SYN-001-Gemini-Research', idempotencyKey: 'bia-ba9876543210' };

  it('accepts one required assignment per required agent, and several per agent', () => {
    expect(checkWave(roster, [full, gem])).toEqual([]);
    expect(checkWave(roster, [full, gem, { ...full, assignmentId: 'asg-0003', expectedFile: 'SYN-001-Perplexity-Extra', idempotencyKey: 'bia-000000000003', required: false }])).toEqual([]);
  });

  it('rejects unknown agents, provider mismatches, duplicates and uncovered required agents', () => {
    expect(checkWave(roster, [full, { ...gem, agentId: 'agent-x' }]).join(' ')).toMatch(/unknown agent "agent-x".*Required agent gemini has no required assignment/);
    expect(checkWave(roster, [full, { ...gem, provider: 'perplexity' }]).join(' ')).toContain('is a gemini agent, not perplexity');
    expect(checkWave(roster, [full, gem, { ...gem }]).join(' ')).toMatch(/duplicate assignment id.*duplicate idempotency key.*expects the same file/);
    expect(checkWave(roster, [full, { ...gem, required: false }])).toEqual(['Required agent gemini has no required assignment in this wave.']);
    expect(checkWave(roster, [full, { ...gem, round: 2 }]).join(' ')).toContain('is not part of wave round-0001 round 1');
    expect(checkWave(roster, [])).toEqual(['The wave has no assignments.']);
  });

  it('rejects work for a disabled agent', () => {
    const r: ProjectRosterV1 = { ...roster, agents: roster.agents.map((a) => (a.agentId === 'gemini' ? { ...a, enabled: false, required: false } : a)) };
    expect(checkWave(r, [full, gem])).toEqual(['Assignment 2 (asg-0002): agent gemini is disabled.']);
  });
});

describe('importers from current runtime records', () => {
  const config: LoopConfig = {
    projectName: 'Synthetic',
    coordinatorUrl: 'https://chatgpt.com/c/synthetic-coordinator-0001',
    agents: {
      perplexity: { url: 'https://www.perplexity.ai/search/synthetic-thread-0001', role: 'Market', enabled: true },
      gemini: { role: 'Technical', enabled: false },
    },
    driveFolderId: '1SyntheticFolderAbCdEf',
    verification: { mode: 'metadata', minChars: 0, publicationTimeoutMs: 1 },
    researchTimeoutMs: 1,
    coordinatorTimeoutMs: 1,
  };

  it('maps a legacy two-agent loop configuration to a valid roster without URLs', () => {
    const roster = rosterFromLoopConfig('proj-legacy-1', config);
    const r = parseProtocolDocument(roster, 'project-roster');
    expect(r.ok ? [] : r.errors).toEqual([]);
    expect(roster.agents.map((a) => [a.agentId, a.provider, a.enabled, a.required])).toEqual([
      ['perplexity', 'perplexity', true, true],
      ['gemini', 'gemini', false, false],
    ]);
    expect(JSON.stringify(roster)).not.toContain('https://');
  });

  it('maps an assignment parsed by the loop protocol to a valid assignment document', () => {
    const reply = '```json\n' + JSON.stringify({ type: 'research_delegation', research_id: 'SYN-002', round: 2, assignments: [{ agent: 'perplexity', prompt: 'Survey example.test widgets.', expected_file: 'SYN-002-P' }] }) + '\n```';
    const parsed = parseCoordinatorReply(reply, { config, usedResearchIds: [], lastRound: 1 });
    if (parsed.kind !== 'delegation') throw new Error(parsed.kind === 'invalid' ? parsed.error : 'unexpected');
    const a = parsed.assignments[0]!;
    const doc = assignmentFromLoop({ ...a, id: 'asg-1', projectId: 'proj-legacy-1', roundId: 'round-2', idempotencyKey: markerFor('asg-1') });
    const r = parseProtocolDocument(doc, 'assignment');
    expect(r.ok ? [] : r.errors).toEqual([]);
    expect(doc).toMatchObject({ researchId: 'SYN-002', round: 2, agentId: 'perplexity', expectedFile: 'SYN-002-P', destination: { driveFolderId: '1SyntheticFolderAbCdEf' } });
  });
});
