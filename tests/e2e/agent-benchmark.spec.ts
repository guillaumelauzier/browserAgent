import { appendFileSync } from 'node:fs';
import { expect, FIXTURE, test } from './fixtures';
import { html, SCENARIOS, SIDE_PAGES, type Api, type Scenario } from './agent-benchmark/scenarios';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot } from '../../src/shared/types/results';

/**
 * Browser agent benchmark on synthetic websites (docs/AGENT-BENCHMARK.md): every action goes through the real
 * extension, and the page's own record decides whether the extension's claim is true. No model and no live site.
 * Set BIA_AGENT_BENCH_OUT to a file name to keep each result as a line of JSON.
 */
type Verdict = 'right' | 'false success' | 'wrong effect' | 'missed' | 'not proven' | 'bad report';
interface Row { id: string; site: string; skill: string; want: string; verdict: Verdict; detail: string; ms: number }

function judge(s: Scenario, r: ActionResult, log: string[], also: string | undefined): [Verdict, string] {
  const claim = r.success && r.verification.status === 'verified';
  const said = r.error ? `${r.error.code}: ${r.error.message}` : `${r.verification.status}: ${r.verification.evidence.join('; ')}`;
  const effect = s.effect ?? [];
  if (log.some((x) => !effect.includes(x)) || log.length > effect.length) return ['wrong effect', `the page recorded ${log.join(', ')}; ${said}`];
  if (s.want === 'done') {
    if (!r.success) return ['missed', said];
    if (log.join() !== effect.join()) return [claim ? 'false success' : 'missed', `the page recorded nothing; ${said}`];
    if (also) return ['bad report', `${also}; ${said}`];
    return claim ? ['right', said] : ['not proven', said];
  }
  if (claim || (s.want === 'refuse' && r.success)) return ['false success', said];
  return also ? ['bad report', `${also}; ${said}`] : ['right', said];
}

const SITES = [...new Set(SCENARIOS.map((s) => s.site))];

for (const site of SITES) {
  test(`the agent does what it says, and says what it does: ${site}`, async ({ context, exec, send, openFixture, panel }) => {
    const byPath = new Map(SCENARIOS.map((s) => [`/bench/${s.id}`, s]));
    await context.route(`${FIXTURE}/bench/**`, (route) => {
      const path = new URL(route.request().url()).pathname;
      const side = SIDE_PAGES[path];
      const s = byPath.get(path);
      if (side?.abort) return route.abort('connectionrefused');
      if (side?.location) return route.fulfill({ status: side.status ?? 302, headers: { location: side.location } });
      return route.fulfill({ status: side?.status ?? (s ? 200 : 404), contentType: 'text/html; charset=utf-8', body: html(side?.body ?? s?.body ?? '') });
    });
    /** The owner's part: an action that needs approval gets it, as from the panel. */
    const act = async (action: BrowserAction): Promise<ActionResult> => {
      let over = false;
      const result = exec(action).finally(() => (over = true));
      while (!over) {
        const waiting = await send<{ id: string }[]>({ type: 'getPendingApprovals' });
        if (waiting.ok) for (const w of waiting.data) await send({ type: 'resolveApproval', id: w.id, approved: true });
        await Promise.race([result.catch(() => undefined), panel.waitForTimeout(150)]);
      }
      return result;
    };

    const rows: Row[] = [];
    for (const s of SCENARIOS.filter((x) => x.site === site)) {
      const { page, tabId } = await openFixture(`/bench/${s.id}`);
      const api: Api = {
        page, tabId, base: FIXTURE, act,
        click: (target) => act({ type: 'click', tabId, target }),
        type: (target, text) => act({ type: 'type', tabId, target, text }),
        read: async () => (await exec({ type: 'snapshot', tabId })).result as PageSnapshot,
      };
      const at = Date.now();
      const result = await s.run(api);
      const ms = Date.now() - at;
      await page.waitForTimeout(200); // a late effect counts too
      const log = (await page.evaluate('window.log ?? []').catch(() => [])) as string[];
      const [verdict, detail] = judge(s, result, log, await s.also?.(api, result));
      rows.push({ id: s.id, site: s.site, skill: s.skill, want: s.want, verdict, detail, ms });
      for (const p of context.pages()) if (p !== panel) await p.close();
    }

    const wrong = rows.filter((r) => r.verdict !== 'right').map((r) => `${r.id}: ${r.verdict}: ${r.detail}`);
    console.log(`${site}: ${rows.length - wrong.length} of ${rows.length} right, ${rows.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(rows.length / 2)]} ms median`);
    if (process.env.BIA_AGENT_BENCH_OUT) appendFileSync(process.env.BIA_AGENT_BENCH_OUT, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
    const gaps = SCENARIOS.filter((s) => s.gap && rows.some((r) => r.id === s.id));
    expect(wrong.filter((w) => !gaps.some((g) => w.startsWith(`${g.id}: `)))).toEqual([]);
    // A gap that is closed has to lose its note, so the list stays true.
    expect(gaps.filter((g) => rows.find((r) => r.id === g.id)!.verdict === 'right').map((g) => g.id)).toEqual([]);
  });
}
