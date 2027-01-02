#!/usr/bin/env node
// Prints the E2E spec files of one CI shard (#414):
//
//   node scripts/e2e-shard.mjs <shard>/<shards>      e.g. 2/4
//
// Playwright's own --shard keeps files in alphabetical order, so neighbouring slow files
// land in one shard. This deals the files out by duration instead, slowest first, each to
// the shard with the least work so far. Every file is always in exactly one shard: the
// durations below only affect the balance, so an outdated or missing entry skips nothing.
//
// Exit codes: 0 printed; 1 usage error.
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Seconds on a GitHub runner, from the log of a run on main (2026-12-23). Only files well above DEFAULT need an entry. */
const SECONDS = {
  'qa-visual': 212, 'qa-certify-loop': 160, proof: 50, 'research-pool-wave': 169, 'qa-runtime': 86, 'qa-journeys': 83, 'qa-journey-canvas': 27, 'qa-journey-quick': 9, 'qa-journey-probe': 17, 'qa-picture-time': 21, 'research-loop': 66, data: 60,
  workflows: 55, 'research-loop-confirmation': 44, 'session-tabs-prefs': 43, 'qa-a11y': 38, 'capability-runs': 33,
  'agent-benchmark': 50, 'qa-benchmark': 32, delegation: 31, 'browser-control': 30,
};
const DEFAULT = 8;

/** The files Playwright runs: its default testMatch, below testDir. */
export function specFiles(root = resolve(import.meta.dirname, '..')) {
  return readdirSync(join(root, 'tests/e2e'), { recursive: true })
    .map((f) => `tests/e2e/${String(f).replaceAll('\\', '/')}`)
    .filter((f) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(f));
}

const seconds = (file) => SECONDS[/([^/]+)\.(?:spec|test)\./.exec(file)?.[1] ?? ''] ?? DEFAULT;

/** Splits `files` into `count` lists; the same input gives the same lists on every runner. */
export function shards(files, count) {
  const out = Array.from({ length: count }, () => ({ total: 0, files: [] }));
  const slowestFirst = [...files].sort((a, b) => seconds(b) - seconds(a) || (a < b ? -1 : 1));
  for (const f of slowestFirst) {
    const least = out.reduce((m, s) => (s.total < m.total ? s : m));
    least.total += seconds(f);
    least.files.push(f);
  }
  return out.map((s) => s.files.sort());
}

/** The files of shard "i/n". Throws on anything else, and when a shard would be empty: Playwright would then run every file. */
export function shardFiles(arg, files = specFiles()) {
  const [, i, n] = (/^([1-9]\d*)\/([1-9]\d*)$/.exec(arg ?? '') ?? []).map(Number);
  if (!i || i > n) throw new Error('usage: node scripts/e2e-shard.mjs <shard>/<shards>, e.g. 2/4');
  if (n > files.length) throw new Error(`${n} shards for ${files.length} files`);
  return shards(files, n)[i - 1];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    console.log(shardFiles(process.argv[2]).join(' '));
  } catch (e) {
    console.error(`e2e-shard: ${e.message}`);
    process.exitCode = 1;
  }
}
