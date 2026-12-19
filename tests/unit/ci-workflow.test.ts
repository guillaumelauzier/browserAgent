import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Regression oracle for #12: the CI workflow stays least-privilege, reproducible,
// bounded in time and free of credentials. Text checks keep this dependency-free.
const root = resolve(__dirname, '../..');
const ci = readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
  engines?: { node?: string };
  scripts: Record<string, string>;
  devDependencies: Record<string, string>;
};
const nvmrc = readFileSync(resolve(root, '.nvmrc'), 'utf8').trim();

const jobs = ['checks', 'e2e'];
function jobBody(name: string): string {
  const start = ci.indexOf(`\n  ${name}:\n`);
  expect(start, `job ${name}`).toBeGreaterThan(-1);
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z0-9_-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe('CI workflow (#12)', () => {
  it('grants the token read-only repository access and nothing else', () => {
    expect(ci).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(ci).not.toMatch(/:\s*write\b/);
    expect(ci).not.toMatch(/permissions:\s*write-all/);
    expect(ci).not.toMatch(/pull_request_target/);
  });

  it('uses no secrets and does not persist checkout credentials', () => {
    expect(ci).not.toMatch(/secrets\./);
    expect(ci).not.toMatch(/\b(API_KEY|TOKEN|PASSWORD|CLIENT_SECRET)\b\s*:/i);
    const checkouts = ci.match(/uses: actions\/checkout@/g) ?? [];
    const persist = ci.match(/persist-credentials: false/g) ?? [];
    expect(checkouts.length).toBe(jobs.length);
    expect(persist.length).toBe(checkouts.length);
  });

  it('pins every action to a full commit SHA', () => {
    const uses = [...ci.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u, u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  it('bounds every job and step in time', () => {
    for (const j of jobs) {
      const body = jobBody(j);
      expect(body, j).toMatch(/timeout-minutes: \d+/);
      const runs = body.match(/\n\s+run: /g) ?? [];
      const timeouts = body.match(/\n\s+timeout-minutes: \d+/g) ?? [];
      expect(timeouts.length, `${j}: job + one per run step`).toBe(runs.length + 1);
    }
  });

  it('installs from the lockfile with the pinned Node version', () => {
    expect(ci).not.toMatch(/npm install\b/);
    expect(ci.match(/run: npm ci/g)?.length).toBe(jobs.length);
    expect(ci.match(/node-version-file: \.nvmrc/g)?.length).toBe(jobs.length);
    expect(nvmrc).toMatch(/^\d+$/);
    expect(pkg.engines?.node).toBe(`>=${nvmrc}`);
  });

  it('runs typecheck, tests, build, audit and E2E through the package scripts', () => {
    const checks = jobBody('checks');
    for (const cmd of ['npm audit --audit-level=high', 'npm run typecheck', 'npm test', 'npm run build']) expect(checks).toContain(`run: ${cmd}`);
    expect(jobBody('e2e')).toContain('npm run test:e2e');
    expect(pkg.scripts.test).toBe('vitest run');
    expect(pkg.scripts['test:e2e']).toContain('playwright test');
  });

  it('never masks failures', () => {
    expect(ci).not.toMatch(/continue-on-error:\s*true/);
    expect(ci).not.toMatch(/\|\|\s*true/);
    expect(ci).not.toMatch(/--passWithNoTests|--retries/);
  });

  it('uses the Playwright version the lockfile pins, so CI installs the matching browser', () => {
    expect(pkg.devDependencies['@playwright/test']).toMatch(/^\d+\.\d+\.\d+$/);
    const pw = readFileSync(resolve(root, 'playwright.config.ts'), 'utf8');
    expect(pw).toMatch(/forbidOnly: !!process\.env\.CI/);
    expect(pw).not.toMatch(/retries:\s*[1-9]/);
  });
});
