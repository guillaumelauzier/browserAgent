/**
 * Owner-run repository hardening plan (#46): request bodies, idempotent
 * create-or-update of the ruleset, verification of synthetic GET replies, and
 * the shell wrapper's safety (dry run by default, no write without --apply and
 * a terminal confirmation). The shell tests use a stub `gh` on PATH and a
 * fixture repository name: no network, no real settings.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ADMIN_ROLE_ID,
  CHANGES,
  cli,
  CODEQL_LANGUAGES,
  findRulesetId,
  getChange,
  GITHUB_ACTIONS_APP_ID,
  REQUIRED_CHECKS,
  RULESET_NAME,
  rulesetBody,
  rulesetProblems,
} from '../../scripts/admin/repo-security-plan.mjs';

const REPO = 'fixture-owner/fixture-repo';
const SCRIPT = resolve(import.meta.dirname, '../../scripts/admin/repo-security.sh');

describe('ruleset body', () => {
  const body = rulesetBody() as unknown as {
    name: string;
    enforcement: string;
    conditions: { ref_name: { include: string[] } };
    bypass_actors: { actor_id: number; actor_type: string }[];
    rules: { type: string; parameters?: Record<string, unknown> }[];
  };
  const rule = (t: string) => body.rules.find((r) => r.type === t);

  it('targets the default branch, active, admin-only bypass', () => {
    expect(body.name).toBe(RULESET_NAME);
    expect(body.enforcement).toBe('active');
    expect(body.conditions.ref_name.include).toEqual(['~DEFAULT_BRANCH']);
    expect(body.bypass_actors).toEqual([{ actor_id: ADMIN_ROLE_ID, actor_type: 'RepositoryRole', bypass_mode: 'always' }]);
  });

  it('blocks deletion and force pushes, requires a PR with conversation resolution and 0 approvals', () => {
    expect(rule('deletion')).toBeDefined();
    expect(rule('non_fast_forward')).toBeDefined();
    expect(rule('pull_request')?.parameters).toMatchObject({ required_approving_review_count: 0, required_review_thread_resolution: true, dismiss_stale_reviews_on_push: true });
  });

  it('requires the CI check runs checks and e2e from GitHub Actions', () => {
    expect(REQUIRED_CHECKS).toEqual(['checks', 'e2e']);
    expect(rule('required_status_checks')?.parameters).toMatchObject({
      strict_required_status_checks_policy: true,
      required_status_checks: [
        { context: 'checks', integration_id: GITHUB_ACTIONS_APP_ID },
        { context: 'e2e', integration_id: GITHUB_ACTIONS_APP_ID },
      ],
    });
  });

  it('matches the job names in .github/workflows/ci.yml', () => {
    const ci = readFileSync(resolve(import.meta.dirname, '../../.github/workflows/ci.yml'), 'utf8');
    for (const job of REQUIRED_CHECKS) expect(ci).toMatch(new RegExp(`^  ${job}:$`, 'm'));
  });

  it('a ruleset read back from GitHub passes; each weakening is reported', () => {
    expect(rulesetProblems({ id: 1, ...rulesetBody() })).toEqual([]);
    const weaken = (f: (b: ReturnType<typeof rulesetBody>) => void) => {
      const b = structuredClone(rulesetBody());
      f(b);
      return rulesetProblems({ ...b });
    };
    expect(weaken((b) => (b.enforcement = 'evaluate'))).toContain('enforcement = evaluate');
    expect(weaken((b) => (b.rules = b.rules.filter((r) => r.type !== 'non_fast_forward')))).toContain('force pushes not blocked');
    expect(weaken((b) => (b.rules = b.rules.filter((r) => r.type !== 'deletion')))).toContain('deletion not restricted');
    expect(
      weaken((b) => {
        const sc = b.rules.find((r) => r.type === 'required_status_checks') as unknown as { parameters: { required_status_checks: { context: string }[] } };
        sc.parameters.required_status_checks = sc.parameters.required_status_checks.filter((c) => c.context !== 'e2e');
      }),
    ).toContain('status check "e2e" not required');
    expect(weaken((b) => b.bypass_actors.push({ actor_id: 4, actor_type: 'RepositoryRole', bypass_mode: 'always' }))).toContain('bypass list has actors other than repository admins');
    expect(weaken((b) => (b.conditions.ref_name.include = ['refs/heads/other']))).toContain('does not target the default branch');
  });
});

describe('requests', () => {
  it('lists every proposed change once, each mapped to a documented proposal and a UI path', () => {
    expect(CHANGES.map((c) => c.id)).toEqual([
      'ruleset-main',
      'vulnerability-alerts',
      'automated-security-fixes',
      'private-vulnerability-reporting',
      'codeql-default-setup',
      'immutable-releases',
      'actions-token-permissions',
    ]);
    for (const c of CHANGES) {
      expect(c.proposal).toBeGreaterThan(0);
      expect(c.ui).toMatch(/^Settings → /);
    }
  });

  it('creates the ruleset once, then updates it in place (idempotent)', () => {
    const c = getChange('ruleset-main');
    expect(c.request(REPO)).toEqual({ method: 'POST', path: `repos/${REPO}/rulesets` });
    expect(c.request(REPO, 42)).toEqual({ method: 'PUT', path: `repos/${REPO}/rulesets/42` });
    expect(c.verifyPath(REPO)).toBeUndefined();
    expect(c.verifyPath(REPO, 42)).toBe(`repos/${REPO}/rulesets/42`);
  });

  it.each([
    ['vulnerability-alerts', 'PUT', 'vulnerability-alerts', undefined],
    ['automated-security-fixes', 'PUT', 'automated-security-fixes', undefined],
    ['private-vulnerability-reporting', 'PUT', 'private-vulnerability-reporting', undefined],
    ['codeql-default-setup', 'PATCH', 'code-scanning/default-setup', { state: 'configured', languages: [...CODEQL_LANGUAGES], query_suite: 'default' }],
    ['immutable-releases', 'PUT', 'immutable-releases', undefined],
    ['actions-token-permissions', 'PUT', 'actions/permissions/workflow', { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false }],
  ])('%s: %s %s', (id, method, path, body) => {
    const c = getChange(id);
    expect(c.request(REPO)).toEqual({ method, path: `repos/${REPO}/${path}` });
    expect(c.verifyPath(REPO)).toBe(`repos/${REPO}/${path}`);
    expect(c.body()).toEqual(body);
  });

  it('CodeQL default setup covers javascript-typescript', () => {
    expect(CODEQL_LANGUAGES).toContain('javascript-typescript');
  });

  it('rejects invalid repository names and unknown changes', async () => {
    expect(() => getChange('vulnerability-alerts').request('not a repo')).toThrow(/Invalid repository/);
    expect(() => getChange('nope')).toThrow(/Unknown change/);
  });
});

describe('verification of synthetic replies', () => {
  const ev = (id: string, status: number, body?: unknown) => getChange(id).evaluate({ status, body });

  it('vulnerability alerts: 204 enabled, 404 disabled, 403 unavailable', () => {
    expect(ev('vulnerability-alerts', 204).state).toBe('PASS');
    expect(ev('vulnerability-alerts', 404, { message: 'Not Found' }).state).toBe('FAIL');
    expect(ev('vulnerability-alerts', 403, { message: 'Forbidden' }).state).toBe('UNAVAILABLE');
  });

  it.each([
    ['automated-security-fixes', { enabled: true, paused: false }, { enabled: true, paused: true }],
    ['private-vulnerability-reporting', { enabled: true }, { enabled: false }],
    ['codeql-default-setup', { state: 'configured', languages: ['actions', 'javascript-typescript'] }, { state: 'configured', languages: ['actions'] }],
    ['immutable-releases', { enabled: true, enforced_by_owner: false }, { enabled: false }],
    ['actions-token-permissions', { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false }, { default_workflow_permissions: 'write', can_approve_pull_request_reviews: false }],
  ])('%s: PASS only when the setting is fully in place', (id, good, bad) => {
    expect(ev(id, 200, good).state).toBe('PASS');
    expect(ev(id, 200, bad).state).toBe('FAIL');
    expect(ev(id, 403, { message: 'Resource not accessible by integration' })).toEqual({ state: 'UNAVAILABLE', observed: 'HTTP 403: Resource not accessible by integration' });
    expect(ev(id, 0).state).toBe('UNAVAILABLE');
  });

  it('finds the managed ruleset by name only', () => {
    expect(findRulesetId({ status: 200, body: [{ id: 7, name: 'someone else' }, { id: 42, name: RULESET_NAME }] })).toBe(42);
    expect(findRulesetId({ status: 200, body: [{ id: 7, name: 'someone else' }] })).toBeUndefined();
    expect(findRulesetId({ status: 403, body: { message: 'x' } })).toBeUndefined();
  });

  it('CLI: evaluate parses `gh api -i` output; body prints JSON', async () => {
    const out = await cli(['evaluate', 'private-vulnerability-reporting'], async () => 'HTTP/2.0 200 OK\nContent-Type: application/json\n\n{"enabled":true}');
    expect(out).toBe('PASS\tenabled = true');
    expect(JSON.parse(await cli(['body', 'actions-token-permissions']))).toEqual({ default_workflow_permissions: 'read', can_approve_pull_request_reviews: false });
    expect(await cli(['body', 'vulnerability-alerts'])).toBe('');
    expect(await cli(['request', 'ruleset-main', '--repo', REPO, '--ruleset-id', 'none'])).toBe(`POST\trepos/${REPO}/rulesets\tbody`);
    expect(await cli(['request', 'ruleset-main', '--repo', REPO, '--ruleset-id', '42'])).toBe(`PUT\trepos/${REPO}/rulesets/42\tbody`);
  });
});

// ---- shell wrapper, with a stub gh on PATH ---------------------------------

const PASSING: Record<string, string> = {
  rulesets: `200 OK\n\n[{"id":42,"name":${JSON.stringify(RULESET_NAME)}}]`,
  'rulesets/42': `200 OK\n\n${JSON.stringify({ id: 42, ...rulesetBody() })}`,
  'vulnerability-alerts': '204 No Content\n\n',
  'automated-security-fixes': '200 OK\n\n{"enabled":true,"paused":false}',
  'private-vulnerability-reporting': '200 OK\n\n{"enabled":true}',
  'code-scanning/default-setup': '200 OK\n\n{"state":"configured","languages":["actions","javascript-typescript"]}',
  'immutable-releases': '200 OK\n\n{"enabled":true,"enforced_by_owner":false}',
  'actions/permissions/workflow': '200 OK\n\n{"default_workflow_permissions":"read","can_approve_pull_request_reviews":false}',
};
const FAILING: Record<string, string> = {
  rulesets: '200 OK\n\n[]',
  'vulnerability-alerts': '404 Not Found\n\n{"message":"Not Found"}',
  'automated-security-fixes': '200 OK\n\n{"enabled":false,"paused":false}',
  'private-vulnerability-reporting': '200 OK\n\n{"enabled":false}',
  'code-scanning/default-setup': '200 OK\n\n{"state":"not-configured","languages":["actions","javascript-typescript"]}',
  'immutable-releases': '200 OK\n\n{"enabled":false,"enforced_by_owner":false}',
  'actions/permissions/workflow': '403 Forbidden\n\n{"message":"Resource not accessible by integration"}',
};

const STUB_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STUB_DIR/calls.log"
if [ "$1" = auth ]; then exit 0; fi
if [ "$1 $2 $3 $4" = "api -X GET user" ]; then echo fixture-owner; exit 0; fi
if [ "$1 $2 $3 $4" = "api -X GET -i" ]; then
  f="$STUB_DIR/r/$(printf '%s' "\${5#repos/${REPO}/}" | tr '/' '_')"
  if [ -f "$f" ]; then printf 'HTTP/2.0 '; cat "$f"; else printf 'HTTP/2.0 404 Not Found\\n\\n{"message":"Not Found"}'; fi
  exit 0
fi
cat >/dev/null 2>&1 || true
exit 0
`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function runScript(responses: Record<string, string>, args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'bia-sec-'));
  dirs.push(dir);
  spawnSync('mkdir', ['-p', join(dir, 'bin'), join(dir, 'r')]);
  writeFileSync(join(dir, 'bin', 'gh'), STUB_GH);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
  for (const [k, v] of Object.entries(responses)) writeFileSync(join(dir, 'r', k.replace(/\//g, '_')), v);
  writeFileSync(join(dir, 'calls.log'), '');
  // detached: the script runs in a new session with no controlling terminal, so
  // /dev/tty cannot be opened and no confirmation can be given (even when the
  // test itself runs in a terminal).
  const child = spawn('bash', [SCRIPT, '--repo', REPO, ...args], {
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, STUB_DIR: dir, HOME: dir },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr.on('data', (d: Buffer) => (err += d.toString()));
  const status = await new Promise<number | null>((res) => child.on('close', (code) => res(code)));
  const calls = readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean);
  return { status, out, err, calls, writes: calls.filter((c) => c.startsWith('api') && !/^api -X GET /.test(c)) };
}

// Each run starts Node a few dozen times; allow for a loaded CI machine.
describe('scripts/admin/repo-security.sh (stub gh)', { timeout: 60_000 }, () => {
  it('is valid bash', () => {
    expect(spawnSync('bash', ['-n', SCRIPT]).status).toBe(0);
  });

  it('dry run by default: prints the plan and current state, sends only GETs', async () => {
    const r = await runScript(FAILING, []);
    expect(r.status).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain('No setting is changed in this mode.');
    expect(r.out).toContain(`planned:  gh api -X POST repos/${REPO}/rulesets`);
    expect(r.out).toContain(`planned:  gh api -X PATCH repos/${REPO}/code-scanning/default-setup`);
    expect(r.out).toContain('7 of 7 change(s) not in place');
  });

  it('--verify prints a PASS table and exits 0 when everything is in place', async () => {
    const r = await runScript(PASSING, ['--verify']);
    expect(r.status).toBe(0);
    expect(r.writes).toEqual([]);
    for (const c of CHANGES) expect(r.out).toMatch(new RegExp(`\\| ${c.id} \\| PASS \\|`));
    expect(r.out).toContain('0 of 7 change(s) not in place');
  });

  it('--verify exits 1 and reports FAIL / UNAVAILABLE rows', async () => {
    const r = await runScript(FAILING, ['--verify']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/\| ruleset-main \| FAIL \|/);
    expect(r.out).toMatch(/\| actions-token-permissions \| UNAVAILABLE \|/);
  });

  it('--apply without a terminal to confirm on never writes', async () => {
    const r = await runScript(FAILING, ['--apply']);
    expect(r.writes).toEqual([]);
    expect(r.err).toContain('No terminal to confirm on');
  });

  it('--apply proposes nothing when every setting already passes (idempotent)', async () => {
    const r = await runScript(PASSING, ['--apply']);
    expect(r.status).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).not.toContain('planned:  gh api');
  });

  it('rejects unknown options and change ids', async () => {
    expect((await runScript(PASSING, ['--force'])).status).toBe(2);
    expect((await runScript(PASSING, ['--only', 'nope'])).status).toBe(2);
  });
});
