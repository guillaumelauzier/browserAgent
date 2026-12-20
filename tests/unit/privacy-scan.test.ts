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
import { RULES, fingerprint, formatFinding, isReservedEmail, isSyntheticPlaceholder, parseAllowlist, scanRepository, scanText } from '../../scripts/privacy-scan.mjs';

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
      expect(findings, rule).toEqual([{ path: 'src/leak.ts', line: 1, rule, fingerprint: fingerprint(matched(rule, value), rule) }]);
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
      if (e.rule === 'email') {
        // Emails: only third-party license texts and the notices built from them (#44).
        expect(e.fingerprint, e.path).toMatch(/^\*\*\*@[a-z0-9.-]+#[0-9a-f]{12}$/);
        expect(e.path.startsWith('tests/') || e.path.startsWith('scripts/license-texts/') || e.path === 'dist/THIRD_PARTY_NOTICES.txt', e.path).toBe(true);
        continue;
      }
      expect(e.fingerprint, e.path).toMatch(/^.{4}…#[0-9a-f]{12}$/);
      expect(e.path.startsWith('tests/'), e.path).toBe(true);
    }
  });
});

describe('privacy scanner email rule (#44, owner decision 2026-12-20)', () => {
  // Non-reserved addresses are assembled at runtime so this file has no literal one.
  const local = j('jane', '.roe');
  const real = (domain: string, who = local) => j(who, '@', domain);
  const emails = (text: string) => scanText(text, 'docs/a.md').filter((f) => f.rule === 'email');

  it('flags addresses in prose, code, markup and mailto links', () => {
    const lines = [
      `Contact ${real(j('northwind', '-mail.com'))} today.`,
      `const to = "${real(j('Acme', '.CO.uk'), j('Ops+', 'alerts'))}";`,
      `<${real(j('mail.', 'acme', 'corp.io'), 'a_b-c')}>`,
      `[mail](mailto:${real(j('acme', 'corp.com'))})`,
      `{"owner":"${real(j('example', '-corp.com'))}"}`,
      `${real(j('example.com', '.attacker.io'))}`,
    ];
    const found = emails(lines.join('\n'));
    expect(found.map((f) => f.line)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('does not match npm scopes, versions, at-rules, decorators, JSDoc tags or mentions', () => {
    const text = [
      "import type { Plugin } from '@types/node';",
      'node_modules/@vitejs/plugin-react/dist/index.js',
      '"@playwright/test": "^1.49.0", "pkg@1.2.3", "lib@latest", "@scope/pkg@2.0.0"',
      '@media (max-width: 600px) { a { color: red } } @import url(x.css);',
      '@Component({ selector: "x" }) class A { @Input() name = ""; }',
      '/** @param value input @returns {string} @see https://example.com */',
      'thanks @reviewer and @owner-bot',
    ].join('\n');
    expect(emails(text)).toEqual([]);
  });

  it('does not match URL userinfo, scp-style git remotes or file names with an @ suffix', () => {
    const text = [
      j('https://user:pw', '@', 'docs.', 'acmecorp.com/x'),
      j('ssh://git', '@', 'github.com/owner/repo.git'),
      j('git', '@', 'github.com', ':owner/repo.git'),
      'icons/logo@2x.png scripts/license-texts/lib-b@0.1.0.txt',
    ].join('\n');
    expect(emails(text)).toEqual([]);
  });

  it('allows reserved example domains (RFC 2606/6761) without an allowlist entry', () => {
    const ok = ['a@example.com', 'a.b+c@mail.example.net', 'x@example.org', 'x@acme.example', 'x@crm.test', 'x@nobody.invalid', 'x@dev.localhost'];
    expect(emails(ok.join('\n'))).toEqual([]);
    for (const v of ok) expect(isReservedEmail(v), v).toBe(true);
    expect(isReservedEmail(real(j('not', 'example.com')))).toBe(false);
    expect(isReservedEmail(real(j('example', '.co')))).toBe(false);
  });

  it('does not treat placeholder words as synthetic for emails', () => {
    for (const who of ['synthetic', 'fake.person', 'placeholder', 'test0000']) {
      expect(emails(real(j('north', 'wind.io'), who)), who).toHaveLength(1);
    }
  });

  it('never prints the local part: the fingerprint shows only the domain', () => {
    const value = real(j('northwind', '-mail.com'), j('very', 'private', '.person'));
    const [f] = emails(`x ${value} y`);
    expect(f!.fingerprint).toMatch(/^\*\*\*@northwind-mail\.com#[0-9a-f]{12}$/);
    const printed = formatFinding(f!);
    expect(printed).not.toContain(value);
    expect(printed).not.toContain('private');
    expect(printed).toBe(`docs/a.md:1 email ${f!.fingerprint}`);
    expect(fingerprint(value, 'email')).toBe(f!.fingerprint);
  });

  it('allowlists an email only per path and value, and requires a fingerprint', () => {
    const value = real(j('gzip', '-like.org'), 'author');
    const pin = { path: 'scripts/license-texts/x.txt', rule: 'email', fingerprint: fingerprint(value, 'email'), rationale: 'Third-party license text keeps the author address.' };
    expect(scanText(value, pin.path, { allowlist: [pin] })).toEqual([]);
    expect(scanText(value, 'docs/other.md', { allowlist: [pin] })).toHaveLength(1);
    expect(scanText(real(j('gzip', '-like.org'), 'someone'), pin.path, { allowlist: [pin] })).toHaveLength(1);
    expect(() => parseAllowlist({ entries: [{ path: pin.path, rule: 'email', rationale: pin.rationale }] })).toThrow(/fingerprint/);
    expect(parseAllowlist({ entries: [pin] })).toHaveLength(1);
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

  it('fails on an email in a tracked file or in build output without printing the local part', () => {
    const value = CANARIES.email!;
    const d = repo({ 'docs/team.md': `Owner: ${value}\nDocs: someone@example.com\n` });
    const r = spawnSync(process.execPath, [script, '--root', d], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/docs\/team\.md:1 email \*\*\*@northwind-mail\.com#[0-9a-f]{12}/);
    expect(r.stdout).not.toContain('docs/team.md:2');
    expect(r.stdout + r.stderr).not.toContain(value.split('@')[0]!);
    const clean = repo({ 'docs/team.md': 'Docs: someone@example.com\n' });
    mkdirSync(join(clean, 'dist'), { recursive: true });
    writeFileSync(join(clean, 'dist/app.js'), `var o="${value}";`);
    const withDist = spawnSync(process.execPath, [script, '--root', clean, '--dist', 'dist'], { encoding: 'utf8' });
    expect(withDist.status).toBe(1);
    expect(withDist.stdout).toContain('dist/app.js:1 email ***@northwind-mail.com#');
    expect(withDist.stdout).not.toContain(value.split('@')[0]!);
  });

  it('scanRepository skips binary files', () => {
    const d = repo({ 'a.bin': `\0\0${CANARIES['aws-access-key']!}` });
    const r = scanRepository({ root: d });
    expect(r).toMatchObject({ scanned: 0, skipped: 1, findings: [] });
  });
});
