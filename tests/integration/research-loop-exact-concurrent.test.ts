/**
 * Exact mode, several projects at once: Project A, B and C, each with its own
 * ChatGPT coordinator, 4 Perplexity + 4 Gemini researchers and Drive research
 * folder, run concurrently through ONE engine over one chat world, Drive,
 * register and pool registry. Synthetic only; fixture-certified, live NOT
 * executed.
 */
import { describe, expect, it } from 'vitest';
import type { ExactDispatchMode } from '../../src/research/loop/types';
import { DEFAULT_SCHEDULER_CONFIG } from '../../src/research/orchestration/scheduler';
import { LABELS, exactLoops, promptOf } from './exactHarness';

const NAMES = ['Project A', 'Project B', 'Project C'] as const;
const WAVES = 3;
const OWNER_LINE = 'Owner master prompt (synthetic).';

/** A prompt unique to its project, wave and researcher, with the characters exact mode must keep. */
const promptFor = (k: number, wave: number, i: number) => `${NAMES[k]} · ${promptOf(wave, i)}`;
const replyFor = (k: number, wave: number) =>
  `Here are the prompts for wave ${wave}.\n\n${LABELS.map((l, i) => `### ${l}\n\n\`\`\`text\n${promptFor(k, wave, i)}\n\`\`\`\n`).join('\n')}\nWhen every document is in Drive, reply "Next".`;

describe.each(['sequential', 'prefetch', 'rolling'] as ExactDispatchMode[])('three concurrent exact projects, dispatch mode "%s"', (mode) => {
  it('types every prompt byte-for-byte once into its own project\'s researcher only; each project\'s next wave only after its own wave is verified', async () => {
    const config = structuredClone(DEFAULT_SCHEDULER_CONFIG);
    // Three waves of three projects require 36 starts per provider. This
    // fixture tests ordering over several waves without waiting an hour.
    config.budgets.perplexity.maxPerWindow = 36;
    config.budgets.gemini.maxPerWindow = 36;
    const h = await exactLoops(NAMES, { waves: WAVES, dispatchMode: mode, reply: replyFor }, { config });
    const urls = h.projects.map((pr) => pr.rp.researchers.map((r) => h.world.conv(r.conversationUrl!).url));
    const coords = h.projects.map((pr) => h.world.conv(pr.coord).url);
    const projectOfUrl = (u: string) => urls.findIndex((us) => us.includes(u));

    // Gates, checked at the moment of each Send (the engine awaits it, so the stored state is current).
    const violations: string[] = [];
    const nexts = h.projects.map(() => 0);
    const submit = h.world.submit.bind(h.world);
    h.world.submit = async (tabId, platform, expected) => {
      const url = h.world.tabs.get(tabId)!;
      const c = coords.indexOf(url);
      const k = c >= 0 ? c : projectOfUrl(url);
      const d = (await h.repo.detail(h.projects[k]!.id))!;
      const ofWave = (w: number) => d.assignments.filter((a) => a.exact && a.round === w);
      if (c >= 0) {
        const w = ++nexts[c]!;
        if (expected !== 'Next') violations.push(`${NAMES[c]}: "${expected}" typed into the coordinator`);
        const wave = ofWave(w);
        if (wave.length !== 8) violations.push(`${NAMES[c]}: "Next" #${w} with ${wave.length} assignment(s) in wave ${w}`);
        // Prefetch sends "Next" once its wave is submitted; the others only once it is verified and registered.
        const ok = mode === 'prefetch' ? wave.every((a) => !!a.exact!.submitVerified) : wave.every((a) => a.status === 'completed') && !!d.rounds.find((r) => r.seq === w)?.exact?.register?.ok;
        if (!ok) violations.push(`${NAMES[c]}: "Next" #${w} before wave ${w} was ${mode === 'prefetch' ? 'submitted' : 'verified'}`);
      } else {
        const m = /Wave (\d+) —/.exec(expected);
        const w = m ? Number(m[1]) : 0;
        if (!expected.startsWith(`${NAMES[k]} · `)) violations.push(`${NAMES[k]}: a prompt of another project was typed: ${expected.slice(0, 40)}`);
        if (w > 1) {
          const prev = ofWave(w - 1);
          if (prev.length !== 8 || prev.some((a) => a.status !== 'completed') || !d.rounds.find((r) => r.seq === w - 1)?.exact?.register?.ok) violations.push(`${NAMES[k]}: a wave ${w} prompt before wave ${w - 1} was verified`);
        }
      }
      return submit(tabId, platform, expected);
    };

    for (const pr of h.projects) await h.engine.start(pr.id);
    const done = async () => {
      for (const pr of h.projects) {
        const d = (await h.repo.detail(pr.id))!;
        const all = d.assignments.filter((a) => a.exact);
        if (all.length < WAVES * 8 || all.some((a) => a.status !== 'completed')) return false;
      }
      return true;
    };
    await h.untilAll(done, 1_500);

    expect(violations).toEqual([]);
    const inserts = h.world.calls.filter((x) => x.op === 'insert');
    const submits = h.world.calls.filter((x) => x.op === 'submit');
    for (const [k] of NAMES.entries()) {
      for (const [i, u] of urls[k]!.entries()) {
        // Into each researcher conversation: exactly its own prompts, once each, in wave order, byte-for-byte.
        const want = Array.from({ length: WAVES }, (_, w) => promptFor(k, w + 1, i));
        expect(inserts.filter((x) => x.url === u).map((x) => x.text)).toEqual(want);
        expect(submits.filter((x) => x.url === u).map((x) => x.text)).toEqual(want);
        expect(h.world.userTexts(u)).toEqual(want);
      }
      // The coordinator receives "Next" only (one per wave it asked for), never a prompt or another project's text.
      const toCoord = h.world.userTexts(coords[k]!);
      expect(toCoord[0]).toBe(OWNER_LINE);
      expect(toCoord.slice(1).every((t) => t === 'Next')).toBe(true);
      expect(toCoord.length - 1).toBeGreaterThanOrEqual(WAVES - 1);
      expect(toCoord.length - 1).toBeLessThanOrEqual(WAVES);
      // Every wave completed, each verified in Drive and registered.
      const d = (await h.repo.detail(h.projects[k]!.id))!;
      for (let w = 1; w <= WAVES; w++) {
        const r = d.rounds.find((x) => x.seq === w)!;
        expect(r.state).toBe('completed');
        expect(r.researchId).toBe(`W${w}`);
        expect(r.exact!.register!.ok).toBe(true);
      }
      for (const a of d.assignments.filter((x) => x.exact)) {
        expect(a.exact!.send).toMatchObject({ state: 'sent', count: 1 });
        // Its document is its own project's (in that project's research folder tree).
        expect(a.artifact!.name).toContain(NAMES[k]);
      }
    }
    // No duplicate sends anywhere, and no Drive document counted twice.
    const keys = submits.map((x) => `${x.url}|${x.text}`).filter((x) => !x.endsWith('|Next'));
    expect(new Set(keys).size).toBe(keys.length);
    const files = (await Promise.all(h.projects.map(async (pr) => (await h.repo.detail(pr.id))!.assignments.map((a) => a.artifact!.fileId)))).flat();
    expect(new Set(files).size).toBe(files.length);
  });
});
