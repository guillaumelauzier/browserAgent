/**
 * Build identity (part of #46, #76): reproducible version, commit and date
 * embedded at build time and shown in Settings → About this build; manifest
 * version consistency. Synthetic SHAs only.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeBuildInfo, epochToIso, type GitRunner } from '../../scripts/build-info.mjs';
import { versionProblems } from '../../scripts/manifest-audit.mjs';
import { buildInfo, buildSummary, extensionVersion, normalizeBuildInfo, shortCommit, UNKNOWN_BUILD } from '../../src/shared/buildInfo';
import { BuildInfoCard } from '../../src/ui/components/BuildInfoCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHA = '0000000000000000000000000000000000abcdef';
const COMMIT_EPOCH = '1766138400'; // 2025-12-19T10:00:00Z

/** A fake git: answers from a table, `undefined` for anything else (git missing or failing). */
const fakeGit = (answers: Record<string, string | undefined>): GitRunner & { calls: string[][] } => {
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    return answers[args.join(' ')];
  };
  return Object.assign(run, { calls });
};
const cleanRepo = () => fakeGit({ 'rev-parse HEAD': SHA, 'status --porcelain --untracked-files=no': '', 'log -1 --format=%ct': COMMIT_EPOCH });

describe('computeBuildInfo (build time)', () => {
  it('uses the commit timestamp, never the clock, so two builds of one commit embed the same values', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
      const a = computeBuildInfo({ version: '0.1.0', git: cleanRepo(), env: {} });
      vi.setSystemTime(new Date('2030-06-15T12:34:56Z'));
      const b = computeBuildInfo({ version: '0.1.0', git: cleanRepo(), env: {} });
      expect(a).toEqual({ version: '0.1.0', commit: SHA, dirty: false, buildDate: '2025-12-19T10:00:00Z', dateSource: 'commit' });
      expect(b).toEqual(a);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prefers SOURCE_DATE_EPOCH over the commit time', () => {
    const git = cleanRepo();
    const info = computeBuildInfo({ version: '0.1.0', git, env: { SOURCE_DATE_EPOCH: '0' } });
    expect(info.buildDate).toBe('1970-01-01T00:00:00Z');
    expect(info.dateSource).toBe('source-date-epoch');
    expect(git.calls.map((c) => c.join(' '))).not.toContain('log -1 --format=%ct');
  });

  it('flags uncommitted changes to tracked files as dirty', () => {
    const git = fakeGit({ 'rev-parse HEAD': SHA, 'status --porcelain --untracked-files=no': ' M src/example.ts', 'log -1 --format=%ct': COMMIT_EPOCH });
    expect(computeBuildInfo({ version: '0.1.0', git }).dirty).toBe(true);
  });

  it('falls back to "unknown" without git (a build from a source zip)', () => {
    expect(computeBuildInfo({ version: '0.1.0', git: fakeGit({}) })).toEqual({ version: '0.1.0', commit: 'unknown', dirty: false, buildDate: 'unknown', dateSource: 'unknown' });
    // SOURCE_DATE_EPOCH still dates a git-less build.
    expect(computeBuildInfo({ version: '0.1.0', git: fakeGit({}), env: { SOURCE_DATE_EPOCH: COMMIT_EPOCH } }).buildDate).toBe('2025-12-19T10:00:00Z');
    // A malformed SHA or epoch is not trusted.
    expect(computeBuildInfo({ version: '0.1.0', git: fakeGit({ 'rev-parse HEAD': 'not-a-sha' }), env: { SOURCE_DATE_EPOCH: 'yesterday' } }).commit).toBe('unknown');
    expect(epochToIso('yesterday')).toBeUndefined();
    expect(epochToIso(undefined)).toBeUndefined();
  });
});

describe('src/shared/buildInfo (runtime)', () => {
  it('is "unknown" outside a Vite build and validates injected values', () => {
    expect(buildInfo).toEqual(UNKNOWN_BUILD);
    expect(normalizeBuildInfo({ version: '0.1.0', commit: SHA, dirty: true, buildDate: '2025-12-19T10:00:00Z', dateSource: 'commit' })).toEqual({ version: '0.1.0', commit: SHA, dirty: true, buildDate: '2025-12-19T10:00:00Z', dateSource: 'commit' });
    expect(normalizeBuildInfo({ version: '<b>1</b>', commit: 'abc', dirty: true, buildDate: 'Tuesday' })).toEqual(UNKNOWN_BUILD);
    expect(normalizeBuildInfo('0.1.0')).toEqual(UNKNOWN_BUILD);
  });

  it('formats a short commit with -dirty and a one-line summary', () => {
    const info = normalizeBuildInfo({ version: '0.1.0', commit: SHA, dirty: false, buildDate: '2025-12-19T10:00:00Z', dateSource: 'commit' });
    expect(shortCommit(info)).toBe('0000000');
    expect(shortCommit({ ...info, dirty: true })).toBe('0000000-dirty');
    expect(shortCommit(UNKNOWN_BUILD)).toBe('unknown');
    expect(buildSummary(info, '0.1.0')).toBe('0.1.0 (0000000, 2025-12-19T10:00:00Z)');
    expect(buildSummary(info, '0.2.0')).toBe('0.2.0 (bundle 0.1.0) (0000000, 2025-12-19T10:00:00Z)');
  });

  it('reads the manifest version through chrome.runtime.getManifest', () => {
    const g = globalThis as { chrome?: unknown };
    const saved = g.chrome;
    g.chrome = { runtime: { getManifest: () => ({ version: '0.1.0' }) } };
    expect(extensionVersion()).toBe('0.1.0');
    g.chrome = undefined;
    expect(extensionVersion()).toBeUndefined();
    g.chrome = saved;
  });
});

describe('Settings → About this build', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('shows the version, short commit (full SHA in the tooltip, copyable) and build date', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const info = normalizeBuildInfo({ version: '0.1.0', commit: SHA, dirty: true, buildDate: '2025-12-19T10:00:00Z', dateSource: 'commit' });
    act(() => root.render(<BuildInfoCard info={info} manifestVersion="0.1.0" />));
    const q = (id: string) => host.querySelector(`[data-testid="${id}"]`)!;
    expect(q('build-version').textContent).toBe('0.1.0');
    expect(q('build-commit').textContent).toBe('0000000-dirty');
    expect(q('build-commit').getAttribute('title')).toBe(`Full commit: ${SHA}`);
    expect(q('build-date').textContent).toBe('2025-12-19T10:00:00Z');
    expect(host.textContent).toContain('Built with uncommitted changes');
    await act(async () => (host.querySelector('button[aria-label="Copy full commit"]') as HTMLButtonElement).click());
    expect(writeText).toHaveBeenCalledWith(SHA);
  });

  it('says "unknown" for a build without git and offers no copy button', () => {
    act(() => root.render(<BuildInfoCard info={UNKNOWN_BUILD} manifestVersion="0.1.0" />));
    expect(host.querySelector('[data-testid="build-commit"]')!.textContent).toBe('unknown');
    expect(host.querySelector('[data-testid="build-date"]')!.textContent).toBe('unknown');
    expect(host.querySelector('button[aria-label="Copy full commit"]')).toBeNull();
  });
});

describe('version identification', () => {
  const repo = resolve(import.meta.dirname, '../..');
  const pkg = JSON.parse(readFileSync(resolve(repo, 'package.json'), 'utf8')) as { version: string };
  const source = JSON.parse(readFileSync(resolve(repo, 'extension/manifest.json'), 'utf8')) as Record<string, unknown>;

  it('the source manifest is the 0.0.0 placeholder or package.json; the build injects package.json', () => {
    expect(versionProblems(source, pkg.version)).toEqual([]);
    expect(versionProblems(source, pkg.version, { ...source, version: pkg.version })).toEqual([]);
    expect(readFileSync(resolve(repo, 'vite.config.ts'), 'utf8')).toContain('manifest.version = pkg.version');
  });

  it('fails on a built manifest whose version differs from package.json, or a stray source version', () => {
    expect(versionProblems(source, '0.1.0', { version: '0.0.0' })).toEqual(['built manifest version "0.0.0" differs from package.json "0.1.0" (stale or modified build?)']);
    expect(versionProblems({ version: '0.0.9' }, '0.1.0')).toEqual(['extension/manifest.json version "0.0.9" must be the 0.0.0 placeholder or equal package.json "0.1.0"']);
  });
});
