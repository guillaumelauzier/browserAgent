/**
 * The source this bundle was built from (#144), injected at build time by
 * vite.shared.ts. Tests and tools that do not run the build see "dev".
 */
export interface BuildInfo {
  version: string;
  /** Short git commit, or "unknown". */
  commit: string;
  /** ISO commit date, or ''. */
  commitDate: string;
  /** The working tree had uncommitted changes when it was built. */
  modified: boolean;
}

declare const __BIA_BUILD__: BuildInfo | undefined;

export const BUILD_INFO: BuildInfo =
  typeof __BIA_BUILD__ !== 'undefined' && __BIA_BUILD__ ? __BIA_BUILD__ : { version: 'dev', commit: 'dev', commitDate: '', modified: false };

/** "0.1.0 · 6b69b6dbf11e (modified)" */
export function buildLabel(b: BuildInfo = BUILD_INFO): string {
  return `${b.version} · ${b.commit.slice(0, 12)}${b.modified ? ' (modified)' : ''}`;
}
