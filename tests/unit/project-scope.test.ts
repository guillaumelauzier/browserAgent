import { describe, expect, it } from 'vitest';
import { changesStateWhenOpened, decideScope, excludedBy, parseScopeUrl, resolvePage, resolveRepository, type ScopeRequest } from '../../src/projects/scope';
import type { ScopeAction } from '../../src/projects/types';
import { findConflicts, validateConfig } from '../../src/projects/validate';
import { config, FIVE, NAMES, profile, rawConfig } from '../projectFixtures';

/** #344: which project a page belongs to and what may happen there. Pure decisions, synthetic hosts. */

const code = (d: { ok: boolean; code?: string }) => (d.ok ? 'ok' : d.code);
const decide = (req: ScopeRequest, granted?: ScopeAction[], profiles = FIVE) => code(decideScope(profiles, req, granted));
const problems = (raw: unknown) => {
  const v = validateConfig(raw);
  return v.ok ? [] : v.problems.map((p) => p.path);
};

describe('page → one project and environment', () => {
  it('resolves every domain of five projects to its own project and environment', () => {
    for (const n of NAMES) {
      expect(decideScope(FIVE, { url: `https://${n}.example.test/pricing?page=2`, action: 'observe' })).toEqual({ ok: true, projectId: `prj_${n}`, environmentId: 'production', action: 'observe' });
      expect(decideScope(FIVE, { url: `https://${n}-shop.example.test/`, action: 'observe' })).toMatchObject({ projectId: `prj_${n}`, environmentId: 'production' });
      expect(decideScope(FIVE, { url: `https://staging-${n}.example.test:8443/`, action: 'observe' })).toMatchObject({ projectId: `prj_${n}`, environmentId: 'staging' });
    }
  });

  it.each([
    ['a longer host that starts with ours', 'https://alpha.example.test.evil.test/', 'OUT_OF_SCOPE'],
    ['a longer host that ends with ours', 'https://notalpha.example.test/', 'OUT_OF_SCOPE'],
    ['a subdomain nobody included', 'https://www.alpha.example.test/', 'OUT_OF_SCOPE'],
    ['the parent domain', 'https://example.test/', 'OUT_OF_SCOPE'],
    ['a Cyrillic look-alike', 'https://\u0430lpha.example.test/', 'OUT_OF_SCOPE'],
    ['another port', 'https://alpha.example.test:8443/', 'OUT_OF_SCOPE'],
    ['staging without its port', 'https://staging-alpha.example.test/', 'OUT_OF_SCOPE'],
    ['another scheme', 'http://alpha.example.test/', 'OUT_OF_SCOPE'],
    ['our host as the user name', 'https://alpha.example.test@evil.test/', 'INVALID_URL'],
    ['a user name on our host', 'https://someone@alpha.example.test/', 'INVALID_URL'],
    ['an empty user name', 'https://@alpha.example.test/', 'INVALID_URL'],
    ['a trailing dot', 'https://alpha.example.test./', 'INVALID_URL'],
    ['a backslash', 'https://alpha.example.test\\@evil.test/', 'INVALID_URL'],
    ['a hidden line break', 'https://alpha.example\n.test/', 'INVALID_URL'],
    ['script', 'javascript:alert(1)', 'INVALID_URL'],
    ['a file', 'file:///alpha.example.test/', 'INVALID_URL'],
    ['a blob of our origin', 'blob:https://alpha.example.test/1', 'INVALID_URL'],
    ['a browser page', 'chrome://settings/', 'INVALID_URL'],
    ['a manual-only site', 'https://www.linkedin.com/in/fictional', 'MANUAL_ONLY'],
    ['nothing', '', 'INVALID_URL'],
  ])('refuses %s', (_name, url, expected) => {
    expect(decide({ url, action: 'observe' })).toBe(expected);
  });

  it('treats the default port and host case as the same site', () => {
    expect(decide({ url: 'https://ALPHA.example.test:443/', action: 'observe' })).toBe('ok');
  });

  it('includes subdomains only when asked, with the same scheme and port', () => {
    const p = profile('alpha', {}, { environments: [{ id: 'production', label: 'P', kind: 'production', sites: [{ origin: 'https://alpha.example.test', includeSubdomains: true }], excludedPaths: [] }] });
    const at = (url: string) => decide({ url, action: 'observe' }, [], [p]);
    expect(at('https://www.alpha.example.test/')).toBe('ok');
    expect(at('https://a.b.alpha.example.test/')).toBe('ok');
    expect(at('https://notalpha.example.test/')).toBe('OUT_OF_SCOPE');
    expect(at('https://alpha.example.test.evil.test/')).toBe('OUT_OF_SCOPE');
    expect(at('http://www.alpha.example.test/')).toBe('OUT_OF_SCOPE');
    expect(at('https://www.alpha.example.test:8443/')).toBe('OUT_OF_SCOPE');
  });

  it('refuses an origin two active projects claim, whichever comes first, and ignores inactive ones', () => {
    const sites = { environments: rawConfig('alpha').environments };
    const twin = profile('beta', {}, sites);
    expect(decide({ url: 'https://alpha.example.test/', action: 'observe' }, [], [FIVE[0]!, twin])).toBe('AMBIGUOUS_ORIGIN');
    expect(decide({ url: 'https://alpha.example.test/', action: 'observe' }, [], [twin, FIVE[0]!])).toBe('AMBIGUOUS_ORIGIN');
    expect(resolvePage([FIVE[0]!, { ...twin, active: false }], 'https://alpha.example.test/')).toMatchObject({ ok: true, project: { id: 'prj_alpha' } });
    expect(decide({ url: 'https://alpha.example.test/', action: 'observe' }, [], [{ ...FIVE[0]!, active: false }])).toBe('OUT_OF_SCOPE');
  });

  it('refuses a subdomain rule that reaches into another project', () => {
    const wide = profile('beta', {}, { environments: [{ id: 'production', label: 'P', kind: 'production', sites: [{ origin: 'https://example.test', includeSubdomains: true }], excludedPaths: [] }] });
    expect(decide({ url: 'https://alpha.example.test/', action: 'observe' }, [], [FIVE[0]!, wide])).toBe('AMBIGUOUS_ORIGIN');
  });

  it('resolves accounts and repositories to one project or refuses', () => {
    const at = { url: 'https://alpha.example.test/', action: 'observe' as const };
    expect(decide({ ...at, accountRef: 'alpha-editor' })).toBe('ok');
    expect(decide({ ...at, accountRef: 'beta-editor' })).toBe('ACCOUNT_MISMATCH');
    expect(decide({ ...at, accountRef: 'unknown' })).toBe('ACCOUNT_MISMATCH');
    const twin = profile('beta', {}, { roles: rawConfig('alpha').roles, repository: 'Synthetic-Alpha/Site' });
    expect(decide({ ...at, accountRef: 'alpha-editor' }, [], [FIVE[0]!, twin])).toBe('AMBIGUOUS_ACCOUNT');
    expect(resolveRepository(FIVE, 'prj_alpha')).toEqual({ ok: true, repository: 'synthetic-alpha/site' });
    expect(resolveRepository([FIVE[0]!, twin], 'prj_alpha')).toMatchObject({ code: 'AMBIGUOUS_REPOSITORY' });
    expect(resolveRepository(FIVE, 'prj_other')).toMatchObject({ code: 'NO_DESTINATION' });
  });
});

describe('redirects', () => {
  const from = 'https://alpha.example.test/go';
  it.each([
    ['stays in the environment', 'https://alpha-shop.example.test/', 'ok'],
    ['lands in another project', 'https://beta.example.test/', 'REDIRECT_OUT_OF_SCOPE'],
    ['lands in staging', 'https://staging-alpha.example.test:8443/', 'REDIRECT_OUT_OF_SCOPE'],
    ['lands outside', 'https://alpha.example.test.evil.test/', 'REDIRECT_OUT_OF_SCOPE'],
    ['lands on an excluded page', 'https://alpha.example.test/admin', 'EXCLUDED_PATH'],
  ])('%s', (_name, url, expected) => {
    expect(decide({ url, action: 'observe', redirectedFrom: from })).toBe(expected);
  });
  it('refuses when the start was outside, even if it lands inside', () => {
    expect(decide({ url: from, action: 'observe', redirectedFrom: 'https://evil.test/' })).toBe('REDIRECT_OUT_OF_SCOPE');
  });
});

describe('what production and staging allow', () => {
  const prod = 'https://alpha.example.test/';
  const staging = 'https://staging-alpha.example.test:8443/';
  it('production observes, captures and opens safe pages; nothing else, even when changes were granted', () => {
    expect((['observe', 'navigate', 'capture', 'interact', 'mutate'] as const).map((action) => decide({ url: prod, action }, ['mutate']))).toEqual(['ok', 'ok', 'ok', 'ACTION_NOT_ALLOWED', 'ACTION_NOT_ALLOWED']);
  });
  it('changes need the grant of this run in every environment that allows them', () => {
    expect(decide({ url: staging, action: 'mutate' })).toBe('AUTHORIZATION_REQUIRED');
    expect(decide({ url: staging, action: 'mutate' }, ['mutate'])).toBe('ok');
    const open = profile('alpha', {}, { environments: [{ id: 'production', label: 'P', kind: 'production', sites: [{ origin: 'https://alpha.example.test' }], excludedPaths: [], allow: ['observe', 'mutate'] }] });
    expect(decide({ url: prod, action: 'mutate' }, [], [open])).toBe('AUTHORIZATION_REQUIRED');
    expect(decide({ url: prod, action: 'mutate' }, ['mutate'], [open])).toBe('ok');
  });
  it.each(['/logout', '/sign-out', '/account/delete', '/items/5/remove.php', '/%6Cogout', '/x?action=delete', '/x?logout=1', '/#/logout', '/delete-account'])('opening %s is a change, not navigation', (path) => {
    expect(changesStateWhenOpened(new URL(path, prod))).toBe(true);
    expect(decide({ url: new URL(path, prod).href, action: 'navigate' })).toBe('ACTION_NOT_ALLOWED');
    expect(decide({ url: new URL(path, staging).href, action: 'navigate' })).toBe('AUTHORIZATION_REQUIRED');
    expect(decideScope(FIVE, { url: new URL(path, staging).href, action: 'navigate' }, ['mutate'])).toMatchObject({ ok: true, action: 'mutate' });
  });
  it.each(['/blog/how-to-remove-stains', '/deleted-scenes', '/catalogue?page=2', '/login'])('%s is ordinary navigation', (path) => {
    expect(decide({ url: new URL(path, prod).href, action: 'navigate' })).toBe('ok');
  });
});

describe('excluded paths', () => {
  const excluded = ['/admin', '/users/*/edit'];
  it.each(['/admin', '/admin/', '/admin/x', '/ADMIN', '//admin', '/%61dmin', '/%2561dmin', '/public/%2e%2e/admin', '/public/..%2Fadmin', '/admin/..%2Fpublic', '/admin;v=1/x', '/%zz/..%2fadmin', '/#/admin/users', '/#!/admin', '/users/7/edit', '/users/7/edit/photo'])('%s is excluded', (path) => {
    expect(excludedBy(new URL(`https://alpha.example.test${path}`), excluded)).toBeDefined();
  });
  it.each(['/', '/administrator', '/help/admin', '/users/7', '/users/edit', '/#admin', '/x?next=/admin'])('%s is not', (path) => {
    expect(excludedBy(new URL(`https://alpha.example.test${path}`), excluded)).toBeUndefined();
  });
});

describe('configuration checks', () => {
  it('fills safe defaults and keeps separate staging and production policies', () => {
    const c = config('alpha');
    expect(c.environments.map((e) => [e.kind, e.allow])).toEqual([
      ['production', ['observe', 'navigate', 'capture']],
      ['staging', ['observe', 'navigate', 'capture', 'interact', 'mutate']],
    ]);
  });
  const site = (origin: string, includeSubdomains?: boolean) => rawConfig('alpha', { environments: [{ id: 'p', label: 'P', kind: 'production', sites: [{ origin, ...(includeSubdomains && { includeSubdomains }) }] }] });
  it.each(['alpha.example.test', 'https://alpha.example.test/path', 'https://user@alpha.example.test', 'https://alpha.example.test.', 'ftp://alpha.example.test', 'https://\u0430lpha.example.test', 'https://www.linkedin.com', 'https://*.example.test/x'])('refuses the site %s', (origin) => {
    expect(problems(site(origin))).toContain('environments[0].sites[0]');
  });
  it.each(['https://test', 'https://co.uk', 'https://github.io', 'http://127.0.0.1:4173'])('refuses subdomains of %s', (origin) => {
    expect(problems(site(origin, true))).toContain('environments[0].sites[0]');
  });
  it('stores references, never credentials, addresses or ids', () => {
    expect(problems(rawConfig('alpha', { password: 'x' }))).toEqual(['project']);
    expect(problems(rawConfig('alpha', { roles: [{ id: 'editor', label: 'Editor', password: 'x' }] }))).toEqual(['roles[0]']);
    expect(problems(rawConfig('alpha', { roles: [{ id: 'editor', label: 'Editor', accountRef: 'someone@example.test' }] }))).toEqual(['roles[0].accountRef']);
    expect(problems(rawConfig('alpha', { roles: [{ id: 'editor', label: 'someone@example.test' }] }))).toEqual(['roles[0].label']);
    expect(problems(rawConfig('alpha', { worksheets: [{ ref: 'A'.repeat(44), label: 'x' }] }))).toEqual(['worksheets[0].ref']);
  });
  it('refuses environments that overlap, unknown actions, and limits out of range', () => {
    const env = (id: string, origin: string, includeSubdomains = false) => ({ id, label: id, kind: 'test', sites: [{ origin, includeSubdomains }] });
    expect(problems(rawConfig('alpha', { environments: [env('a', 'https://example.test', true), env('b', 'https://staging.example.test')] }))).toEqual(['environments']);
    expect(problems(rawConfig('alpha', { environments: [{ ...env('a', 'https://example.test'), allow: ['observe', 'admin'] }] }))).toEqual(['environments[0].allow']);
    expect(problems(rawConfig('alpha', { limits: { maxPages: 0 } }))).toEqual(['limits.maxPages']);
    expect(problems(rawConfig('alpha', { limits: { maxPages: 1e9 } }))).toEqual(['limits.maxPages']);
    expect(problems(rawConfig('alpha', { repository: 'https://example.test/a/b' }))).toEqual(['repository']);
    expect(problems(null).length).toBeGreaterThan(0);
  });
  it('keeps a customer profile version as opaque text', () => {
    const icp = (version: unknown) => ({ icp: [{ id: 'buyers', version }] });
    for (const v of ['007', '2026-12-23T10:00:00Z', 'a'.repeat(64), 'V2:Draft']) expect(config('alpha', icp(v)).icp).toEqual([{ id: 'buyers', version: v }]);
    for (const v of [2, '', ' v2', 'v2 ', 'a|b', 'a\nb', null]) expect(problems(rawConfig('alpha', icp(v)))).toEqual(['icp[0].version']);
  });
  it('names everything two active projects would share', () => {
    expect(findConflicts('new', config('alpha'), FIVE).map((p) => p.path)).toEqual(['name', 'environments', 'environments', 'environments', 'repository', 'roles', 'worksheets']);
    expect(findConflicts('prj_alpha', config('alpha'), FIVE)).toEqual([]);
  });
  it('parses only addresses that mean what they show', () => {
    expect(parseScopeUrl('https://alpha.example.test/a@b')).toMatchObject({ ok: true });
    expect(parseScopeUrl({ href: 'https://alpha.example.test/' })).toMatchObject({ code: 'INVALID_URL' });
  });
});
