/** Test the owner update helper using a fake local Git/npm pair, never Chrome or the network. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = resolve(import.meta.dirname, '../../scripts/update-local.sh');
const first = 'fixture-old.apps.googleusercontent.com';
const second = 'fixture-new.apps.googleusercontent.com';
const places: string[] = [];
afterEach(() => { for (const dir of places.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function run(manifest: string | Record<string, unknown>, override?: string, dirty = false) {
  const root = mkdtempSync(join(tmpdir(), 'bia-update-fixture-'));
  places.push(root);
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist/manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  writeFileSync(join(root, '.nvmrc'), process.versions.node.split('.')[0]!);
  writeFileSync(join(root, 'package.json'), '{"version":"0.1.0"}');
  // Record only simulated git fetch and npm build effects; the public fixture
  // ID is captured inside this temporary directory to compare byte-for-byte.
  writeFileSync(join(root, 'bin/git'), `#!/bin/bash
case "$1" in
rev-parse) if [ "$2" = "--show-toplevel" ]; then printf '%s\\n' "$FIXTURE_ROOT"; elif [ "$2" = "--abbrev-ref" ]; then echo main; else echo fixture-sha; fi ;;
status) if [ "$FIXTURE_DIRTY" = 1 ]; then echo ' M tracked.ts'; fi ;;
fetch) touch "$FIXTURE_ROOT/fetched" ;;
pull|switch) ;;
*) exit 7 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(root, 'bin/npm'), `#!/bin/bash
if [ "$1 $2" = "run build" ]; then printf '%s' "${'$'}{BIA_GOOGLE_CLIENT_ID:-}" > "$FIXTURE_ROOT/built"; fi
`, { mode: 0o755 });
  const env = { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH, FIXTURE_ROOT: root, FIXTURE_DIRTY: dirty ? '1' : '0' };
  delete (env as NodeJS.ProcessEnv).BIA_GOOGLE_CLIENT_ID;
  if (override !== undefined) (env as NodeJS.ProcessEnv).BIA_GOOGLE_CLIENT_ID = override;
  const r = spawnSync('bash', [script], { cwd: root, env, encoding: 'utf8' });
  return { status: r.status, output: r.stdout + r.stderr, fetched: existsSync(join(root, 'fetched')), built: existsSync(join(root, 'built')) ? readFileSync(join(root, 'built'), 'utf8') : undefined };
}

describe('same-folder update preserves authorized Chrome OAuth configuration', () => {
  it('reuses the installed public client ID without printing it', () => {
    const r = run({ oauth2: { client_id: first, scopes: [] } });
    expect(r.status).toBe(0);
    expect(r.fetched).toBe(true);
    expect(r.built).toBe(first);
    expect(r.output).not.toContain(first);
  });
  it('honors an explicit valid client override', () => {
    const r = run({ oauth2: { client_id: first } }, second);
    expect(r.status).toBe(0);
    expect(r.built).toBe(second);
    expect(r.output).not.toContain(second);
  });
  it('does not inject a Chrome client into a Web-client-only build', () => {
    const r = run({ name: 'Synthetic browser extension' });
    expect(r.status).toBe(0);
    expect(r.built).toBe('');
  });
  it.each([{ oauth2: {} }, { oauth2: { client_id: 'invalid' } }, '{broken-json'])('rejects a corrupt installed manifest before network or build', manifest => {
    const r = run(manifest);
    expect(r.status).toBe(1);
    expect(r.fetched).toBe(false);
    expect(r.built).toBeUndefined();
  });
  it('rejects malformed explicit configuration without leaking it', () => {
    const r = run({}, 'synthetic-invalid-value');
    expect(r.status).toBe(1);
    expect(r.fetched).toBe(false);
    expect(r.output).not.toContain('synthetic-invalid-value');
  });
  it('still refuses dirty tracked files before any update', () => {
    const r = run({ oauth2: { client_id: first } }, undefined, true);
    expect(r.status).toBe(1);
    expect(r.fetched).toBe(false);
    expect(r.built).toBeUndefined();
  });
});
