/**
 * Near-zero local model calls for dispatch and monitoring (#174 owner target).
 *
 * The research loop distributes the coordinator's prompts, watches the
 * provider pages, checks Drive and schedules work with deterministic code
 * only. This test walks the RUNTIME import graph (type-only imports are
 * erased by TypeScript and excluded) from every research-loop module, the
 * shared scheduler and leases, the provider adapters and the content-side chat
 * page, and fails if any of them can load the model pipeline: the local or
 * OpenAI-compatible providers, the agent LLM client, the agent orchestrator, or
 * the M6 API research adapter (which calls provider APIs by design).
 *
 * The runtime counterpart (no fetch during the durability runs and the
 * engine benchmark) is in tests/integration/research-loop-mv3-durability.test.ts
 * and tests/perf/research-multiproject.perf.test.ts.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');
const ts = (dir: string) => readdirSync(join(ROOT, dir)).filter((f) => f.endsWith('.ts')).map((f) => join(dir, f));

const ENTRIES = [
  ...ts('src/research/loop'),
  'src/research/orchestration/scheduler.ts',
  'src/research/orchestration/leases.ts',
  'src/research/orchestration/deliveryReceipt.ts',
  'src/research/orchestration/registerGate.ts',
  'src/research/orchestration/assignmentProtocol.ts',
  ...ts('src/research/orchestration/adapters'),
  'src/browser/content-side/chat/ChatPage.ts',
];

const FORBIDDEN = [/^src\/agent\/providers\//, /^src\/agent\/llm\.ts$/, /^src\/agent\/orchestrator\//, /^src\/research\/adapters\/ApiAdapter\.ts$/];
/**
 * Files under a forbidden folder that are not model clients. Google integration
 * call metrics (#216) live in src/agent/providers but only count Drive, Sheets
 * and OAuth calls; the walker still follows their imports, so a model client
 * reached through them is still reported.
 */
const NOT_MODEL_CLIENTS = new Set(['src/agent/providers/integrationCallMetrics.ts']);

/** Value imports, re-exports and dynamic imports; `import type` / `export type` are erased at build time. */
const IMPORT = /(?:^|[\s;])(?:import|export)\s+(?!type\s)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function resolveSpec(from: string, spec: string): string | undefined {
  let base: string;
  if (spec.startsWith('@/')) base = join(ROOT, 'src', spec.slice(2));
  else if (spec.startsWith('.')) base = resolve(dirname(join(ROOT, from)), spec);
  else return undefined; // packages (react, tesseract…) are not model clients of this repository
  for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) if (existsSync(c) && statSync(c).isFile()) return relative(ROOT, c).split('\\').join('/');
  return undefined;
}

function closure(entries: string[]): Map<string, string> {
  const parent = new Map<string, string>(entries.map((e) => [e, '']));
  const queue = [...entries];
  while (queue.length) {
    const f = queue.pop()!;
    const src = readFileSync(join(ROOT, f), 'utf8');
    for (const m of src.matchAll(IMPORT)) {
      const r = resolveSpec(f, (m[1] ?? m[2])!);
      if (r && !parent.has(r)) {
        parent.set(r, f);
        queue.push(r);
      }
    }
  }
  return parent;
}

describe('dispatch and monitoring load no model client (static, runtime imports)', () => {
  it('no research-loop, scheduler, lease, adapter or chat-page module can reach a model provider', () => {
    const graph = closure(ENTRIES);
    expect(graph.size).toBeGreaterThan(ENTRIES.length);
    const bad = [...graph.keys()].filter((f) => !NOT_MODEL_CLIENTS.has(f) && FORBIDDEN.some((re) => re.test(f)));
    const path = (f: string) => {
      const out = [f];
      while (graph.get(out[0]!)) out.unshift(graph.get(out[0]!)!);
      return out.join(' → ');
    };
    expect(bad.map(path)).toEqual([]);
  });

  it('the walker does see model modules where they are used (guards against a walker that finds nothing)', () => {
    const graph = closure(['src/agent/providers/providerFactory.ts']);
    expect([...graph.keys()].some((f) => /^src\/agent\/providers\/localProviders\.ts$/.test(f))).toBe(true);
  });
});
