/**
 * Read-only repository security audit (#46): the GET-only guard, `gh api -i`
 * parsing and classification, with synthetic responses only (no network).
 */
import { describe, expect, it } from 'vitest';
import {
  AUDIT_ENDPOINTS,
  assertReadOnlyGhArgs,
  classifyResponse,
  endpointPath,
  ghGetArgs,
  parseGhInclude,
  toMarkdown,
  type AuditRow,
} from '../../scripts/repo-security-audit.mjs';

const REPO = 'fixture-owner/fixture-repo';
const one = (key: string, status: number, body: unknown): AuditRow => {
  const rows = classifyResponse(key, { status, body }, `repos/${REPO}/x`);
  expect(rows).toHaveLength(1);
  return rows[0]!;
};

describe('read-only guard', () => {
  it('builds explicit GET calls only', () => {
    expect(ghGetArgs(`repos/${REPO}/rulesets`)).toEqual(['api', '-X', 'GET', '-i', `repos/${REPO}/rulesets`]);
  });

  it.each([
    [['api', '-X', 'PUT', 'repos/x/y/vulnerability-alerts']],
    [['api', '-X', 'GET', '-X', 'DELETE', 'repos/x/y']],
    [['api', '--method', 'PATCH', 'repos/x/y']],
    [['api', '--method=POST', 'repos/x/y']],
    [['api', '-X', 'GET', '-f', 'enabled=true', 'repos/x/y']],
    [['api', '-X', 'GET', '-Fenabled=true', 'repos/x/y']],
    [['api', '-X', 'GET', '--input', 'body.json', 'repos/x/y']],
    [['api', '-X', 'GET', '--raw-field=a=b', 'repos/x/y']],
    [['api', '-XPOST', 'repos/x/y']],
    [['api', 'repos/x/y']],
    [['repo', 'edit', '--enable-auto-merge']],
  ])('refuses non-GET or body-carrying arguments %j', (args) => {
    expect(() => assertReadOnlyGhArgs(args)).toThrow(/read-only|GET|gh api/);
  });

  it('refuses paths that could be read as options', () => {
    expect(() => ghGetArgs('--method=PUT')).toThrow();
    expect(() => ghGetArgs('repos/x/y -X PUT')).toThrow();
  });

  it('validates repository and branch names', () => {
    const ep = AUDIT_ENDPOINTS.find((e) => e.key === 'branch_protection')!;
    expect(endpointPath(ep, REPO, 'main')).toBe(`repos/${REPO}/branches/main/protection`);
    expect(() => endpointPath(ep, 'not a repo')).toThrow();
    expect(() => endpointPath(ep, REPO, '../../x')).toThrow();
  });
});

describe('gh api -i parsing', () => {
  it('reads status and JSON body', () => {
    expect(parseGhInclude('HTTP/2.0 200 OK\nContent-Type: application/json\n\n{"enabled":false}')).toEqual({ status: 200, body: { enabled: false } });
    expect(parseGhInclude('HTTP/1.1 404 Not Found\r\nX-A: b\r\n\r\n{"message":"Branch not protected"}')).toEqual({ status: 404, body: { message: 'Branch not protected' } });
  });

  it('handles empty bodies and garbage', () => {
    expect(parseGhInclude('HTTP/2.0 204 No Content\nX-A: b\n\n')).toEqual({ status: 204, body: undefined });
    expect(parseGhInclude('')).toEqual({ status: 0, body: undefined });
  });
});

describe('classification', () => {
  it('reads security_and_analysis from the repository', () => {
    const rows = classifyResponse(
      'repo',
      {
        status: 200,
        body: {
          visibility: 'public',
          default_branch: 'main',
          delete_branch_on_merge: false,
          web_commit_signoff_required: false,
          security_and_analysis: { secret_scanning: { status: 'enabled' }, secret_scanning_push_protection: { status: 'enabled' }, dependabot_security_updates: { status: 'disabled' } },
        },
      },
      `repos/${REPO}`,
    );
    const by = Object.fromEntries(rows.map((r) => [r.setting, r.state]));
    expect(by).toMatchObject({
      Visibility: 'info',
      'Secret scanning': 'enabled',
      'Secret scanning push protection': 'enabled',
      'Dependabot security updates': 'disabled',
      'Secret scanning validity checks': 'unknown',
      'Delete head branches on merge': 'disabled',
    });
  });

  it('marks security_and_analysis as unavailable when the token cannot see it', () => {
    const rows = classifyResponse('repo', { status: 200, body: { visibility: 'public' } }, `repos/${REPO}`);
    expect(rows.find((r) => r.setting === 'Secret scanning')!.state).toBe('unavailable');
  });

  it('branch protection and rulesets', () => {
    expect(one('branch_protection', 404, { message: 'Branch not protected' }).state).toBe('disabled');
    expect(one('branch_protection', 403, { message: 'Resource not accessible by integration' }).state).toBe('unavailable');
    expect(one('branch_protection', 200, { required_status_checks: { contexts: ['checks'] } })).toMatchObject({ state: 'enabled', detail: expect.stringContaining('checks') });
    expect(one('rulesets', 200, []).state).toBe('disabled');
    expect(one('rulesets', 200, [{ id: 1 }]).state).toBe('enabled');
    const [flag, checks] = classifyResponse('branch', { status: 200, body: { protected: false, protection: { required_status_checks: { contexts: [], enforcement_level: 'off' } } } }, 'x');
    expect([flag!.state, checks!.state]).toEqual(['disabled', 'disabled']);
  });

  it('vulnerability alerts use 204/404 semantics', () => {
    expect(one('vulnerability_alerts', 204, undefined).state).toBe('enabled');
    expect(one('vulnerability_alerts', 404, undefined).state).toBe('disabled');
    expect(one('vulnerability_alerts', 403, { message: 'not permitted' }).state).toBe('unavailable');
  });

  it('distinguishes "disabled" from "cannot read" on 403', () => {
    expect(one('dependabot_alerts', 403, { message: 'Dependabot alerts are disabled for this repository.' }).state).toBe('disabled');
    expect(one('dependabot_alerts', 403, { message: 'Resource not accessible by integration' }).state).toBe('unavailable');
    expect(one('code_scanning_alerts', 404, { message: 'no analysis found' }).state).toBe('disabled');
    expect(one('secret_scanning_alerts', 404, { message: 'Secret scanning is disabled on this repository.' }).state).toBe('disabled');
  });

  it('feature flags, actions and releases', () => {
    expect(one('private_vulnerability_reporting', 200, { enabled: true }).state).toBe('enabled');
    expect(one('code_scanning_default_setup', 200, { state: 'not-configured' }).state).toBe('disabled');
    expect(one('code_scanning_default_setup', 200, { state: 'configured' }).state).toBe('enabled');
    expect(one('immutable_releases', 200, { enabled: false, enforced_by_owner: false }).state).toBe('disabled');
    expect(one('actions_workflow_permissions', 200, { default_workflow_permissions: 'read' }).state).toBe('enabled');
    expect(one('actions_workflow_permissions', 200, { default_workflow_permissions: 'write' }).state).toBe('disabled');
    expect(one('releases', 200, []).state).toBe('disabled');
    expect(one('environments', 500, {}).state).toBe('unknown');
  });

  it('detects in-repo configuration files', () => {
    expect(one('github_dir', 200, [{ name: 'workflows' }, { name: 'dependabot.yml' }]).state).toBe('enabled');
    expect(one('github_dir', 200, [{ name: 'workflows' }]).state).toBe('disabled');
    const wf = classifyResponse('workflows_dir', { status: 200, body: [{ name: 'ci.yml' }, { name: 'dependency-review.yml' }] }, 'x');
    expect(wf.map((r) => r.state)).toEqual(['enabled', 'disabled', 'disabled']);
  });

  it('every endpoint has a classifier', () => {
    for (const e of AUDIT_ENDPOINTS) {
      for (const r of classifyResponse(e.key, { status: 403, body: { message: 'forbidden' } }, 'x')) expect(['unavailable', 'unknown', 'disabled']).toContain(r.state);
      expect(classifyResponse(e.key, { status: 0, body: undefined }, 'x').every((r) => !r.detail.includes('no classifier'))).toBe(true);
    }
  });

  it('renders a Markdown table with escaped cells', () => {
    const md = toMarkdown([{ setting: 'A|B', state: 'enabled', detail: 'x\ny', endpoint: 'repos/o/r', status: 200 }], { repo: REPO, date: '2026-12-19' });
    expect(md).toContain('| A\\|B | enabled | x y | `repos/o/r` | 200 |');
  });
});
