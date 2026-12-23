/**
 * #338: Node part of the five-workload baseline (`npm run bench:workloads` runs both parts and merges them).
 * SYNTHETIC: in-memory stores, a scripted model and a fake site. Cold is the first run of freshly evaluated product
 * modules over empty stores; warm runs follow discarded warm-up runs of the same modules.
 */
import { writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { FIXTURE_VERSION, SEED } from './workloadFixtures';
import { resultRow, type ResultRow, type RowInput, type Sample } from './workloadStats';

type Name = Exclude<keyof typeof import('./workloadNode'), 'APPROVAL_MS'>;
const rows: ResultRow[] = [];

async function measure(name: Name, runs: { cold: number; warmUp: number; warm: number }, row: Omit<RowInput, 'phase' | 'runtime' | 'samples'>) {
  const cold: Sample[] = [];
  for (let i = 0; i < runs.cold; i++) {
    vi.resetModules();
    cold.push(await (await import('./workloadNode'))[name]());
  }
  const mod = await import('./workloadNode');
  for (let i = 0; i < runs.warmUp; i++) await mod[name]();
  const warm: Sample[] = [];
  for (let i = 0; i < runs.warm; i++) warm.push(await mod[name]());
  const { targetP95Ms, ...rest } = row;
  rows.push(resultRow({ ...rest, phase: 'cold', runtime: 'node', samples: cold }), resultRow({ ...rest, phase: 'warm', runtime: 'node', samples: warm, ...(targetP95Ms !== undefined && { targetP95Ms }) }));
  // Recorded either way: `bench-workloads.mjs` fails after writing the file when a result is wrong.
  console.log(`BENCH ${JSON.stringify(rows.slice(-2))}`);
  return [...cold, ...warm];
}

afterAll(() => {
  if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify({ fixtures: { seed: SEED, version: FIXTURE_VERSION }, rows }));
});

describe('#338 workloads without a browser', () => {
  it('1,000 contacts: CSV to a checked table, no model call', async () => {
    const samples = await measure('importTable', { cold: 5, warmUp: 3, warm: 20 }, { workload: 'import-1000-table', unit: 'rows', targetP95Ms: 5_000 });
    expect(samples).toHaveLength(25);
  });

  it('1,000 contacts: worksheet to the CRM review queue, no model call', async () => {
    const samples = await measure('importCrm', { cold: 5, warmUp: 3, warm: 20 }, { workload: 'import-1000-crm', unit: 'rows', targetP95Ms: 5_000 });
    expect(samples).toHaveLength(25);
  });

  it('100 employer pages: a table job with a scripted model', async () => {
    const samples = await measure('employerPages', { cold: 3, warmUp: 1, warm: 5 }, {
      workload: 'employers-100', unit: 'pages',
      unmeasured: {
        networkMs: 'pages are served by an in-memory site, so there is no network to wait for',
        overlapMs: 'needs a network wait',
        modelMs: 'the scripted model answers at once; real model time needs a real model',
      },
    });
    expect(samples).toHaveLength(8);
  });
});
