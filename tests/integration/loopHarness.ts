/**
 * Shared set-up for research-loop integration tests added after the original
 * suite (#39, #40, #41, #43). Mirrors the harness in research-loop.test.ts so
 * that file is left untouched by parallel sessions. Synthetic only.
 */
import { MemoryLoopRepository, type LoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine, type LoopEngineDeps } from '../../src/research/loop/ResearchLoopEngine';
import type { LoopProject } from '../../src/research/loop/types';
import { COORD, Clock, FOLDER, FakeChatWorld, FakeDrive, GEM, PPLX, delegationJson, readTask, reportJson, type Scripted } from './loopFakes';

export const configJson = (over: Record<string, unknown> = {}) =>
  '```json\n' + JSON.stringify({ type: 'research_config', project: 'DeFi Scoring', description: 'Score DeFi protocols', perplexity_url: PPLX, gemini_url: GEM, drive_folder: `https://drive.google.com/drive/folders/${FOLDER}`, agent_roles: { perplexity: 'Market research', gemini: 'Technical research' }, document_format: 'Google Doc', completion_criteria: 'Two rounds', ...over }) + '\n```';
export const completeJson = JSON.stringify({ type: 'research_complete', project: 'DeFi Scoring', completion: true, final_summary: 'Research successfully completed', final_deliverables: ['https://docs.google.com/document/d/1FinalDocAbCdEfGhIj/edit'] });

export type AgentBehaviour = 'publish' | 'claim-only' | 'error' | 'silent';

export interface Options {
  coordinator?: string[];
  /** Polls before each agent finishes. */
  slow?: { perplexity?: number; gemini?: number };
  behaviour?: { perplexity?: AgentBehaviour; gemini?: AgentBehaviour };
  userUrls?: boolean;
  repo?: LoopRepository;
  autoContinue?: boolean;
  /** Extra engine dependencies (audit, …). */
  deps?: Partial<LoopEngineDeps>;
}

export function setup(o: Options = {}) {
  const clock = new Clock();
  const world = new FakeChatWorld(clock);
  const drive = new FakeDrive(clock);
  const repo = o.repo ?? new MemoryLoopRepository();
  const coordinatorReplies = [...(o.coordinator ?? [configJson(), delegationJson('DFS-001', 1, [{ agent: 'perplexity', prompt: 'Research the DeFi risk market.' }, { agent: 'gemini', prompt: 'Research the technical architecture.' }]), delegationJson('DFS-002', 2, [{ agent: 'perplexity', prompt: 'Competitors.' }, { agent: 'gemini', prompt: 'Risks.' }]), completeJson])];
  world.add(COORD, 'chatgpt', (): Scripted | undefined => {
    const text = coordinatorReplies.shift();
    return text === undefined ? undefined : { text, polls: 1 };
  });
  const agent = (name: 'perplexity' | 'gemini') => (text: string): Scripted => {
    const behaviour = o.behaviour?.[name] ?? 'publish';
    const polls = o.slow?.[name] ?? 2;
    if (behaviour === 'error') return { text: '', error: 'Something went wrong while generating the response.', polls };
    if (behaviour === 'silent') return { text: 'I am still thinking…', polls: 10_000 };
    const task = readTask(text);
    if (behaviour === 'claim-only') return { text: `I uploaded the document "${task.file}" to your Google Drive.`, polls };
    let file: ReturnType<FakeDrive['publish']> | undefined;
    return {
      text: '',
      polls,
      get onDone() {
        return () => {
          file = drive.publish(task.file);
          // The agent's reply is written once the document exists.
          const c = world.conv(name === 'perplexity' ? PPLX : GEM);
          c.messages.at(-1)!.text = `Findings for ${task.researchId}…\n${reportJson(task.researchId, name, file, task.assignmentId)}`;
        };
      },
    } as Scripted;
  };
  world.add(PPLX, 'perplexity', agent('perplexity'));
  world.add(GEM, 'gemini', agent('gemini'));
  const notices: string[] = [];
  const scheduled: number[] = [];
  const engine = new ResearchLoopEngine({ repo, chat: world, verifier: drive.verifier(), now: clock.now, timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000 }, notify: (_p, m) => notices.push(m), schedule: (ms) => scheduled.push(ms), ...o.deps });
  const run = async (id: string, steps = 1, ms = 1_000) => {
    let p: LoopProject | undefined;
    for (let i = 0; i < steps; i++) {
      clock.tick(ms);
      p = await engine.advance(id);
    }
    return p!;
  };
  const create = () =>
    engine.create({
      projectName: 'DeFi Scoring',
      coordinatorUrl: COORD,
      ...(o.userUrls && { perplexity: { url: PPLX }, gemini: { url: GEM }, driveFolder: FOLDER }),
      ...(o.autoContinue !== undefined && { autoContinue: o.autoContinue }),
    });
  return { clock, world, drive, repo, engine, run, create, notices, coordinatorReplies, scheduled };
}

/** Runs until a condition holds (or fails after `max` steps). */
export async function until(s: ReturnType<typeof setup>, id: string, cond: (p: LoopProject) => boolean | Promise<boolean>, max = 60): Promise<LoopProject> {
  for (let i = 0; i < max; i++) {
    const p = await s.run(id);
    if (await cond(p)) return p;
  }
  const v = await s.engine.view(id);
  throw new Error(`condition not reached: ${v.project.status}/${v.project.phase} ${v.project.blockedReason ?? ''} ${v.assignments.map((a) => `${a.agent}:${a.status}:${a.error ?? ''}`).join(' | ')}`);
}
