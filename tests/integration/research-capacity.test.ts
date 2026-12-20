/**
 * Research capacity end to end (audit items 62, 63, 64): six synthetic
 * projects ("Project A"…"Project F") with `maxActiveProjects` 3. At most
 * three take research steps at once, the others show as queued and are
 * admitted fairly in start order, every project completes with exactly the
 * expected sends, the chat limiter keeps its permits, wave metrics are
 * recorded, and a full run makes zero network (local model) calls.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { LimitedChatDriver } from '../../src/research/loop/chatActionLimiter';
import { ProjectAdmission } from '../../src/research/loop/projectAdmission';
import { WaveMetricsStore, admissionSample } from '../../src/research/loop/waveMetrics';
import { ResourceMonitor } from '../../src/research/loop/resourceMonitor';
import { LoopCapacity } from '../../src/research/loop/capacity';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import { Clock, FakeChatWorld, FakeDrive, delegationJson, readTask, reportJson, type Scripted } from './loopFakes';

const memoryArea = (): KeyValueArea => {
  const data: Record<string, unknown> = {};
  return { get: async (k) => (k in data ? { [k]: structuredClone(data[k]) } : {}), set: async (items) => void Object.assign(data, structuredClone(items)) };
};

const LETTERS = 'ABCDEF';

function world6() {
  const clock = new Clock();
  const world = new FakeChatWorld(clock);
  const drive = new FakeDrive(clock);
  const urls = [...LETTERS].map((l, i) => ({
    name: `Project ${l}`,
    coord: `https://chatgpt.com/c/synthetic-capacity-coord-${i}`,
    pplx: `https://www.perplexity.ai/search/synthetic-capacity-pplx-${i}`,
    gem: `https://gemini.google.com/app/syntheticcapacitygem${i}`,
    folder: `1CapacityFolder${i}AbCdEf`,
  }));
  for (const [i, u] of urls.entries()) {
    drive.folders.set(u.folder, `Capacity ${i}`);
    const replies = [
      delegationJson(`CAP${i}-001`, 1, [{ agent: 'perplexity', prompt: 'Synthetic market prompt.' }, { agent: 'gemini', prompt: 'Synthetic technical prompt.' }]),
      delegationJson(`CAP${i}-002`, 2, [{ agent: 'perplexity', prompt: 'Synthetic follow-up.' }, { agent: 'gemini', prompt: 'Synthetic risks.' }]),
      JSON.stringify({ type: 'research_complete', completion: true, final_summary: 'Synthetic summary', final_deliverables: [] }),
    ];
    world.add(u.coord, 'chatgpt', (): Scripted | undefined => {
      const text = replies.shift();
      return text === undefined ? undefined : { text, polls: 1 };
    });
    for (const [agent, url] of [['perplexity', u.pplx], ['gemini', u.gem]] as const) {
      world.add(url, agent, (text: string): Scripted => {
        const task = readTask(text);
        return {
          text: '',
          polls: 2,
          onDone: () => {
            const file = drive.publish(task.file, { folder: u.folder });
            world.conv(url).messages.at(-1)!.text = `Findings for ${task.researchId}.\n${reportJson(task.researchId, agent, file, task.assignmentId)}`;
          },
        };
      });
    }
  }
  return { clock, world, drive, urls };
}

afterEach(() => vi.restoreAllMocks());

describe('six projects, at most three active (items 62, 63, 64)', () => {
  it('queues the extra projects, admits them fairly, completes every project, makes no local model calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('no network in this test');
    });
    const { clock, world, drive, urls } = world6();
    const repo = new MemoryLoopRepository();
    const chat = new LimitedChatDriver(world, { actions: () => 4, inspections: () => 8, now: clock.now });
    const metrics = new WaveMetricsStore(memoryArea());
    const admitted: string[] = [];
    const admission = new ProjectAdmission({
      area: memoryArea(),
      maxActive: () => 3,
      onAdmit: (id, ms) => {
        admitted.push(id);
        void metrics.record(id, [admissionSample(ms, clock.now())], clock.now());
      },
    });
    const engine = new ResearchLoopEngine({ repo, chat, admission, verifier: drive.verifier(), now: clock.now, timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000 }, notify: () => undefined, schedule: () => undefined });
    const monitor = new ResourceMonitor({ listTabs: async () => [...world.tabs.keys()].map((id) => ({ id, status: 'complete' })), admission: async () => {
      const v = await admission.view();
      return { active: v.active.length, queued: v.queue.length, max: v.max };
    }, browserActions: () => chat.stats(), lagProbe: async () => 0, now: clock.now });
    const capacity = new LoopCapacity({ admission, monitor, metrics, repo, chat, now: clock.now, collectEveryMs: 0 });

    // Which project each conversation belongs to, to see who touches a page in each tick.
    const owner = new Map<string, string>();
    for (const u of urls) for (const url of [u.coord, u.pplx, u.gem]) owner.set(world.conv(url).url, u.name);
    let touched = new Set<string>();
    for (const op of ['inspect', 'insert', 'submit'] as const) {
      const orig = world[op].bind(world) as (...a: unknown[]) => Promise<unknown>;
      (world as unknown as Record<string, unknown>)[op] = (tabId: number, ...rest: unknown[]) => {
        touched.add(owner.get(world.tabs.get(tabId)!)!);
        return orig(tabId, ...rest);
      };
    }

    const ids: string[] = [];
    for (const u of urls) {
      const p = await engine.create({ projectName: u.name, coordinatorUrl: u.coord, perplexity: { url: u.pplx }, gemini: { url: u.gem }, driveFolder: u.folder });
      ids.push(p.id);
      // Mark it initialised so Start sends "Next" (the one-time setup is covered elsewhere).
      await repo.putProject({ ...(await repo.getProject(p.id))!, initializedAt: clock.now(), phase: 'ready' });
    }
    const nameOf = new Map(ids.map((id, i) => [id, urls[i]!.name]));
    for (const id of ids) {
      await engine.start(id);
      clock.tick(10);
    }
    // Every project started; only the first three hold slots, the others show as queued.
    const v0 = await capacity.view(ids[4]);
    expect(v0.admission.active.map((e) => nameOf.get(e.projectId))).toEqual(['Project A', 'Project B', 'Project C']);
    expect(v0.admission.queue.map((e) => nameOf.get(e.projectId))).toEqual(['Project D', 'Project E', 'Project F']);
    expect(v0.project).toMatchObject({ state: 'queued', position: 2 });
    expect(v0.project!.text).toMatch(/^Queued — waiting for a free project slot/);
    expect((await repo.listProjects()).every((p) => p.status === 'running')).toBe(true);
    expect([...touched].sort()).toEqual(['Project A', 'Project B', 'Project C']);

    let peak = 0;
    let completedAt = 0;
    for (let t = 1; t <= 600; t++) {
      clock.tick(1_000);
      touched = new Set();
      await engine.tick();
      await capacity.afterTick();
      peak = Math.max(peak, touched.size);
      expect(touched.size).toBeLessThanOrEqual(3);
      expect(chat.stats().actions.peak).toBeLessThanOrEqual(4);
      const all = await repo.listProjects();
      if (all.every((p) => p.status === 'completed')) {
        completedAt = t;
        break;
      }
    }
    expect(completedAt).toBeGreaterThan(0);
    expect(peak).toBe(3);
    // Fair admission: start order first, then the round-robin continues in queue order.
    expect(admitted.slice(0, 6).map((id) => nameOf.get(id))).toEqual(['Project A', 'Project B', 'Project C', 'Project D', 'Project E', 'Project F']);
    // Bounded work: "Next" per round plus the final one, one prompt per assignment, nothing resent.
    for (const u of urls) {
      expect(world.submissions(u.pplx)).toHaveLength(2);
      expect(world.submissions(u.gem)).toHaveLength(2);
    }
    // Wave metrics recorded per project, numbers only.
    const m = await capacity.view(ids[5]);
    expect(m.metrics?.readyToSubmitted?.n).toBeGreaterThan(0);
    expect(m.metrics?.readyToTyped?.n).toBeGreaterThan(0);
    expect(m.metrics?.submittedToReply?.n).toBeGreaterThan(0);
    expect(m.metrics?.deliveryVerify?.n).toBeGreaterThan(0);
    expect(m.metrics?.nextLatency?.n).toBeGreaterThan(0);
    expect(m.metrics?.admissionWait?.max).toBeGreaterThan(0);
    const diag = JSON.stringify(await capacity.diagnostics());
    for (const id of ids) expect(diag).not.toContain(id);
    expect(diag).not.toMatch(/https?:|Project [A-F]|Synthetic/);
    // Item 64: dispatch and monitoring made no network (local or remote model) call.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('emergency stop clears every slot and the queue', async () => {
    const { clock, world, drive, urls } = world6();
    const repo = new MemoryLoopRepository();
    const admission = new ProjectAdmission({ maxActive: () => 3 });
    const engine = new ResearchLoopEngine({ repo, chat: world, admission, verifier: drive.verifier(), now: clock.now, notify: () => undefined, schedule: () => undefined });
    for (const u of urls.slice(0, 5)) {
      const p = await engine.create({ projectName: u.name, coordinatorUrl: u.coord, perplexity: { url: u.pplx }, gemini: { url: u.gem }, driveFolder: u.folder });
      await repo.putProject({ ...(await repo.getProject(p.id))!, initializedAt: clock.now(), phase: 'ready' });
      await engine.start(p.id);
    }
    expect(await admission.view()).toMatchObject({ active: [{}, {}, {}], queue: [{}, {}] });
    await engine.emergencyStopAll();
    expect(await admission.view()).toMatchObject({ active: [], queue: [] });
  });
});

/** Item 64: the research loop and its capacity modules never import a model provider or inference code. */
describe('no model code in the research loop (item 64)', () => {
  it('the import graph from the engine and capacity modules reaches no provider, inference or vision module', () => {
    const root = resolve(__dirname, '../..');
    const start = ['src/research/loop/ResearchLoopEngine.ts', 'src/research/loop/capacity.ts', 'src/research/loop/chatActionLimiter.ts', 'src/research/loop/projectAdmission.ts', 'src/research/loop/resourceMonitor.ts', 'src/research/loop/waveMetrics.ts', 'src/research/loop/localInferenceLimit.ts'].map((f) => resolve(root, f));
    const seen = new Set<string>();
    const queue = [...start];
    while (queue.length) {
      const f = queue.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      const src = readFileSync(f, 'utf8');
      // Runtime imports only: `import type` is erased at build time.
      for (const m of src.matchAll(/^(?:import|export)\s+(?!type\s)[^'"]*?from\s+['"](\.[^'"]+)['"]/gm)) {
        const base = resolve(dirname(f), m[1]!);
        const hit = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((p) => existsSync(p));
        if (hit) queue.push(hit);
      }
    }
    const rel = [...seen].map((f) => f.slice(root.length + 1));
    expect(rel.length).toBeGreaterThan(20);
    // Google call metrics sit under providers/ and are not a model client; Drive verification records them.
    const forbidden = rel.filter((f) => f !== 'src/agent/providers/integrationCallMetrics.ts' && /^src\/(agent\/providers|vision|inference)\/|Provider\.ts$|localProviders|llama|ollama/i.test(f));
    expect(forbidden).toEqual([]);
  });
});
