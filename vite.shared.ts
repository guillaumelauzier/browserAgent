import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { computeBuildInfo, gitRunner } from './scripts/build-info.mjs';

export const root = resolve(import.meta.dirname);
export const outDirFor = (mode: string) => resolve(root, mode === 'e2e' ? 'dist-e2e' : 'dist');
export const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string };

/**
 * Build identity embedded as `__BIA_BUILD_INFO__` (read through
 * src/shared/buildInfo.ts). The date comes from SOURCE_DATE_EPOCH or the
 * commit, never the clock, so the build stays reproducible.
 */
export const currentBuildInfo = () => computeBuildInfo({ version: pkg.version, git: gitRunner(root), env: process.env }) as { version: string; commit: string; dirty: boolean };
export const buildInfoDefine = () => ({
  __BIA_BUILD_INFO__: JSON.stringify(currentBuildInfo()),
});
