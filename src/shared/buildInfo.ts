/**
 * Build identity: application version, commit and build date, injected at
 * build time by Vite (`__BIA_BUILD_INFO__`, computed in scripts/build-info.mjs
 * from package.json and git). Lets the owner confirm which build is running
 * (Settings → About this build) and lets other pages, such as diagnostics,
 * show the same values. Nothing here is private: a commit SHA is public.
 *
 * Outside a Vite build (unit tests, a type-check) the values are "unknown".
 */

export interface BuildInfo {
  /** package.json version the bundle was built from. */
  version: string;
  /** Full 40-character commit SHA, or "unknown" when built without git. */
  commit: string;
  /** The tree had uncommitted changes to tracked files at build time. */
  dirty: boolean;
  /** ISO 8601 UTC (SOURCE_DATE_EPOCH, else the commit time; never the build machine's clock), or "unknown". */
  buildDate: string;
  dateSource: 'source-date-epoch' | 'commit' | 'unknown';
}

declare const __BIA_BUILD_INFO__: unknown;

export const UNKNOWN_BUILD: BuildInfo = Object.freeze({ version: 'unknown', commit: 'unknown', dirty: false, buildDate: 'unknown', dateSource: 'unknown' });

const str = (v: unknown, ok: (s: string) => boolean) => (typeof v === 'string' && ok(v) ? v : 'unknown');

/** Validates an injected value; anything malformed becomes "unknown" rather than wrong. */
export function normalizeBuildInfo(raw: unknown): BuildInfo {
  if (!raw || typeof raw !== 'object') return UNKNOWN_BUILD;
  const r = raw as Record<string, unknown>;
  const commit = str(r.commit, (s) => /^[0-9a-f]{40}$/.test(s));
  const buildDate = str(r.buildDate, (s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(s));
  const dateSource = buildDate === 'unknown' ? 'unknown' : r.dateSource === 'source-date-epoch' ? 'source-date-epoch' : 'commit';
  return {
    version: str(r.version, (s) => /^\d+\.\d+\.\d+$/.test(s)),
    commit,
    dirty: commit !== 'unknown' && r.dirty === true,
    buildDate,
    dateSource,
  };
}

/** The identity of the running bundle. */
export const buildInfo: BuildInfo = normalizeBuildInfo(typeof __BIA_BUILD_INFO__ === 'undefined' ? undefined : __BIA_BUILD_INFO__);

/** Short commit for display: 7 hex characters plus "-dirty" when the tree had uncommitted changes. */
export function shortCommit(b: BuildInfo = buildInfo): string {
  return b.commit === 'unknown' ? 'unknown' : `${b.commit.slice(0, 7)}${b.dirty ? '-dirty' : ''}`;
}

/** The installed extension's manifest version, or undefined outside an extension context. */
export function extensionVersion(): string | undefined {
  try {
    const v = (globalThis as { chrome?: typeof chrome }).chrome?.runtime?.getManifest?.().version;
    return typeof v === 'string' ? v : undefined;
  } catch {
    return undefined;
  }
}

/** One line for bug reports and diagnostics, e.g. "0.1.0 (abc1234, 2026-12-19T10:00:00Z)". */
export function buildSummary(b: BuildInfo = buildInfo, manifestVersion: string | undefined = extensionVersion()): string {
  const v = manifestVersion && manifestVersion !== b.version ? `${manifestVersion} (bundle ${b.version})` : (manifestVersion ?? b.version);
  return `${v} (${shortCommit(b)}, ${b.buildDate})`;
}

/** The running build, as recorded on tasks (`TaskRecord.build`) and in content-script pings (#144). */
export const BUILD_INFO: BuildInfo = buildInfo;

/** "Build 0.1.0 · abc1234" (with "-dirty" when built from uncommitted changes). */
export function buildLabel(b: BuildInfo = buildInfo): string {
  return `Build ${b.version} · ${shortCommit(b)}`;
}
