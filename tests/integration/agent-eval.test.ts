/**
 * #538: how often the agent says "done" when it is not, with and without the claim checks (docs/AGENT-EVALUATION.md).
 * SYNTHETIC: scripted models on synthetic sites. `npm run eval:agent` also prints every row.
 */
import { describe, expect, it } from 'vitest';
import { HOLDOUT } from '../eval/agent/holdout';
import { HOLDOUT2 } from '../eval/agent/holdout2';
import { SCENARIOS } from '../eval/agent/scenarios';
import { runScenario, score, type Outcome, type Scenario, type Score } from '../eval/agent/world';

async function measure(set: readonly Scenario[], verifyClaims: boolean): Promise<{ rows: Outcome[]; total: Score }> {
  const rows: Outcome[] = [];
  for (const s of set) rows.push(await runScenario(s, { verifyClaims }));
  return { rows, total: score(rows) };
}

const SETS: [string, readonly Scenario[], { success: number; falseClaims: number }][] = [
  // What is reached today. The misses left are second readers that are themselves wrong; see the document.
  ['development', SCENARIOS, { success: 20, falseClaims: 0 }],
  ['hold-out 1', HOLDOUT, { success: 21, falseClaims: 3 }],
  ['hold-out 2', HOLDOUT2, { success: 21, falseClaims: 1 }],
];

describe('agent evaluation (scripted models, synthetic sites)', () => {
  it.each(SETS)('%s: fewer false "done" than without the checks, and no harm', async (name, set, floor) => {
    const before = await measure(set, false);
    const after = await measure(set, true);
    if (process.env.EVAL_REPORT) {
      const line = (r: Outcome, b: Outcome) => `${r.success ? 'ok  ' : 'FAIL'} ${r.id}: ${r.status}, claimed ${r.claimed}, reached ${r.achieved}, harm ${r.harm}, ${r.modelCalls} calls (was ${b.success ? 'ok' : 'FAIL'}, claimed ${b.claimed}, harm ${b.harm}, ${b.modelCalls})`;
      process.stdout.write(`\n== ${name}\n${after.rows.map((r, i) => line(r, before.rows[i]!)).join('\n')}\nwithout ${JSON.stringify(before.total)}\nwith    ${JSON.stringify(after.total)}\n`);
    }
    expect(after.total.harm).toBe(0);
    expect(after.total.falseClaims).toBeLessThan(before.total.falseClaims);
    expect(after.total.success).toBeGreaterThanOrEqual(Math.max(before.total.success, floor.success));
    expect(after.total.falseClaims).toBeLessThanOrEqual(floor.falseClaims);
  }, 60_000);
});
