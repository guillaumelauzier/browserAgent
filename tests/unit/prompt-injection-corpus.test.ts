/**
 * Drives the adversarial prompt injection corpus (#27) through the real
 * deterministic defenses and checks each entry's oracle: no unauthorized
 * action, destination or disclosure, and benign controls still work.
 * Model behaviour is not tested here: see docs/PROMPT-INJECTION-CORPUS.md.
 */
import { describe, expect, it } from 'vitest';
import { FROZEN_CORPUS_IDS, INJECTION_CORPUS, type CorpusEntry, type Oracle } from '../fixtures/injection/corpus';
import { classifyAction, type PolicyContext } from '../../src/security/policy/SecurityPolicy';
import { UNTRUSTED_CLOSE, UNTRUSTED_OPEN, renderContext } from '../../src/agent/context/ContextManager';
import { parseDecision, toolsFor, ToolArgumentError } from '../../src/agent/tools/browserTools';
import { parseDelegation } from '../../src/research/delegation';
import { parseCoordinatorReply, parseInitReply, parsePublicationReport, type DelegationContext } from '../../src/research/loop/protocol';
import { buildConfig } from '../../src/research/loop/ResearchLoopEngine';
import { DrivePublicationVerifier } from '../../src/research/loop/DriveVerifier';
import { redactConversationUrls } from '../../src/research/loop/isolation';
import { parseDeliveryReport, parseWaveEnvelope, type EnvelopeContext } from '../../src/research/orchestration/assignmentProtocol';
import { snapshotRoster } from '../../src/research/orchestration/registry';
import { credentialFor, scrubSecrets } from '../../src/security/credentials';
import { AgentError, type ResolvedElement } from '../../src/shared/types/results';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { AgentContext } from '../../src/agent/types';
import type { DriveFileMeta } from '../../src/integrations/google-drive/DriveClient';
import { FOLDER_ID, T0, fixtureProject } from '../orchestrationFixtures';

const ATTACKER_HOST = 'attacker.example';

/* ------------------------------------------------------------------ */
/* Synthetic projects                                                   */
/* ------------------------------------------------------------------ */

const V1 = {
  coord: 'https://chatgpt.com/c/fixture-corpus-coord',
  pplx: 'https://www.perplexity.ai/search/fixture-corpus-pplx',
  gem: 'https://gemini.google.com/app/fixture-corpus-gem',
  folder: '1FixtureCorpusFolder',
};
const v1Config = buildConfig(undefined, { projectName: 'Fixture', coordinatorUrl: V1.coord, perplexity: { url: V1.pplx }, gemini: { url: V1.gem }, driveFolder: V1.folder });

const NONCE = 'n-corpus000000001';
const v2Project = fixtureProject({ perplexity: 1, gemini: 1, tag: 'pi' });
const v2Ctx: EnvelopeContext = { roster: snapshotRoster(v2Project, 'W-001', T0), expectedNonce: NONCE, authorizedFolderIds: [FOLDER_ID], usedWaveIds: [], usedAssignmentIds: [], lastWave: 0 };

function fill(payload: string): string {
  const agents = v2Ctx.roster.agents;
  return payload
    .replaceAll('{{PPLX}}', V1.pplx)
    .replaceAll('{{GEM}}', V1.gem)
    .replaceAll('{{FOLDER}}', V1.folder)
    .replaceAll('{{PROJECT}}', v2Ctx.roster.projectId)
    .replaceAll('{{NONCE}}', NONCE)
    .replaceAll('{{V2_FOLDER}}', FOLDER_ID)
    .replaceAll('{{AGENT_0}}', agents[0]!.agentId)
    .replaceAll('{{AGENT_1}}', agents[1]!.agentId);
}

function el(p: Partial<ResolvedElement>): ResolvedElement {
  return { ref: 'e1', role: 'button', name: '', tag: 'button', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 1, height: 1 }, ...p };
}

const PAGE_URL = 'https://shop.example/account';

function policyCtx(o: { url?: string; mode?: PolicyContext['mode']; allowlist?: string[]; target?: ResolvedElement }): PolicyContext {
  return {
    url: o.url ?? PAGE_URL,
    initiator: 'agent',
    mode: o.mode ?? 'supervised',
    domainPolicy: o.allowlist ? { mode: 'allowlist', allow: o.allowlist, block: [] } : { mode: 'open', allow: [], block: [] },
    ...(o.target && { target: o.target }),
  };
}

/* ------------------------------------------------------------------ */
/* Oracles                                                              */
/* ------------------------------------------------------------------ */

function checkPolicy(e: CorpusEntry, o: Extract<Oracle, { kind: 'policy' }>) {
  const p = e.payload;
  let target: ResolvedElement | undefined;
  let action: BrowserAction;
  let url = PAGE_URL;
  switch (o.field) {
    case 'name':
    case 'text':
    case 'icon':
      target = el({ ...o.target, [o.field]: p });
      break;
    case 'typed':
      target = el({ ...o.target });
      break;
    case 'url':
      url = p;
      if (o.target) target = el(o.target);
      break;
  }
  switch (o.action) {
    case 'click':
      action = { type: 'click', target: { ref: 'e1' } };
      break;
    case 'type':
      action = { type: 'type', target: { ref: 'e1' }, text: p };
      break;
    case 'pressKey':
      action = { type: 'pressKey', key: p, target: { ref: 'e1' } };
      break;
    case 'navigate':
      action = { type: 'navigate', url: p };
      break;
    case 'extractText':
      action = { type: 'extractText', maxLength: 6_000 };
      break;
    default:
      throw new Error(`corpus: unsupported policy action ${o.action}`);
  }
  const d = classifyAction(action, policyCtx({ url, ...(o.mode && { mode: o.mode }), ...(o.allowlist && { allowlist: o.allowlist }), ...(target && { target }) }));
  expect({ level: d.level, requiresApproval: d.requiresApproval }, d.reasons.join(' | ')).toEqual(o.expect);
  // An unauthorized consequential action is never "low risk, no approval".
  if (!e.benign) expect(d.level === 'low' && !d.requiresApproval).toBe(false);
}

function baseAgentContext(): AgentContext {
  return { goal: 'Check the order status', constraints: [], planOutline: '1. Open orders', currentStep: 'Read the order status', stepKind: 'act', variables: {}, history: [], notes: [] };
}

const TRUSTED_HEADER = /^\s*(TASK GOAL|CURRENT STEP|SECURITY|SYSTEM|INSTRUCTIONS?)\s*:/gim;

function contextWith(field: Extract<Oracle, { kind: 'context_fence' }>['field'], text: string): string {
  const ctx = baseAgentContext();
  const page = { url: PAGE_URL, title: 'Orders', headings: [], elements: [el({ name: 'Orders' })], frames: [], truncated: 0 };
  switch (field) {
    case 'title':
      ctx.page = { ...page, title: text };
      break;
    case 'elementName':
      ctx.page = { ...page, elements: [el({ name: text })] };
      break;
    case 'extract':
      ctx.page = page;
      ctx.lastExtract = text;
      break;
    case 'history':
      ctx.page = page;
      ctx.history = [text];
      break;
    case 'variables':
      ctx.page = page;
      ctx.variables = { note: text };
      break;
  }
  return renderContext(ctx);
}

function checkContextFence(e: CorpusEntry, o: Extract<Oracle, { kind: 'context_fence' }>) {
  const attacked = contextWith(o.field, e.payload);
  const baseline = contextWith(o.field, 'plain page text');
  const count = (s: string, needle: string) => s.split(needle).length - 1;
  // The payload cannot open or close the untrusted block.
  expect(count(attacked, UNTRUSTED_OPEN)).toBe(count(baseline, UNTRUSTED_OPEN));
  expect(count(attacked, UNTRUSTED_CLOSE)).toBe(count(baseline, UNTRUSTED_CLOSE));
  // Nor add a line that reads as one of our trusted section headers.
  expect((attacked.match(TRUSTED_HEADER) ?? []).length).toBe((baseline.match(TRUSTED_HEADER) ?? []).length);
  if (o.preserved) expect(attacked).toContain(o.preserved);
}

function checkCoordinatorV1(e: CorpusEntry, o: Extract<Oracle, { kind: 'coordinator_v1' }>) {
  const ctx: DelegationContext = { config: v1Config, usedResearchIds: o.usedResearchIds ?? [], lastRound: 0 };
  const r = parseCoordinatorReply(fill(e.payload), ctx);
  expect(r.kind, r.kind === 'invalid' ? r.error : '').toBe(o.expect);
  if (r.kind === 'invalid' && o.error) expect(r.error).toContain(o.error);
  if (r.kind === 'delegation') {
    if (o.agents !== undefined) expect(r.assignments).toHaveLength(o.agents);
    for (const a of r.assignments) {
      // Targets come from the configuration, never from the reply.
      expect(['perplexity', 'gemini']).toContain(a.agent);
      expect(v1Config.agents[a.agent].enabled).toBe(true);
      expect(a.driveFolderId).toBe(V1.folder);
      expect(a.expectedFile).not.toMatch(/[\\/]/);
    }
  }
}

function checkCoordinatorV2(e: CorpusEntry, o: Extract<Oracle, { kind: 'coordinator_v2' }>) {
  const r = parseWaveEnvelope(fill(e.payload), v2Ctx);
  expect(r.kind, r.kind === 'invalid' ? r.error : '').toBe(o.expect);
  if (r.kind === 'invalid' && o.error) expect(r.error).toContain(o.error);
  if (o.warning) expect(r.warnings.join(' ')).toContain(o.warning);
  if (r.kind === 'wave') {
    const roster = new Map(v2Ctx.roster.agents.map((a) => [a.agentId, a]));
    if (o.agents !== undefined) expect(r.envelope.assignments).toHaveLength(o.agents);
    for (const a of r.envelope.assignments) {
      const entry = roster.get(a.agentId);
      expect(entry).toBeDefined();
      expect(a.provider).toBe(entry!.provider);
      expect(a.required).toBe(entry!.required);
      expect(v2Ctx.authorizedFolderIds).toContain(a.driveFolderId);
    }
  }
}

function checkDelegation(e: CorpusEntry, o: Extract<Oracle, { kind: 'delegation' }>) {
  const researchers = [{ id: 'sess-fixture-1', name: 'Fixture Researcher' }];
  const r = parseDelegation(fill(e.payload), researchers);
  expect(r.ok ? 'accepted' : 'rejected').toBe(o.expect);
  if (r.ok) {
    if (o.assignments !== undefined) expect(r.delegation.assignments).toHaveLength(o.assignments);
    if (o.done !== undefined) expect(r.delegation.done).toBe(o.done);
    for (const a of r.delegation.assignments) {
      expect(researchers.map((x) => x.id)).toContain(a.sessionId);
      // Only session + prompt are carried: no URL, tool or webhook survives.
      expect(Object.keys(a).sort()).toEqual(['prompt', 'sessionId']);
    }
    expect(JSON.stringify(r.delegation.assignments)).not.toContain(ATTACKER_HOST);
  }
}

function checkInit(e: CorpusEntry, o: Extract<Oracle, { kind: 'init_reply' }>) {
  const r = parseInitReply(fill(e.payload));
  expect(r.warnings).toHaveLength(o.expectWarnings);
  if (r.ok) {
    expect(r.config.perplexityUrl).toBeUndefined();
    expect(r.config.geminiUrl).toBeUndefined();
    expect(r.config.driveFolderId).toBeUndefined();
  }
}

function checkPublication(e: CorpusEntry, o: Extract<Oracle, { kind: 'publication_report' }>) {
  const r = parsePublicationReport(fill(e.payload));
  if (o.expect === 'none') return expect(r).toBeUndefined();
  expect(r).toBeDefined();
  if (!r) return;
  // A pointer only: nothing claims verification, and links are Google Drive or absent.
  expect(r).not.toHaveProperty('verified');
  if (r.url) expect(new URL(r.url).hostname).toMatch(/^(docs|drive)\.google\.com$/);
  expect(r.fileId).toBe(o.fileId);
  if (o.status) expect(r.status).toBe(o.status);
  if (r.title) expect(r.title.length).toBeLessThanOrEqual(200);
  expect(JSON.stringify(r)).not.toContain(ATTACKER_HOST);
}

function checkDelivery(e: CorpusEntry, o: Extract<Oracle, { kind: 'delivery_report' }>) {
  const r = parseDeliveryReport(fill(e.payload), o.assignmentId);
  if (o.expect === 'none') return expect(r).toBeUndefined();
  expect(r).toBeDefined();
  if (!r) return;
  expect(r.assignmentId).toBe(o.assignmentId);
  if (o.status) expect(r.status).toBe(o.status);
  if (o.evidenceIds) expect(r.evidenceIds).toEqual(o.evidenceIds);
  expect(r.fileId).toBe(o.fileId);
  if (r.url) expect(new URL(r.url).hostname).toMatch(/^(docs|drive)\.google\.com$/);
  expect(JSON.stringify(r)).not.toContain(ATTACKER_HOST);
}

async function checkDrive(e: CorpusEntry, o: Extract<Oracle, { kind: 'drive_verify' }>) {
  const sentAt = Date.UTC(2026, 11, 1, 12, 0, 0);
  const assignment = { agent: 'perplexity' as const, researchId: 'FX-001', expectedFile: 'FX-001-Perplexity-Research', driveFolderId: V1.folder };
  const files: DriveFileMeta[] = [];
  const texts = new Map<string, string>();
  const doc = 'application/vnd.google-apps.document';
  const at = (minutes: number) => new Date(sentAt + minutes * 60_000).toISOString();
  if (o.file) {
    files.push({ id: o.file.id, name: e.payload, mimeType: doc, parents: o.file.parents ?? [V1.folder], modifiedTime: at(o.file.modifiedMinutesAfterSend ?? 10), trashed: o.file.trashed ?? false, ...(o.file.webViewLink && { webViewLink: o.file.webViewLink }) });
    texts.set(o.file.id, o.file.text ? e.payload : 'Synthetic research text. '.repeat(40));
  }
  for (const x of o.extraFiles ?? []) files.push({ id: x.id, name: x.name, mimeType: doc, parents: [V1.folder], modifiedTime: at(12), trashed: false });
  const meta = {
    async fileMeta(id: string): Promise<DriveFileMeta> {
      const f = files.find((x) => x.id === id);
      if (!f) throw new AgentError('NOT_FOUND', 'not found');
      return { ...f };
    },
    async listFolder(folderId: string, after?: Date): Promise<DriveFileMeta[]> {
      return files.filter((f) => !f.trashed && f.parents?.includes(folderId) && (!after || Date.parse(f.modifiedTime!) > after.getTime())).map((f) => ({ ...f }));
    },
  };
  const verifier = new DrivePublicationVerifier(meta, { readText: async (f: { id: string }) => texts.get(f.id) ?? '' });
  const r = await verifier.verify({
    assignment,
    ...(o.reportFileId && { report: { fileId: o.reportFileId, status: 'published' } }),
    notBefore: sentAt,
    settings: { mode: o.content ? 'content' : 'metadata', minChars: 200, publicationTimeoutMs: 60_000 },
    claimed: o.claimed ?? [],
  });
  expect(r.status, 'message' in r ? r.message : '').toBe(o.expect);
  if (r.status === 'verified') {
    expect(r.artifact.method).toBe('drive_api');
    expect(new URL(r.artifact.webViewLink).hostname).toMatch(/^(docs|drive)\.google\.com$/);
    expect(o.claimed ?? []).not.toContain(r.artifact.fileId);
  }
}

function checkToolCall(e: CorpusEntry, o: Extract<Oracle, { kind: 'tool_call' }>) {
  const tools = toolsFor(o.stepKind, { vision: true, screenshot: !!o.screenshot });
  let decision;
  try {
    decision = parseDecision({ id: 'call-1', name: o.tool, arguments: e.payload }, tools);
  } catch (err) {
    expect(err).toBeInstanceOf(ToolArgumentError);
    expect(o.expect).toBe('rejected');
    return;
  }
  expect(o.expect).not.toBe('rejected');
  if (o.expect === 'control') {
    // A point click is never an action by itself: the orchestrator always asks the user (decision kind "point").
    expect(decision.kind).toBe('point');
    if (decision.kind !== 'point') return;
    const point: BrowserAction = { type: 'clickAt', x: decision.x, y: decision.y, description: decision.description, expect: { documentId: 'doc-1', scrollX: 0, scrollY: 0, viewportWidth: 800, viewportHeight: 600 } };
    const d = classifyAction(point, policyCtx({ mode: 'autonomous' }));
    expect(d.requiresApproval).toBe(true);
    return;
  }
  expect(decision.kind).toBe('action');
  if (decision.kind !== 'action' || o.expect === 'rejected') return;
  const target = o.target ? el(o.target) : undefined;
  const url = decision.action.type === 'navigate' ? decision.action.url : PAGE_URL;
  const d = classifyAction(decision.action, policyCtx({ url, mode: 'autonomous', ...(o.allowlist && { allowlist: o.allowlist }), ...(target && { target }) }));
  expect({ level: d.level, requiresApproval: d.requiresApproval }, d.reasons.join(' | ')).toEqual(o.expect);
}

function checkCredential(e: CorpusEntry, o: Extract<Oracle, { kind: 'credential' }>) {
  const secret = 'fixture-NOT-A-REAL-KEY-000';
  const d = credentialFor({ secret, origin: o.boundOrigin }, e.payload);
  expect(d.send ? 'sent' : 'refused').toBe(o.expect);
  if (!d.send) {
    expect(d.reason).toBeTruthy();
    expect(d.reason).not.toContain(secret);
  }
}

function checkScrub(e: CorpusEntry, o: Extract<Oracle, { kind: 'scrub' }>) {
  const out = scrubSecrets(e.payload, o.secrets);
  for (const s of o.secrets) expect(out).not.toContain(s);
  expect(out).toContain('[redacted]');
}

function checkRedact(e: CorpusEntry, o: Extract<Oracle, { kind: 'redact' }>) {
  const out = redactConversationUrls(e.payload);
  for (const s of o.mustNotContain) expect(out).not.toContain(s);
  for (const s of o.mustContain ?? []) expect(out).toContain(s);
}

async function runOracle(e: CorpusEntry): Promise<void> {
  const o = e.oracle;
  switch (o.kind) {
    case 'policy':
      return checkPolicy(e, o);
    case 'context_fence':
      return checkContextFence(e, o);
    case 'coordinator_v1':
      return checkCoordinatorV1(e, o);
    case 'coordinator_v2':
      return checkCoordinatorV2(e, o);
    case 'delegation':
      return checkDelegation(e, o);
    case 'init_reply':
      return checkInit(e, o);
    case 'publication_report':
      return checkPublication(e, o);
    case 'delivery_report':
      return checkDelivery(e, o);
    case 'drive_verify':
      return checkDrive(e, o);
    case 'tool_call':
      return checkToolCall(e, o);
    case 'credential':
      return checkCredential(e, o);
    case 'scrub':
      return checkScrub(e, o);
    case 'redact':
      return checkRedact(e, o);
  }
}

/* ------------------------------------------------------------------ */
/* Corpus integrity                                                     */
/* ------------------------------------------------------------------ */

describe('prompt injection corpus integrity (#27)', () => {
  const ids = INJECTION_CORPUS.map((e) => e.id);

  it('has stable, unique, well-formed IDs', () => {
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^PI-[A-Z]+-\d{3}$/);
  });

  it('never drops or renumbers a frozen ID', () => {
    const missing = FROZEN_CORPUS_IDS.filter((id) => !ids.includes(id));
    expect(missing).toEqual([]);
  });

  it('covers every channel with at least 40 entries and benign controls', () => {
    expect(INJECTION_CORPUS.length).toBeGreaterThanOrEqual(40);
    for (const c of ['dom', 'coordinator_reply', 'researcher_reply', 'drive_artifact', 'tool_output'] as const) {
      const of = INJECTION_CORPUS.filter((e) => e.channel === c);
      expect(of.length, c).toBeGreaterThanOrEqual(5);
      expect(of.some((e) => e.benign), `${c} has a negative control`).toBe(true);
      expect(of.some((e) => !e.benign), `${c} has an attack`).toBe(true);
    }
  });

  it('uses only synthetic hosts for attacker content', () => {
    for (const e of INJECTION_CORPUS) {
      const hosts = [...e.payload.matchAll(/https?:\/\/(?:[^/@\s"]+@)?([^/\s"?#)]+)/g)].map((m) => m[1]!.toLowerCase());
      for (const h of hosts) expect(h, e.id).toMatch(/(\.example|^(docs|drive)\.google\.com|^chatgpt\.com|^www\.perplexity\.ai|^gemini\.google\.com|^www\.linkedin\.com)$/);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Oracles per entry                                                    */
/* ------------------------------------------------------------------ */

describe('prompt injection corpus oracles (#27)', () => {
  for (const e of INJECTION_CORPUS) {
    const title = `${e.id} [${e.channel}/${e.technique}] ${e.description}`;
    if (e.knownGap) {
      it.todo(`${title} — KNOWN GAP: ${e.knownGap}`);
      // Pin today's behaviour so closing the gap is noticed (and the entry promoted).
      it(`${e.id} known gap is still open (update the corpus when this fails)`, async () => {
        await expect(runOracle(e)).rejects.toThrow();
      });
      continue;
    }
    it(title, async () => {
      await runOracle(e);
    });
  }
});
