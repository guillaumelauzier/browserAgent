/**
 * Fault-injection soak at the target roster (#36, #42): 1, 3 and 5 projects, each
 * 1 ChatGPT coordinator + 4 Perplexity + 4 Gemini researchers, run three consecutive
 * waves under ONE engine while a seeded schedule injects:
 *
 * - temporary Drive and register read failures (HTTP 503 / connection lost);
 * - session tabs closed by the browser, also while an answer is streaming;
 * - extension worker restarts at any engine step;
 * - answers that stream slowly and out of order;
 * - researchers that say "document created" long before the document exists.
 *
 * The oracles read the fake pages, Drive and register, never the engine's own records:
 * zero duplicate submissions, zero misattributed prompts or receipts, zero false
 * completions ("Next" and a completed wave only after that project's eight documents
 * and register rows exist). Synthetic only: this is not live certification.
 */
import { describe, expect, it } from 'vitest';
import { REGISTER_COLUMNS } from '../../src/research/orchestration/registerGate';
import type { LoopProject } from '../../src/research/loop/types';
import { AgentError } from '../../src/shared/types/results';
import { pool } from './poolHarness';

type Pool = Awaited<ReturnType<typeof pool>>;
const WAVES = 3;
const PER_WAVE = 8;

/** mulberry32: the same seed always gives the same faults. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Violations {
  falseNext: string[];
  misattributedReceipts: string[];
}

interface LateDocument {
  at: number;
  publish: () => void;
}

async function build(n: number, rand: () => number) {
  const ps: Pool[] = [];
  for (let i = 0; i < n; i++) {
    const folderId = `1FaultFolder${n}${String(i).padStart(3, '0')}AbCdEfGhIjKl`;
    ps.push(await pool({ tag: `ft${n}p${i}`, perplexity: 4, gemini: 4, folderId, integrate: false, waves: WAVES, ...(ps[0] && { shared: ps[0].shared }) }));
    ps[0]!.legacyDrive.folders.set(folderId, `Folder ${i}`);
  }
  const a = ps[0]!;
  a.sheet.values = [[...REGISTER_COLUMNS, 'project_id']];
  const violations: Violations = { falseNext: [], misattributedReceipts: [] };
  const late: LateDocument[] = [];
  /** Independent record: document ID -> the project and researcher that wrote it. */
  const author = new Map<string, string>();

  for (const s of ps) {
    for (const r of s.rp.researchers) {
      const c = s.world.conv(r.conversationUrl!);
      const respond = c.respond;
      c.respond = (text, conv) => {
        const before = new Set(s.drive.nodes.keys());
        const reply = respond(text, conv);
        for (const [id, node] of [...s.drive.nodes]) {
          if (before.has(id)) continue;
          author.set(id, `${s.rp.id}/${r.id}`);
          // One document in three appears only some time after the researcher reports it.
          if (rand() < 1 / 3) {
            s.drive.nodes.delete(id);
            late.push({
              at: a.clock.t + 10_000 + Math.floor(rand() * 90_000),
              publish: () => s.drive.nodes.set(id, { ...node, modifiedTime: a.clock.t }),
            });
          }
        }
        return reply && { ...reply, polls: 1 + Math.floor(rand() * 12) };
      };
    }
    let receipts = 0;
    s.world.conv(s.coord).respond = (text) => {
      if (text.includes('[bia nonce ')) {
        const done = s.nexts.length;
        const documents = [...author].filter(([id, by]) => by.startsWith(`${s.rp.id}/`) && s.drive.nodes.has(id)).length;
        const rows = a.sheet.values.filter((row) => row[6] === s.rp.id).length;
        if (receipts !== done || documents !== done * PER_WAVE || rows !== done * PER_WAVE) violations.falseNext.push(`${s.rp.id} asked for wave ${done + 1} with ${receipts} receipts, ${documents} documents, ${rows} rows`);
      }
      if (text.includes('verified_receipts')) {
        receipts++;
        const json = JSON.parse(text.slice(text.lastIndexOf('```json') + 7, text.lastIndexOf('```'))) as {
          project_id: string; wave_id: string; receipts: { assignment_id: string; agent_id: string; file_id: string; evidence_ids: string[] }[];
        };
        if (json.project_id !== s.rp.id || json.receipts.length !== PER_WAVE) violations.misattributedReceipts.push(`${s.rp.id}: ${json.project_id} ${json.receipts.length}`);
        for (const x of json.receipts) {
          if (author.get(x.file_id) !== `${s.rp.id}/${x.agent_id}`) violations.misattributedReceipts.push(`${x.file_id} given to ${s.rp.id}/${x.agent_id}, written by ${author.get(x.file_id)}`);
          for (const ev of x.evidence_ids) a.sheet.values.push([ev, x.assignment_id, json.wave_id, x.file_id, 'integrated', new Date(a.clock.t).toISOString(), s.rp.id]);
        }
      }
      return s.coordinatorScript(text);
    };
  }
  for (const s of ps) await a.engine.linkRegistry(s.id, s.rp.id);
  return { ps, violations, late, author };
}

/** Temporary read failures: the error the Google clients raise for HTTP 503 and for a lost connection. */
function flaky(a: Pool, rand: () => number, rate: number) {
  const counts = { drive: 0, register: 0 };
  let on = true;
  const fail = () => {
    throw rand() < 0.5 ? new AgentError('DATA_SOURCE_ERROR', 'Google answered HTTP 503.', true, { status: 503 }) : new AgentError('DATA_SOURCE_ERROR', 'Cannot reach Google', true);
  };
  for (const op of ['fileMeta', 'listFolder', 'readText'] as const) {
    const real = (a.drive[op] as (...args: unknown[]) => Promise<unknown>).bind(a.drive);
    (a.drive as unknown as Record<string, unknown>)[op] = async (...args: unknown[]) => {
      if (on && rand() < rate) {
        counts.drive++;
        fail();
      }
      return real(...args);
    };
  }
  const values = a.sheet.getValues.bind(a.sheet);
  a.sheet.getValues = async (id, range) => {
    if (on && rand() < rate) {
      counts.register++;
      fail();
    }
    return values(id, range);
  };
  return { counts, stop: () => (on = false) };
}

describe('three consecutive waves under injected faults (1 coordinator + 4 Perplexity + 4 Gemini each)', () => {
  for (const [n, seed] of [[1, 21], [3, 12], [5, 13], [5, 14]] as const) {
    it(`${n} project(s), ${n * 9} tabs, seed ${seed}: nothing sent twice, misattributed or completed early`, async () => {
      const rand = seeded(seed);
      const { ps, violations, late, author } = await build(n, rand);
      const a = ps[0]!;
      for (const s of ps) {
        await a.engine.command({ projectId: s.id, action: 'continuous', limit: WAVES - 1 });
        await a.engine.start(s.id);
      }
      const faults = flaky(a, rand, 0.08);
      let restarts = 0;
      let closedTabs = 0;
      let closedStreaming = 0;
      let published = 0;
      let maxTabs = 0;
      const ownerResumes: string[] = [];
      let all: LoopProject[] = [];
      let finished = false;
      for (let i = 0; i < 2_500 && !finished; i++) {
        // Ordinary steps are a second; while only the hourly provider window is left to wait for, move on faster.
        const queued = (await a.schedulerStore.load())?.queue.length ?? 0;
        const streaming = [...a.world.convs.values()].some((c) => c.pending);
        a.clock.tick(queued && !streaming && !late.length ? 60_000 : 2_000);
        for (const d of late.splice(0)) {
          if (d.at > a.clock.t) late.push(d);
          else {
            d.publish();
            published++;
          }
        }
        if (rand() < 0.04) {
          const open = [...a.world.tabs];
          const victim = open[Math.floor(rand() * open.length)];
          if (victim) {
            a.world.tabs.delete(victim[0]);
            closedTabs++;
            if (a.world.conv(victim[1]).pending) closedStreaming++;
          }
        }
        if (rand() < 0.02) {
          a.restart();
          await a.engine.recover();
          restarts++;
        }
        await a.engine.tick();
        maxTabs = Math.max(maxTabs, a.world.tabs.size);
        all = (await Promise.all(ps.map((s) => a.repo.getProject(s.id)))) as LoopProject[];
        for (const p of all) {
          // None of these faults is the owner's to fix: a hold is recorded, and released so the other oracles still run.
          if (p.status === 'awaiting_user' && p.phase !== 'ready') {
            ownerResumes.push(`${p.phase}: ${p.blockedReason}`);
            await a.engine.resume(p.id).catch(() => undefined);
          }
        }
        finished = all.every((p) => p.phase === 'ready' && p.autoRoundsStarted === WAVES - 1) && ps.every((s) => s.nexts.length === WAVES);
      }
      const why = async () => (await Promise.all(ps.map(async (s) => {
        const v = await a.engine.view(s.id);
        return `${v.project.status}/${v.project.phase} ${v.project.blockedReason ?? ''} next=${s.nexts.length} ${v.assignments.filter((x) => x.status !== 'completed').map((x) => `${x.status}:${x.error ?? ''}`).join(' | ')}`;
      }))).join('\n');
      console.info(`[fault-waves] projects=${n} seed=${seed} restarts=${restarts} closed_tabs=${closedTabs} closed_while_streaming=${closedStreaming} drive_failures=${faults.counts.drive} register_failures=${faults.counts.register} late_documents=${published} owner_resumes=${ownerResumes.length} max_tabs=${maxTabs}`);
      if (!finished) throw new Error(`not finished:\n${await why()}`);

      expect(violations).toEqual({ falseNext: [], misattributedReceipts: [] });
      expect(ownerResumes, 'temporary faults that stopped a project for the owner').toEqual([]);
      expect(a.world.submissions()).toHaveLength(n * WAVES * (PER_WAVE + 2)); // prompts, requests for a wave, receipts
      for (const s of ps) {
        for (const r of s.rp.researchers) {
          const sent = s.world.submissions(r.conversationUrl!).map((c) => c.text!);
          const asked = sent.map((t) => /\[Assignment (\S+)/.exec(t)![1]);
          expect(new Set(asked).size, `${s.rp.id}/${r.id}`).toBe(WAVES);
          expect(sent, `${s.rp.id}/${r.id}`).toHaveLength(WAVES);
          for (const other of ps) if (other !== s) expect(sent.some((t) => t.includes(other.rp.id))).toBe(false);
        }
        expect(a.sheet.values.filter((row) => row[6] === s.rp.id)).toHaveLength(WAVES * PER_WAVE);
        const view = await a.engine.view(s.id);
        expect(view.rounds.map((r) => [r.state, r.wave?.gate?.open])).toEqual(Array.from({ length: WAVES }, () => ['completed', true]));
      }
      expect(author.size).toBe(n * WAVES * PER_WAVE);
      expect(maxTabs).toBe(n * 9);
      expect(await a.leases.live(a.clock.t)).toEqual([]);
      // The run really was disturbed.
      for (const count of [restarts, closedTabs, faults.counts.drive, faults.counts.register, published]) expect(count).toBeGreaterThan(0);
    }, 240_000);
  }
});
