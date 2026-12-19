import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export const root = resolve(import.meta.dirname);
export const outDirFor = (mode: string) => resolve(root, mode === 'e2e' ? 'dist-e2e' : 'dist');
export const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string };

/**
 * Which source this bundle was built from (#144): the owner must be able to
 * see that Chrome runs the bundle they just built. Only git facts, so a
 * clean build stays reproducible (no wall-clock time): short commit, its
 * commit date, and whether the working tree had uncommitted changes.
 * BIA_BUILD_COMMIT overrides the commit (e.g. a source archive without git).
 */
function gitOut(args: string[]): string {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
}
export const buildInfo = {
  version: pkg.version,
  commit: process.env.BIA_BUILD_COMMIT || gitOut(['rev-parse', '--short=12', 'HEAD']) || 'unknown',
  commitDate: gitOut(['log', '-1', '--format=%cI']),
  modified: gitOut(['status', '--porcelain', '--untracked-files=no']) !== '',
};
export const buildDefine = { __BIA_BUILD__: JSON.stringify(buildInfo) };
