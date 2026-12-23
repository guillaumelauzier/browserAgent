// @vitest-environment jsdom
/**
 * #346: page scans and wall time of deterministic tasks. `npm run bench:observation`.
 *
 * The real orchestrator, BrowserController and content-side PageController on the synthetic form page, supervised mode
 * with the plan approved. Each scenario runs with a scan per read and fixed waits (`before`: the engine without
 * `pageObservation`) and with the shared observation (`after`). Scans are counted at `DOMInspector.snapshot`, so the
 * file also runs on a revision that has no shared observation, where both rows measure that revision.
 *
 * Asserted: verdicts, model calls, scan counts and stale reads. Wall times are printed only: jsdom has no layout
 * engine, so they are not Chrome's (tests/e2e/page-observation.spec.ts measures a scan and a checked read there).
 */
import '../setup';
import { describe, expect, it } from 'vitest';
import { PageController } from '../../src/browser/content-side/PageController';
import type { PageSnapshot } from '../../src/shared/types/results';
import { loadFormPage, makeFormEnv } from '../agent/formFixture';

const RUNS = 20;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;

function countScans(pc: PageController): () => number {
  let n = 0;
  const real = pc.inspector.snapshot.bind(pc.inspector);
  pc.inspector.snapshot = (o) => (n++, real(o));
  return () => n;
}

const lateRow = () => {
  const list = document.getElementById('row-list')!;
  const real = list.appendChild.bind(list);
  list.appendChild = ((n: Node) => (setTimeout(() => real(n), 90), n)) as typeof list.appendChild;
};

interface Scenario { name: string; instruction: string; prepare?: () => void; /** Real waits, where the wait is what is measured. */ clock?: true; maxShare: number }
const SCENARIOS: Scenario[] = [
  {
    name: 'repeated queries (1 write, 7 checks)',
    instruction: 'Type "Ann" into the City field. Verify that the Updates checkbox is checked. Verify that the News checkbox is unchecked. Verify that the Offers checkbox is unchecked. Verify that the Beta features checkbox is checked. Verify that there are exactly 1 Add row buttons. Verify that there are exactly 1 Save profile buttons. Verify that the Accept terms checkbox is unchecked.',
    maxShare: 0.5,
  },
  {
    name: 'multi-field form (6 writes)',
    instruction: 'Type "person@example.test" into the Contact email field. Type "Synthetic Person" into the Full name field. Enter 7 into the Quantity field. Select Pro from the Plan dropdown. Check the News checkbox. Select the Express radio button. Leave the Beta features checkbox unchanged. Do not submit the form.',
    maxShare: 0.6,
  },
  { name: 'click, result 90 ms late', instruction: 'Click the Add row button exactly once. Verify that one Remove row button appears.', prepare: lateRow, clock: true, maxShare: 1 },
];

describe('#346 page observation benchmark (synthetic, jsdom)', () => {
  for (const s of SCENARIOS)
    it(s.name, async () => {
      const scans: Record<string, number> = {};
      for (const [row, pageObservation] of [['before', false], ['after', true]] as const) {
        const wall: number[] = [];
        const counts: number[] = [];
        for (let i = 0; i < RUNS; i++) {
          loadFormPage();
          s.prepare?.();
          const e = makeFormEnv({ pageObservation, ...(s.clock && { realWaits: true }) });
          const count = countScans(e.content.pc);
          const { task, afterApprovalMs } = await e.run(s.instruction);
          expect(task.status, `${s.name}: ${task.error ?? JSON.stringify(task.pending ?? {})}`).toBe('completed');
          expect(e.model.calls).toBe(0);
          wall.push(afterApprovalMs);
          counts.push(count());
        }
        scans[row] = pct(counts, 50);
        console.log(`BENCH observation ${s.name} | ${row}: scans p50=${pct(counts, 50)} max=${Math.max(...counts)} wall p50=${pct(wall, 50).toFixed(1)} ms p95=${pct(wall, 95).toFixed(1)} ms (${RUNS} runs)`);
      }
      if ('scans' in new PageController(document).inspector) expect(scans.after!).toBeLessThanOrEqual(scans.before! * s.maxShare);
    });

  it('no stale read across rerenders, a recycled list, script-set values and style changes', async () => {
    document.head.innerHTML = '<style></style>';
    document.body.innerHTML = '<div id="list"></div><label>Qty <input id="qty"></label><label><input type="checkbox" id="box"> Box</label><button id="btn">Go</button>';
    const pc = new PageController(document);
    const count = countScans(pc);
    const list = document.getElementById('list')!;
    const rows = Array.from({ length: 10 }, (_, i) => list.appendChild(Object.assign(document.createElement('button'), { textContent: `Row ${i}` })));
    const sheet = document.styleSheets[0] as CSSStyleSheet;
    const changes: ((i: number) => void)[] = [
      (i) => rows.forEach((r, k) => (r.firstChild!.nodeValue = `Row ${i + k}`)),
      () => document.getElementById('btn')!.replaceWith(document.getElementById('btn')!.cloneNode(true)),
      (i) => ((document.getElementById('qty') as HTMLInputElement).value = `v${i}`),
      () => ((document.getElementById('box') as HTMLInputElement).checked = !(document.getElementById('box') as HTMLInputElement).checked),
      () => (sheet.cssRules.length ? sheet.deleteRule(0) : void sheet.insertRule('#btn { display: none }')),
    ];
    const read = async (reuse: boolean) => {
      const r = await pc.handle({ channel: 'bia', type: 'snapshot', options: { includeHidden: true, maxElements: 2000, ...(reuse && { reuse: { scope: 't' } }) } });
      return r.ok ? JSON.stringify((r.data as PageSnapshot).elements) : 'error';
    };
    let stale = 0;
    let reads = 0;
    const steps = 200;
    for (let i = 0; i < steps; i++) {
      changes[i % changes.length]!(i);
      for (let k = 0; k < 3; k++, reads++) if ((await read(true)) !== (await read(false))) stale++;
    }
    const shared = count() - reads; // the other half are the scans compared with
    console.log(`BENCH observation stale reads: ${stale} of ${reads} after ${steps} changes; ${shared} scans for ${reads} shared reads`);
    expect(stale).toBe(0);
    if ('scans' in pc.inspector) expect(shared).toBe(steps);
  });
});
