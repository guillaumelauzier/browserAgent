#!/usr/bin/env node
/**
 * Offline preflight for the owner-run real-service smoke matrix (#5).
 *
 *   npm run smoke:preflight            # human-readable report
 *   npm run smoke:preflight -- --json  # machine-readable
 *
 * Sends NO network request and never prints the value of any environment
 * variable: only whether it is set. It checks the Node version against .nvmrc,
 * that the working tree is clean and at BIA_SMOKE_CANDIDATE_SHA, that the
 * evidence folder is outside the repository or git-ignored, and lists exactly
 * which cases `npm run test:smoke:live` would run with the current environment
 * and which of them can spend money. Exit code 1 when a check fails.
 *
 * The case list and the gate come from src/research/adapters/smokeMatrix.ts,
 * loaded locally through Vite's module runner (no server, no port).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Prefixes of variables whose values are secret (credentials) or private. */
const SECRET_PREFIXES = ['BIA_SMOKE_KEY_'];

/**
 * Expands `~`, `~/…`, `$HOME/…` and `${HOME}/…` (zsh does not expand them inside
 * quotes, so a quoted export would otherwise create a folder literally named
 * "~" inside the repository) and resolves a relative path against `cwd`.
 * @param {string | undefined} raw
 * @param {{ home: string, cwd: string }} ctx
 * @returns {string | undefined}
 */
export function resolveEvidenceDir(raw, { home, cwd }) {
  const v = raw?.trim();
  if (!v) return undefined;
  let p = v;
  if (p === '~' || p === '$HOME' || p === '${HOME}') p = home;
  else if (p.startsWith('~/')) p = join(home, p.slice(2));
  else if (p.startsWith('$HOME/')) p = join(home, p.slice(6));
  else if (p.startsWith('${HOME}/')) p = join(home, p.slice(8));
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/**
 * Whether evidence may be written to `dir`: outside the repository, or inside it
 * but git-ignored. `isIgnored` answers for a path relative to the repository.
 * @param {string | undefined} dir
 * @param {{ repoRoot: string, isIgnored: (relPath: string) => boolean }} ctx
 * @returns {{ status: 'ok' | 'warn' | 'fail', detail: string, insideRepo: boolean }}
 */
export function evidenceDirStatus(dir, { repoRoot, isIgnored }) {
  if (!dir) return { status: 'warn', detail: 'BIA_SMOKE_EVIDENCE_DIR is not set: records are printed to the terminal only. Set it to a folder outside the repository, e.g. ~/bia-smoke-evidence.', insideRepo: false };
  const rel = relative(resolve(repoRoot), dir);
  const inside = rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
  if (!inside) return { status: 'ok', detail: 'outside the repository', insideRepo: false };
  if (rel === '') return { status: 'fail', detail: 'is the repository root; use a folder outside the repository', insideRepo: true };
  const probe = `${rel.split(sep).join('/')}/preflight-probe.json`;
  return isIgnored(probe)
    ? { status: 'ok', detail: 'inside the repository and git-ignored', insideRepo: true }
    : { status: 'fail', detail: 'inside the repository and NOT git-ignored: evidence could be committed. Use a folder outside the repository (e.g. ~/bia-smoke-evidence) or live-evidence/', insideRepo: true };
}

/** @param {string} version @param {string} nvmrc */
export function nodeMatches(version, nvmrc) {
  const want = nvmrc.trim().replace(/^v/, '');
  const have = version.replace(/^v/, '');
  return !!want && (have === want || have.startsWith(`${want}.`));
}

/**
 * @typedef {{ status: 'ok' | 'warn' | 'fail', name: string, detail: string }} Check
 * @typedef {{ id: string, provider: string, account: string, spends: boolean, plan: 'WILL RUN' | 'NOT_RUN' | 'BLOCKED', reason: string }} CasePlan
 * @typedef {{ checks: Check[], variables: { name: string, set: boolean }[], cases: CasePlan[], unknownCaseIds: string[], willRun: number, willSpend: number, ok: boolean }} Report
 */

/**
 * Builds the report from facts gathered by the CLI (or a test). Pure.
 * @param {{
 *   env: Readonly<Record<string, string | undefined>>,
 *   matrix: any,
 *   nodeVersion: string,
 *   nvmrc: string,
 *   headSha: string | undefined,
 *   dirtyCount: number | undefined,
 *   evidence: { status: 'ok' | 'warn' | 'fail', detail: string },
 * }} f
 * @returns {Report}
 */
export function buildReport(f) {
  const m = f.matrix;
  const env = f.env;
  /** @type {Check[]} */
  const checks = [];
  checks.push(
    nodeMatches(f.nodeVersion, f.nvmrc)
      ? { status: 'ok', name: 'Node version', detail: `${f.nodeVersion} matches .nvmrc (${f.nvmrc.trim()})` }
      : { status: 'fail', name: 'Node version', detail: `${f.nodeVersion} does not match .nvmrc (${f.nvmrc.trim()}); run: nvm use` },
  );
  if (f.headSha === undefined || f.dirtyCount === undefined) checks.push({ status: 'fail', name: 'Working tree', detail: 'not a git checkout (git rev-parse failed)' });
  else if (f.dirtyCount > 0) checks.push({ status: 'fail', name: 'Working tree', detail: `${f.dirtyCount} uncommitted or untracked path(s); evidence must describe a committed candidate. Commit, stash or remove them.` });
  else checks.push({ status: 'ok', name: 'Working tree', detail: `clean at HEAD ${f.headSha.slice(0, 12)}` });

  const cand = env[m.SMOKE_ENV.candidateSha]?.trim().toLowerCase();
  if (!cand) checks.push({ status: 'warn', name: 'Candidate SHA', detail: `${m.SMOKE_ENV.candidateSha} is not set; records will say "unknown". Run: export ${m.SMOKE_ENV.candidateSha}="$(git rev-parse HEAD)"` });
  else if (!/^[0-9a-f]{7,40}$/.test(cand)) checks.push({ status: 'fail', name: 'Candidate SHA', detail: `${m.SMOKE_ENV.candidateSha} is set but is not a hex commit SHA` });
  else if (f.headSha && f.headSha.toLowerCase().startsWith(cand)) checks.push({ status: 'ok', name: 'Candidate SHA', detail: `${m.SMOKE_ENV.candidateSha} is set and matches HEAD` });
  else checks.push({ status: 'fail', name: 'Candidate SHA', detail: `${m.SMOKE_ENV.candidateSha} is set but does NOT match HEAD; check out the candidate or re-export it` });

  checks.push({ status: f.evidence.status, name: 'Evidence folder', detail: f.evidence.detail });

  const gate = m.smokeGate(env);
  checks.push(
    gate.enabled
      ? { status: 'ok', name: 'Gate', detail: `open (${m.SMOKE_ENV.enable}=1, no CI marker); spending ${gate.allowSpend ? 'ALLOWED' : 'not allowed'}` }
      : { status: 'ok', name: 'Gate', detail: `closed: ${gate.reason} No live request would be sent.` },
  );

  const { cases, unknown } = m.selectCases(m.DEFAULT_SMOKE_MATRIX, env);
  if (unknown.length) checks.push({ status: 'fail', name: 'Case selection', detail: `${m.SMOKE_ENV.cases} names unknown case id(s): ${unknown.join(', ')}` });
  else checks.push({ status: 'ok', name: 'Case selection', detail: `${cases.length} of ${m.DEFAULT_SMOKE_MATRIX.length} case(s) selected${env[m.SMOKE_ENV.cases]?.trim() ? ` by ${m.SMOKE_ENV.cases}` : ''}` });

  /** @type {CasePlan[]} */
  const plans = cases.map((/** @type {any} */ c) => {
    const allowed = m.caseAllowed(gate, c);
    const cred = m.credentialEnvName(c.provider, c.account);
    /** @type {CasePlan} */
    const base = { id: c.id, provider: c.provider, account: c.account, spends: c.spends, plan: 'NOT_RUN', reason: '' };
    if (!allowed.run) return { ...base, reason: allowed.reason };
    if (!env[cred]?.trim()) return { ...base, plan: 'BLOCKED', reason: `${cred} is not set (no request is sent)` };
    return { ...base, plan: 'WILL RUN', reason: c.spends ? 'sends a billable request' : 'reads only (no charge)' };
  });

  const names = new Set([m.SMOKE_ENV.enable, m.SMOKE_ENV.allowSpend, m.SMOKE_ENV.candidateSha, m.SMOKE_ENV.evidenceDir, m.SMOKE_ENV.cases]);
  for (const c of m.DEFAULT_SMOKE_MATRIX) names.add(m.credentialEnvName(c.provider, c.account));
  for (const c of m.DEFAULT_SMOKE_MATRIX) if (c.provider !== 'google') names.add(m.modelEnvName(c.provider));
  for (const k of ['CI', 'GITHUB_ACTIONS', 'BUILDKITE', 'GITLAB_CI', 'CIRCLECI', 'TF_BUILD', 'JENKINS_URL']) if (env[k]) names.add(k);
  const variables = [...names].map((name) => ({ name, set: !!env[name]?.trim() }));

  const willRun = plans.filter((p) => p.plan === 'WILL RUN').length;
  const willSpend = plans.filter((p) => p.plan === 'WILL RUN' && p.spends).length;
  return { checks, variables, cases: plans, unknownCaseIds: unknown, willRun, willSpend, ok: !checks.some((c) => c.status === 'fail') };
}

/** @param {Report} r */
export function formatReport(r) {
  const pad = (/** @type {string} */ s, /** @type {number} */ n) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
  const lines = ['BrowserAgent real-service smoke preflight (#5): offline, no request is sent, no value is printed.', '', 'Checks'];
  for (const c of r.checks) lines.push(`  ${pad(c.status.toUpperCase(), 5)} ${pad(c.name, 16)} ${c.detail}`);
  lines.push('', 'Environment variables (presence only)');
  for (const v of r.variables) lines.push(`  ${pad(v.name, 44)} ${v.set ? 'set' : 'not set'}`);
  lines.push('', 'Cases (what `npm run test:smoke:live` would do now)');
  for (const c of r.cases) lines.push(`  ${pad(c.plan, 9)} ${pad(c.id, 30)} ${pad(`${c.provider}/${c.account}`, 28)} ${pad(c.spends ? 'CAN SPEND' : 'free', 10)} ${c.reason}`);
  lines.push('');
  lines.push(`Summary: ${r.willRun} case(s) would send live requests; ${r.willSpend} of them can spend money.`);
  if (r.willSpend > 0) lines.push('WARNING: billable cases would run. Proceed only with the owner\'s spend authorization and budget.');
  lines.push(r.ok ? 'Preflight passed.' : 'Preflight FAILED: fix the FAIL lines above before a live run.');
  return lines.join('\n');
}

/**
 * Defence in depth: replaces any secret value that somehow reached the text.
 * @param {string} text @param {Readonly<Record<string, string | undefined>>} env
 */
export function withoutSecretValues(text, env) {
  let out = text;
  for (const [k, v] of Object.entries(env)) {
    if (!v || v.trim().length < 4 || !SECRET_PREFIXES.some((p) => k.startsWith(p))) continue;
    out = out.split(v.trim()).join('[redacted]');
  }
  return out;
}

/** Whether `relPath` (relative to the repository) is git-ignored. @param {string} repoRoot @param {string} relPath */
export function gitIsIgnored(repoRoot, relPath) {
  try {
    execFileSync('git', ['check-ignore', '-q', '--', relPath], { cwd: repoRoot, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** @param {string} repoRoot @param {string[]} args */
function git(repoRoot, args) {
  try {
    return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

async function main() {
  const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const { runnerImport } = await import('vite');
  const { module: matrix } = await runnerImport(join(repoRoot, 'src/research/adapters/smokeMatrix.ts'), { configFile: false, logLevel: 'silent' });
  const env = process.env;
  const head = git(repoRoot, ['rev-parse', 'HEAD'])?.trim();
  const status = git(repoRoot, ['status', '--porcelain', '--untracked-files=normal']);
  const dir = resolveEvidenceDir(env[matrix.SMOKE_ENV.evidenceDir], { home: homedir(), cwd: repoRoot });
  const ev = evidenceDirStatus(dir, { repoRoot, isIgnored: (p) => gitIsIgnored(repoRoot, p) });
  const report = buildReport({
    env,
    matrix,
    nodeVersion: process.versions.node,
    nvmrc: readFileSync(join(repoRoot, '.nvmrc'), 'utf8'),
    headSha: head || undefined,
    dirtyCount: status === undefined ? undefined : status.split('\n').filter(Boolean).length,
    evidence: ev,
  });
  const text = process.argv.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report);
  process.stdout.write(`${withoutSecretValues(text, env)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    // Never echo the environment; only the error's message.
    process.stderr.write(`smoke preflight could not run: ${e instanceof Error ? e.message : 'unknown error'}\n`);
    process.exitCode = 2;
  });
}
