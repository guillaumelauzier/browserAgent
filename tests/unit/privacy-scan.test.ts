/**
 * Privacy release gate (#47): the scanner finds synthetic canary leaks without
 * printing them, passes clean fixtures and honours only narrow, reviewed
 * exceptions. Canaries are assembled at runtime so this file never contains a
 * literal that the scanner (or anyone reading the repository) would see as a leak.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CANARIES, CANARY_ID as ID, CANARY_LONG as LONG, j } from '../privacyCanaries';
import { RULES, fingerprint, formatFinding, isSyntheticPlaceholder, parseAllowlist, scanRepository, scanText } from '../../scripts/privacy-scan.mjs';

/** The part of `value` a rule matches (URL rules start at the host). */
const matched = (rule: string, value: string) => {
  const r = RULES.find((x) => x.id === rule)!;
  r.re.lastIndex = 0;
  return value.match(r.re)![0];
};

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'bia-privacy-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('privacy scanner rules', () => {
  it('has a canary for every rule and detects each one', () => {
    expect(Object.keys(CANARIES).sort()).toEqual(RULES.map((r) => r.id).sort());
    for (const [rule, value] of Object.entries(CANARIES)) {
      const findings = scanText(`const x = "${value}";\n`, 'src/leak.ts');
      expect(findings, rule).toEqual([{ path: 'src/leak.ts', line: 1, rule, fingerprint: fingerprint(matched(rule, value)) }]);
    }
  });

  it('reports file, line, rule and fingerprint, never the matched value or id', () => {
    const value = CANARIES['chatgpt-conversation']!;
    const [f] = scanText(`a\nb\nsee ${value} here\n`, 'docs/x.md');
    expect(f).toMatchObject({ path: 'docs/x.md', line: 3, rule: 'chatgpt-conversation' });
    const printed = formatFinding(f!);
    expect(printed).not.toContain(value);
    expect(printed).not.toContain(ID);
    expect(printed).toMatch(/^docs\/x\.md:3 chatgpt-conversation chat…#[0-9a-f]{12}$/);
  });

  it('passes clean and synthetic fixtures', () => {
    const clean = [
      'https://example.com/c/abc',
      j('https://chat', 'gpt.com/c/EXAMPLE-0001'),
      j('https://docs.', 'google.com/document/d/SYNTHETIC_DOC_ID_FOR_TESTS'),
      j('https://drive.', 'google.com/drive/folders/0000000000000000'),
      j('sk-', 'proj-', 'xxxxxxxxxxxxxxxxxxxxxxxx'),
      'Authorization: Bearer <token>',
      'https://gemini.google.com/app',
    ].join('\n');
    expect(scanText(clean, 'docs/clean.md')).toEqual([]);
    expect(isSyntheticPlaceholder('EXAMPLE')).toBe(true);
    expect(isSyntheticPlaceholder(ID)).toBe(false);
  });

  it('honours an allowlist entry only for the same path, rule and fingerprint', () => {
    const value = CANARIES['perplexity-thread']!;
    const text = `${value}\n`;
    const pin = { path: 'tests/a.ts', rule: 'perplexity-thread', fingerprint: fingerprint(matched('perplexity-thread', value)), rationale: 'Synthetic fixture for this test.' };
    expect(scanText(text, 'tests/a.ts', { allowlist: [pin] })).toEqual([]);
    expect(scanText(text, 'tests/b.ts', { allowlist: [pin] })).toHaveLength(1);
    expect(scanText(text, 'tests/a.ts', { allowlist: [{ ...pin, fingerprint: fingerprint('other') }] })).toHaveLength(1);
    expect(scanText(text, 'tests/a.ts', { allowlist: [{ ...pin, rule: 'google-doc' }] })).toHaveLength(1);
  });

  it('rejects allowlist entries without a rationale or with an unknown rule', () => {
    expect(() => parseAllowlist({ entries: [{ path: 'a', rule: 'google-doc', rationale: '' }] })).toThrow(/rationale/);
    expect(() => parseAllowlist({ entries: [{ path: 'a', rule: 'nope', rationale: 'Synthetic fixture.' }] })).toThrow(/unknown rule/);
    expect(() => parseAllowlist([])).toThrow(/entries/);
    expect(parseAllowlist({ entries: [{ path: 'a', rule: 'google-doc', rationale: 'Synthetic fixture id.' }] })).toHaveLength(1);
  });

  it('keeps the committed allowlist valid and fingerprint-pinned', () => {
    const raw = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../scripts/privacy-allowlist.json'), 'utf8')) as unknown;
    const entries = parseAllowlist(raw);
    for (const e of entries) {
      expect(e.fingerprint, e.path).toMatch(/^.{4}…#[0-9a-f]{12}$/);
      expect(e.path.startsWith('tests/'), e.path).toBe(true);
    }
  });
});

describe('privacy scanner on a repository', () => {
  const script = resolve(import.meta.dirname, '../../scripts/privacy-scan.mjs');
  const repo = (files: Record<string, string>) => {
    const d = tmp();
    execFileSync('git', ['init', '-q'], { cwd: d });
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(join(d, p, '..'), { recursive: true });
      writeFileSync(join(d, p), text);
    }
    execFileSync('git', ['add', '-A'], { cwd: d });
    return d;
  };

  it('fails the gate on a tracked canary leak without printing it', () => {
    const value = CANARIES['google-drive']!;
    const d = repo({ 'docs/notes.md': `# Notes\n\nRegister: ${value}\n`, 'src/ok.ts': 'export const ok = 1;\n' });
    const r = spawnSync(process.execPath, [script, '--root', d], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('docs/notes.md:3 google-drive');
    expect(r.stdout + r.stderr).not.toContain(value);
    expect(r.stdout + r.stderr).not.toContain(LONG.slice(0, 30));
  });

  it('passes a clean repository and scans build output when asked', () => {
    const d = repo({ 'README.md': 'See https://example.com/docs.\n' });
    expect(spawnSync(process.execPath, [script, '--root', d], { encoding: 'utf8' }).status).toBe(0);
    // Untracked build output is only scanned with --dist.
    mkdirSync(join(d, 'dist/assets'), { recursive: true });
    writeFileSync(join(d, 'dist/assets/app.js'), `const k="${CANARIES['openai-key']!}";`);
    expect(spawnSync(process.execPath, [script, '--root', d], { encoding: 'utf8' }).status).toBe(0);
    const withDist = spawnSync(process.execPath, [script, '--root', d, '--dist', 'dist'], { encoding: 'utf8' });
    expect(withDist.status).toBe(1);
    expect(withDist.stdout).toContain('dist/assets/app.js:1 openai-key');
    expect(withDist.stdout).not.toContain(CANARIES['openai-key']!);
    expect(spawnSync(process.execPath, [script, '--root', d, '--dist', 'missing'], { encoding: 'utf8' }).status).toBe(2);
  });

  it('scanRepository skips binary files', () => {
    const d = repo({ 'a.bin': `\0\0${CANARIES['aws-access-key']!}` });
    const r = scanRepository({ root: d });
    expect(r).toMatchObject({ scanned: 0, skipped: 1, findings: [] });
  });
});
