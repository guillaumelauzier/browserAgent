/**
 * Exact-mode loop harness (P0 "Exact Continuous Research Loop"): one ChatGPT
 * coordinator, four Perplexity and four Gemini researchers in a linked pool,
 * a fake read-only Drive and register. Synthetic only.
 */
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { ProjectAdmission } from '../../src/research/loop/projectAdmission';
import type { ExactDispatchMode, LoopProject } from '../../src/research/loop/types';
import { IndexedDbLeaseStore, MemoryLeaseStore } from '../../src/research/orchestration/leases';
import { createProject, type RegistryProject } from '../../src/research/orchestration/registry';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemoryRolloverStore, RolloverManager } from '../../src/research/orchestration/rollover';
import { IndexedDbSchedulerStateStore, MemorySchedulerStateStore, type SchedulerConfig } from '../../src/research/orchestration/scheduler';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';
import { FOLDER_ID, SHEET_ID, T0, chatgptUrl, roster, seqRandom } from '../orchestrationFixtures';
import { Clock, FakeChatWorld, FakeDrive as LegacyDrive, type Conversation, type Scripted } from './loopFakes';

export const LABELS = ['Perplexity 01', 'Perplexity 02', 'Perplexity 03', 'Perplexity 04', 'Gemini 01', 'Gemini 02', 'Gemini 03', 'Gemini 04'];

/** A synthetic prompt with the characters exact mode must keep: unicode, trailing spaces, markdown, blank lines. */
export const promptOf = (wave: number, i: number) => `Wave ${wave} — research task ${i + 1} (café, 研究, 🚀)  \n\n**Scope:** synthetic topic ${wave}.${i + 1}\n    - keep this indentation\n\nDeliver a document.`;

/** A coordinator reply with one labelled copyable block per researcher. */
export function waveReply(wave: number, labels: readonly string[] = LABELS): string {
  return `Here are the prompts for wave ${wave}.\n\n${labels.map((l, i) => `### ${l}\n\n\`\`\`text\n${promptOf(wave, i)}\n\`\`\`\n`).join('\n')}\nWhen every document is in Drive, reply "Next".`;
}

export interface ExactOptions {
  pools?: { perplexity: number; gemini: number };
  optional?: readonly number[];
  disabled?: readonly number[];
  /** Number of independent browser sessions per provider (default four). */
  perProvider?: number;
  /** Researchers publish into their own submission folders (default true); false: into the research root. */
  ownFolders?: boolean;
  /** Waves the coordinator hands out after the first reply (then a reply without prompts). */
  waves?: number;
  /** Coordinator reply per wave (default `waveReply`). */
  reply?: (wave: number) => string;
  /** Researchers add their document to the register (default true). */
  register?: boolean;
  /** Exact dispatch mode (default: none set, i.e. sequential). */
  dispatchMode?: ExactDispatchMode;
  /** The owner's saved master prompt for an exact-mode rollover (synthetic). */
  masterPrompt?: string;
  /** Researcher indices whose document is withheld (not published) until `publishWithheld(i)`; read when each reply finishes. */
  withhold?: Set<number>;
}

/** The shared world several exact-mode projects run in: one clock, chat world, Drive, register, pool registry and engine. */
function exactEnv() {
  const clock = new Clock();
  const world = new FakeChatWorld(clock);
  const drive = new FakeDrive(clock.t);
  const sheet = new FakeSheet();
  sheet.values = [['file_id', 'note']];
  const registry = new MemoryRegistryStore();
  /** Submission folders per pool project (by registry project ID). */
  const scopes = new Map<string, Record<string, string>>();
  const legacyDrive = new LegacyDrive(clock);
  const repo = new MemoryLoopRepository();
  const deps: ConstructorParameters<typeof ResearchLoopEngine>[0] = {
    repo,
    chat: world,
    verifier: legacyDrive.verifier(),
    now: clock.now,
    timing: { replyQuietMs: 1_000, verifyIntervalMs: 2_000, verifyMaxIntervalMs: 10_000 },
    orchestration: { registry, scheduler: { store: new MemorySchedulerStateStore() }, leases: new MemoryLeaseStore(), drive, sheets: sheet, rollover: new RolloverManager({ intents: new MemoryRolloverStore(), registry, now: clock.now }), random: () => 0.5 },
    exactScope: async (p) => (p.orchestration ? scopes.get(p.orchestration.registryProjectId) : undefined),
  };
  return { clock, world, drive, sheet, registry, scopes, legacyDrive, repo, deps };
}
type ExactEnv = ReturnType<typeof exactEnv>;

/** One exact-mode project (a coordinator and 4 Perplexity + 4 Gemini researchers) in `env`, created on `engine`. */
async function exactProject(env: ExactEnv, engine: () => ResearchLoopEngine, o: ExactOptions & { tag: string; name: string; folderId: string }) {
  const { clock, world, drive, sheet, registry } = env;
  drive.folder(o.folderId);
  env.legacyDrive.folders.set(o.folderId, `Fixture research root ${o.name}`);
  const tag = o.tag;
  const count = o.perProvider ?? 4;
  const researchers = roster(o.pools?.perplexity ?? count, o.pools?.gemini ?? count, tag).map((r, i) => ({
    ...r,
    enabled: !o.disabled?.includes(i),
    required: !o.disabled?.includes(i) && !o.optional?.includes(i),
  }));
  const rp: RegistryProject = await registry.save(
    createProject({ id: `prj-${tag}`, name: o.name, coordinatorUrl: chatgptUrl(`${tag}-coord-1`), researchers, drive: { folderId: o.folderId, registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:B' } }, T0, seqRandom(`${tag}x`)),
    null,
  );
  const coord = rp.coordinator.active.conversationUrl;
  const folders: Record<string, string> = {};
  rp.researchers.forEach((r, i) => (folders[r.id] = drive.folder(tag === 'ex' ? `fixtureSubmit${i}` : `fixtureSubmit${tag}${i}`, o.folderId)));
  if (o.ownFolders !== false) env.scopes.set(rp.id, folders);

  const maxWaves = o.waves ?? 2;
  const variablePool = !!(o.pools || o.optional || o.disabled);
  const labels = !variablePool && count === 4 ? LABELS : rp.researchers.map((r) => r.label);
  const reply = o.reply ?? (variablePool
    ? (n) => waveReply(n, rp.researchers.filter((r) => r.enabled && r.required).map((r) => r.id))
    : (n) => waveReply(n, labels));
  let wave = 1;
  /** When each "Next" reached the coordinator. */
  const nextAt: number[] = [];
  const coordinator = world.add(coord, 'chatgpt', (text): Scripted => {
    nextAt.push(clock.t);
    if (text !== 'Next') return { text: 'Unexpected message.', polls: 1 };
    wave += 1;
    return { text: wave <= maxWaves ? reply(wave) : 'The research is complete. No further prompts.', polls: 2 };
  });
  // The owner already asked ChatGPT for the first prompts: its latest finished reply holds wave 1.
  coordinator.messages.push({ role: 'user', text: 'Owner master prompt (synthetic).' }, { role: 'assistant', text: reply(1) });

  const convs = new Map<string, Conversation>();
  /** Documents withheld (`withhold`), published on request. */
  const late = new Map<number, (() => void)[]>();
  rp.researchers.forEach((r, i) => {
    convs.set(
      r.id,
      world.add(r.conversationUrl!, r.provider, (): Scripted => ({
        text: `Research finished for ${labels[i]}. The document is in Drive.`,
        polls: 3,
        onDone: () => {
          const publish = () => {
            drive.now = clock.t;
            const id = drive.doc(`Report ${o.name} ${labels[i]} ${clock.t}`, o.ownFolders === false ? o.folderId : folders[r.id]!, 'Synthetic findings. '.repeat(30));
            if (o.register !== false) sheet.values.push([id, 'integrated']);
          };
          if (o.withhold?.has(i)) late.set(i, [...(late.get(i) ?? []), publish]);
          else publish();
        },
      })),
    );
  });
  const publishWithheld = (i: number) => {
    for (const f of late.get(i) ?? []) f();
    late.delete(i);
  };

  const created = await engine().create({ projectName: `${o.name} loop`, coordinatorUrl: coord, protocol: 'exact', autoContinue: true, ...(o.dispatchMode && { dispatchMode: o.dispatchMode }), ...(o.masterPrompt && { exactMasterPrompt: o.masterPrompt }) });
  await engine().linkRegistry(created.id, rp.id);
  return { rp, coord, folders, convs, nextAt, id: created.id, publishWithheld };
}

/** Every Send that reached a conversation, with the fake clock time. */
function recordSends(env: ExactEnv) {
  const sends: { url: string; text: string; at: number }[] = [];
  const submit = env.world.submit.bind(env.world);
  env.world.submit = async (tabId, platform, expected) => {
    const r = await submit(tabId, platform, expected);
    sends.push({ url: env.world.tabs.get(tabId)!, text: expected, at: env.clock.t });
    return r;
  };
  return sends;
}

export async function exactLoop(o: ExactOptions = {}) {
  const env = exactEnv();
  const { clock, world, drive, sheet, registry, repo, deps } = env;
  let engine = new ResearchLoopEngine(deps);
  const restart = () => (engine = new ResearchLoopEngine(deps));
  const { rp, coord, folders, convs, nextAt, id, publishWithheld } = await exactProject(env, () => engine, { ...o, tag: 'ex', name: 'Project A', folderId: FOLDER_ID });

  const step = async () => {
    clock.tick(1_000);
    return engine.advance(id);
  };
  const until = async (cond: (p: LoopProject) => boolean | Promise<boolean>, max = 200) => {
    for (let i = 0; i < max; i++) {
      const p = await step();
      if (await cond(p)) return p;
    }
    const v = await engine.view(id);
    throw new Error(`not reached: ${v.project.status}/${v.project.phase} ${v.project.blockedReason ?? ''} ${v.assignments.map((a) => `${a.exact?.researcherLabel}:${a.status}:${a.error ?? ''}`).join(' | ')}`);
  };
  const sends = recordSends(env);
  /** Every text typed (inserted) into any conversation, in order. */
  const typed = () => world.calls.filter((c) => c.op === 'insert').map((c) => ({ url: c.url, text: c.text! }));
  const submitted = () => world.calls.filter((c) => c.op === 'submit').map((c) => ({ url: c.url, text: c.text! }));
  return { clock, world, drive, sheet, registry, rp, repo, coord, folders, convs, nextAt, deps, id, step, until, typed, submitted, sends, restart, publishWithheld, get engine() { return engine; } };
}

/**
 * Several exact-mode projects (Project A, B, C…), each with its own
 * coordinator, 4 Perplexity + 4 Gemini researchers and Drive research folder,
 * running concurrently through ONE engine over the same chat world, Drive,
 * register and pool registry. `reply(project, wave)` gives each project's
 * coordinator reply. Synthetic only.
 */
export async function exactLoops(
  names: readonly string[],
  o: Omit<ExactOptions, 'reply'> & { reply: (project: number, wave: number) => string },
  runtime?: { config: SchedulerConfig; getDb?: () => Promise<IDBDatabase> },
) {
  const env = exactEnv();
  const stored: Record<string, unknown> = {};
  const area = {
    get: async (key: string) => ({ [key]: structuredClone(stored[key]) }),
    set: async (values: Record<string, unknown>) => { Object.assign(stored, structuredClone(values)); },
  };
  let admission: ProjectAdmission | undefined;
  const worker = () => {
    if (runtime) {
      env.deps.orchestration!.scheduler.config = runtime.config;
      admission = new ProjectAdmission({ area, maxActive: () => runtime.config.maxActiveProjects ?? 3 });
      env.deps.admission = admission;
      if (runtime.getDb) {
        env.deps.orchestration!.leases = new IndexedDbLeaseStore(runtime.getDb);
        env.deps.orchestration!.scheduler.store = new IndexedDbSchedulerStateStore(runtime.getDb);
      }
    }
    return new ResearchLoopEngine(env.deps);
  };
  let engine = worker();
  const restart = () => (engine = worker());
  const projects: ({ name: string } & Awaited<ReturnType<typeof exactProject>>)[] = [];
  for (const [k, name] of names.entries()) projects.push({ name, ...(await exactProject(env, () => engine, { ...o, reply: (w) => o.reply(k, w), tag: `e${String.fromCharCode(97 + k)}`, name, folderId: `fixtureFolder${String.fromCharCode(65 + k)}` })) });
  const sends = recordSends(env);
  /** One tick of the clock, then one step of every project (interleaved, as the background scheduler does). */
  const stepAll = async () => {
    env.clock.tick(1_000);
    if (runtime) await engine.tick();
    else for (const pr of projects) await engine.advance(pr.id);
  };
  const untilAll = async (cond: () => boolean | Promise<boolean>, max = 600) => {
    for (let i = 0; i < max; i++) {
      await stepAll();
      if (await cond()) return;
    }
    const vs = await Promise.all(projects.map((pr) => engine.view(pr.id)));
    throw new Error(`not reached: ${vs.map((v, k) => `${projects[k]!.name}: ${v.project.status}/${v.project.phase} ${v.project.blockedReason ?? ''}`).join(' || ')}`);
  };
  return { ...env, get engine() { return engine; }, get admission() { return admission; }, projects, sends, stepAll, untilAll, restart };
}
