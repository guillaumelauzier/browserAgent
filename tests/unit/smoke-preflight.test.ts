/**
 * Offline live-smoke preflight (#5): evidence-folder rules (macOS `~` and
 * `$HOME` handling, git-ignore), Node/.nvmrc, clean tree and candidate SHA,
 * the exact case plan and spend warning, and that no variable value is ever
 * printed. Synthetic placeholder values only; nothing is sent anywhere.
 */
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as matrix from '../../src/research/adapters/smokeMatrix';
import { buildReport, evidenceDirStatus, formatReport, nodeMatches, resolveEvidenceDir, withoutSecretValues } from '../../scripts/live/smoke-preflight.mjs';

const REPO = '/Users/example/src/browserAgent';
const HOME = '/Users/example';
const SHA = '0000000000000000000000000000000000000abc';
const ok = { status: 'ok' as const, detail: 'outside the repository' };

/** Synthetic credential placeholders, recognisable if they ever leak into output. */
const SECRETS = {
  BIA_SMOKE_KEY_GOOGLE_PRIMARY: 'SyntheticGoogleToken0000Primary',
  BIA_SMOKE_KEY_PERPLEXITY_PRIMARY: 'SyntheticPerplexityKey0000Primary',
  BIA_SMOKE_KEY_GEMINI_REVOKED: 'SyntheticGeminiKey0000Revoked',
};

const report = (env: Record<string, string | undefined>, over: Partial<Parameters<typeof buildReport>[0]> = {}) =>
  buildReport({ env, matrix, nodeVersion: '22.23.5', nvmrc: '22\n', headSha: SHA, dirtyCount: 0, evidence: ok, ...over });

describe('evidence folder', () => {
  it.each([
    ['~/bia-smoke-evidence', `${HOME}/bia-smoke-evidence`],
    ['$HOME/bia-smoke-evidence', `${HOME}/bia-smoke-evidence`],
    ['${HOME}/bia-smoke-evidence', `${HOME}/bia-smoke-evidence`],
    ['~', HOME],
    ['/Volumes/Example/evidence/', '/Volumes/Example/evidence'],
    ['live-evidence', `${REPO}/live-evidence`],
  ])('expands %s (zsh leaves ~ literal inside quotes)', (raw, want) => {
    expect(resolveEvidenceDir(raw, { home: HOME, cwd: REPO })).toBe(want);
  });

  it('is unset when empty', () => {
    expect(resolveEvidenceDir(undefined, { home: HOME, cwd: REPO })).toBeUndefined();
    expect(resolveEvidenceDir('  ', { home: HOME, cwd: REPO })).toBeUndefined();
  });

  it('outside the repository is fine; inside must be git-ignored; never the root', () => {
    const never = () => false;
    expect(evidenceDirStatus(`${HOME}/bia-smoke-evidence`, { repoRoot: REPO, isIgnored: never }).status).toBe('ok');
    expect(evidenceDirStatus(`${REPO}-evidence`, { repoRoot: REPO, isIgnored: never }).status).toBe('ok');
    expect(evidenceDirStatus(`${REPO}/docs/evidence`, { repoRoot: REPO, isIgnored: never }).status).toBe('fail');
    const asked: string[] = [];
    const st = evidenceDirStatus(`${REPO}/live-evidence`, { repoRoot: REPO, isIgnored: (p) => (asked.push(p), p.startsWith('live-evidence/')) });
    expect(st).toMatchObject({ status: 'ok', insideRepo: true });
    expect(asked).toEqual(['live-evidence/preflight-probe.json']);
    expect(evidenceDirStatus(REPO, { repoRoot: REPO, isIgnored: () => true }).status).toBe('fail');
    expect(evidenceDirStatus(undefined, { repoRoot: REPO, isIgnored: never }).status).toBe('warn');
  });
});

describe('checks', () => {
  it('Node version must match .nvmrc', () => {
    expect(nodeMatches('22.23.5', '22')).toBe(true);
    expect(nodeMatches('v22.23.5', 'v22\n')).toBe(true);
    expect(nodeMatches('220.1.0', '22')).toBe(false);
    expect(nodeMatches('24.1.0', '22')).toBe(false);
    expect(report({}, { nodeVersion: '24.1.0' }).ok).toBe(false);
  });

  it('a dirty tree or a candidate SHA other than HEAD fails', () => {
    expect(report({}, { dirtyCount: 2 }).ok).toBe(false);
    expect(report({}, { headSha: undefined, dirtyCount: undefined }).ok).toBe(false);
    expect(report({ BIA_SMOKE_CANDIDATE_SHA: SHA.slice(0, 12) }).ok).toBe(true);
    expect(report({ BIA_SMOKE_CANDIDATE_SHA: '1111111' }).ok).toBe(false);
    expect(report({ BIA_SMOKE_CANDIDATE_SHA: 'not-a-sha' }).ok).toBe(false);
    const unset = report({});
    expect(unset.ok).toBe(true);
    expect(unset.checks.find((c) => c.name === 'Candidate SHA')?.status).toBe('warn');
  });

  it('an evidence folder failure fails the preflight', () => {
    expect(report({}, { evidence: { status: 'fail', detail: 'x' } }).ok).toBe(false);
  });

  it('unknown case ids fail', () => {
    const r = report({ BIA_SMOKE_CASES: 'google-scopes-publish,no-such-case' });
    expect(r.ok).toBe(false);
    expect(r.unknownCaseIds).toEqual(['no-such-case']);
  });
});

describe('case plan', () => {
  it('gate closed (default): every case NOT_RUN, nothing would be sent', () => {
    const r = report({});
    expect(r.cases).toHaveLength(matrix.DEFAULT_SMOKE_MATRIX.length);
    expect(r.cases.every((c) => c.plan === 'NOT_RUN')).toBe(true);
    expect(r.willRun).toBe(0);
  });

  it('a CI marker keeps the gate closed even with the switch set', () => {
    const r = report({ CI: 'true', BIA_REAL_SERVICE_SMOKE: '1', BIA_REAL_SERVICE_ALLOW_SPEND: '1', ...SECRETS });
    expect(r.willRun).toBe(0);
    expect(r.variables.find((v) => v.name === 'CI')?.set).toBe(true);
  });

  it('Google stage: only free cases with a credential run; missing credentials are BLOCKED', () => {
    const r = report({ BIA_REAL_SERVICE_SMOKE: '1', BIA_SMOKE_CASES: 'google-scopes-publish,google-revoked-token,perplexity-completion-ok', ...SECRETS });
    const plan = Object.fromEntries(r.cases.map((c) => [c.id, c.plan]));
    expect(plan).toEqual({ 'perplexity-completion-ok': 'NOT_RUN', 'google-scopes-publish': 'WILL RUN', 'google-revoked-token': 'BLOCKED' });
    expect(r.willRun).toBe(1);
    expect(r.willSpend).toBe(0);
  });

  it('with the spend switch, billable cases are counted and flagged', () => {
    const r = report({ BIA_REAL_SERVICE_SMOKE: '1', BIA_REAL_SERVICE_ALLOW_SPEND: '1', BIA_SMOKE_CASES: 'perplexity-completion-ok,gemini-revoked-key,chatgpt-completion-ok', ...SECRETS });
    expect(r.willRun).toBe(2);
    expect(r.willSpend).toBe(2);
    expect(r.cases.find((c) => c.id === 'chatgpt-completion-ok')?.plan).toBe('BLOCKED');
    const text = formatReport(r);
    expect(text).toContain('2 case(s) would send live requests; 2 of them can spend money.');
    expect(text).toContain('WARNING: billable cases would run');
  });
});

describe('values are never printed', () => {
  it('report and JSON carry presence only', () => {
    const env = { BIA_REAL_SERVICE_SMOKE: '1', BIA_REAL_SERVICE_ALLOW_SPEND: '1', BIA_SMOKE_EVIDENCE_DIR: '/Users/example/SyntheticEvidenceFolder0000', BIA_SMOKE_MODEL_GEMINI: 'synthetic-model-0000', ...SECRETS };
    const r = report(env);
    const out = formatReport(r) + JSON.stringify(r);
    for (const v of [...Object.values(SECRETS), 'SyntheticEvidenceFolder0000', 'synthetic-model-0000']) expect(out).not.toContain(v);
    expect(r.variables.find((v) => v.name === 'BIA_SMOKE_KEY_GOOGLE_PRIMARY')).toEqual({ name: 'BIA_SMOKE_KEY_GOOGLE_PRIMARY', set: true });
    expect(r.variables.find((v) => v.name === 'BIA_SMOKE_KEY_GOOGLE_LIMITED')).toEqual({ name: 'BIA_SMOKE_KEY_GOOGLE_LIMITED', set: false });
  });

  it('defence in depth: a credential value that reaches the text is replaced', () => {
    expect(withoutSecretValues(`x ${SECRETS.BIA_SMOKE_KEY_GOOGLE_PRIMARY} y`, SECRETS)).toBe('x [redacted] y');
  });

  it('the CLI, run with synthetic credentials, prints no value (text and --json)', async () => {
    const script = resolve(import.meta.dirname, '../../scripts/live/smoke-preflight.mjs');
    const run = (args: string[]) =>
      new Promise<{ code: number | null; out: string }>((done) => {
        const env: Record<string, string> = {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? HOME,
          BIA_REAL_SERVICE_SMOKE: '1',
          BIA_SMOKE_CASES: 'google-scopes-publish,google-drive-read-ok',
          BIA_SMOKE_EVIDENCE_DIR: join(process.env.HOME ?? HOME, 'SyntheticEvidenceFolder0000'),
          BIA_SMOKE_CANDIDATE_SHA: SHA,
          BIA_SMOKE_MODEL_GEMINI: 'synthetic-model-0000',
          ...SECRETS,
        };
        const child = spawn(process.execPath, [script, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (d: Buffer) => (out += d.toString()));
        child.stderr.on('data', (d: Buffer) => (out += d.toString()));
        child.on('close', (code) => done({ code, out }));
      });
    for (const args of [[], ['--json']]) {
      const { code, out } = await run(args);
      // 1 is expected when the working tree is dirty or not at the synthetic SHA.
      expect([0, 1]).toContain(code);
      for (const v of [...Object.values(SECRETS), 'SyntheticEvidenceFolder0000', 'synthetic-model-0000', SHA]) expect(out).not.toContain(v);
      expect(out).toMatch(/BIA_SMOKE_KEY_GOOGLE_PRIMARY/);
    }
    const { out } = await run(['--json']);
    const parsed = JSON.parse(out) as { cases: { id: string; plan: string }[]; willSpend: number };
    expect(parsed.cases).toEqual([
      expect.objectContaining({ id: 'google-scopes-publish', plan: 'WILL RUN' }),
      expect.objectContaining({ id: 'google-drive-read-ok', plan: 'WILL RUN' }),
    ]);
    expect(parsed.willSpend).toBe(0);
  }, 30_000);
});
