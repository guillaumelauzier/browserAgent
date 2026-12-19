// Build identity (Session 03 release readiness; part of #46, #76): the
// version, commit and date a build embeds, so Settings (and any diagnostics
// page, through src/shared/buildInfo.ts) can show which implementation runs.
//
// Reproducible by construction: the date is SOURCE_DATE_EPOCH when set, else
// the commit timestamp (`git log -1 --format=%ct`), never the wall clock. The
// same commit and tree therefore always embed the same values. Without git
// (for example a build from a source zip) commit and date are "unknown".
// Nothing here is private: a commit SHA and its timestamp are public in the
// repository.
import { spawnSync } from 'node:child_process';

/**
 * @typedef {{ version: string, commit: string, dirty: boolean, buildDate: string, dateSource: 'source-date-epoch' | 'commit' | 'unknown' }} BuildInfo
 * @typedef {(args: string[]) => string | undefined} GitRunner returns trimmed stdout, or undefined when git fails or is missing
 */

/** Runs git read-only in `cwd`. @param {string} cwd @returns {GitRunner} */
export function gitRunner(cwd) {
  return (args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return r.status === 0 && typeof r.stdout === 'string' ? r.stdout.trim() : undefined;
  };
}

/** Seconds since the epoch to an ISO 8601 UTC string, or undefined. @param {string | undefined} s */
export function epochToIso(s) {
  if (!s || !/^\d{1,12}$/.test(s.trim())) return undefined;
  const d = new Date(Number(s.trim()) * 1000);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString().replace(/\.000Z$/, 'Z');
}

/**
 * Computes the build identity.
 * @param {{ version: string, git: GitRunner, env?: Record<string, string | undefined> }} o
 * @returns {BuildInfo}
 */
export function computeBuildInfo({ version, git, env = {} }) {
  const sha = git(['rev-parse', 'HEAD']);
  const commit = sha && /^[0-9a-f]{40}$/.test(sha) ? sha : 'unknown';
  // Same rule as scripts/package-extension.mjs: tracked files only.
  const status = commit === 'unknown' ? undefined : git(['status', '--porcelain', '--untracked-files=no']);
  const dirty = status !== undefined && status !== '';
  const fromEnv = epochToIso(env.SOURCE_DATE_EPOCH);
  const fromCommit = fromEnv || commit === 'unknown' ? undefined : epochToIso(git(['log', '-1', '--format=%ct']));
  const buildDate = fromEnv ?? fromCommit ?? 'unknown';
  const dateSource = fromEnv ? 'source-date-epoch' : fromCommit ? 'commit' : 'unknown';
  return { version, commit, dirty, buildDate, dateSource };
}
