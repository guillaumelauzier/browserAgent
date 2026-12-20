/**
 * Exact-mode loop harness (P0 "Exact Continuous Research Loop"): one ChatGPT
 * coordinator, four Perplexity and four Gemini researchers in a linked pool,
 * a fake read-only Drive and register. Synthetic only.
 */
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import type { ExactDispatchMode, LoopProject } from '../../src/research/loop/types';
import { MemoryLeaseStore } from '../../src/research/orchestration/leases';
import { createProject, type RegistryProject } from '../../src/research/orchestration/registry';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemoryRolloverStore, RolloverManager } from '../../src/research/orchestration/rollover';
import { MemorySchedulerStateStore } from '../../src/research/orchestration/scheduler';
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
}

export async function exactLoop(o: ExactOptions = {}) {
  const clock = new Clock();
  const world = new FakeChatWorld(clock);
  const drive = new FakeDrive(clock.t);
  drive.folder(FOLDER_ID);
  const sheet = new FakeSheet();
  sheet.values = [['file_id', 'note']];
  const registry = new MemoryRegistryStore();
  const tag = 'ex';
  const rp: RegistryProject = await registry.save(
    createProject({ id: `prj-${tag}`, name: 'Project A', coordinatorUrl: chatgptUrl(`${tag}-coord-1`), researchers: roster(4, 4, tag), drive: { folderId: FOLDER_ID, registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:B' } }, T0, seqRandom(`${tag}x`)),
    null,
  );
  const coord = rp.coordinator.active.conversationUrl;
  const folders: Record<string, string> = {};
  rp.researchers.forEach((r, i) => (folders[r.id] = drive.folder(`fixtureSubmit${i}`, FOLDER_ID)));

  const maxWaves = o.waves ?? 2;
  const reply = o.reply ?? waveReply;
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
  rp.researchers.forEach((r, i) => {
    convs.set(
      r.id,
      world.add(r.conversationUrl!, r.provider, (): Scripted => ({
        text: `Research finished for ${LABELS[i]}. The document is in Drive.`,
        polls: 3,
        onDone: () => {
          drive.now = clock.t;
          const id = drive.doc(`Report ${LABELS[i]} ${clock.t}`, o.ownFolders === false ? FOLDER_ID : folders[r.id]!, 'Synthetic findings. '.repeat(30));
          if (o.register !== false) sheet.values.push([id, 'integrated']);
        },
      })),
    );
  });

  const legacyDrive = new LegacyDrive(clock);
  legacyDrive.folders.set(FOLDER_ID, 'Fixture research root');
  const repo = new MemoryLoopRepository();
  const deps: ConstructorParameters<typeof ResearchLoopEngine>[0] = {
    repo,
    chat: world,
    verifier: legacyDrive.verifier(),
    now: clock.now,
    timing: { replyQuietMs: 1_000, verifyIntervalMs: 2_000, verifyMaxIntervalMs: 10_000 },
    orchestration: { registry, scheduler: { store: new MemorySchedulerStateStore() }, leases: new MemoryLeaseStore(), drive, sheets: sheet, rollover: new RolloverManager({ intents: new MemoryRolloverStore(), registry, now: clock.now }), random: () => 0.5 },
    ...(o.ownFolders !== false && { exactScope: async () => folders }),
  };
  let engine = new ResearchLoopEngine(deps);
  const restart = () => (engine = new ResearchLoopEngine(deps));
  const created = await engine.create({ projectName: 'Project A loop', coordinatorUrl: coord, protocol: 'exact', autoContinue: true, ...(o.dispatchMode && { dispatchMode: o.dispatchMode }), ...(o.masterPrompt && { exactMasterPrompt: o.masterPrompt }) });
  await engine.linkRegistry(created.id, rp.id);
  const id = created.id;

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
  /** Every Send that reached a conversation, with the fake clock time. */
  const sends: { url: string; text: string; at: number }[] = [];
  const submit = world.submit.bind(world);
  world.submit = async (tabId, platform, expected) => {
    const r = await submit(tabId, platform, expected);
    sends.push({ url: world.tabs.get(tabId)!, text: expected, at: clock.t });
    return r;
  };
  /** Every text typed (inserted) into any conversation, in order. */
  const typed = () => world.calls.filter((c) => c.op === 'insert').map((c) => ({ url: c.url, text: c.text! }));
  const submitted = () => world.calls.filter((c) => c.op === 'submit').map((c) => ({ url: c.url, text: c.text! }));
  return { clock, world, drive, sheet, registry, rp, repo, coord, folders, convs, nextAt, deps, id, step, until, typed, submitted, sends, restart, get engine() { return engine; } };
}
