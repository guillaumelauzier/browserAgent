/**
 * Supervised mode asks once before the model opens a site the task has not
 * been on (owner decision 2026-12-20, "Ask for new sites"). The rule is the
 * task navigation scope of #46 audit PI-1 (src/security/policy/navigationScope.ts);
 * these tests pin it for supervised mode. Pure policy tests, synthetic
 * addresses only.
 */
import { describe, expect, it } from 'vitest';
import { classifyAction, type PolicyContext } from '../../src/security/policy/SecurityPolicy';
import { withKnownHost, type NavigationScope } from '../../src/security/policy/navigationScope';
import type { BrowserAction } from '../../src/shared/types/actions';

const scope = (...hosts: string[]): NavigationScope => ({ knownHosts: hosts.reduce<string[]>((l, h) => withKnownHost(l, h), []) });
const base: PolicyContext = { url: 'https://example.com/', initiator: 'agent', mode: 'supervised', domainPolicy: { mode: 'open', allow: [], block: [] }, navigationScope: scope('https://example.com/start') };
const nav = (url: string): BrowserAction => ({ type: 'navigate', url });
const tab = (url: string): BrowserAction => ({ type: 'openTab', url });
const decide = (action: BrowserAction, ctx: Partial<PolicyContext> = {}) => classifyAction(action, { ...base, url: (action as { url: string }).url, ...ctx });
const NEW_SITE = /a site this task has not visited/;

describe('supervised mode: an agent navigation to a new site needs approval', () => {
  it.each([['navigate', nav], ['openTab', tab]] as const)('%s to a new site asks, naming the site', (_n, make) => {
    const d = decide(make('https://other.example.org/page'));
    expect(d).toMatchObject({ level: 'sensitive', requiresApproval: true });
    expect(d.reasons.join(' ')).toMatch(NEW_SITE);
    expect(d.reasons.join(' ')).toContain('other.example.org');
  });

  it('the same site is not asked, whatever the path', () => {
    expect(decide(nav('https://example.com/other/page?q=1'))).toMatchObject({ level: 'low', requiresApproval: false, reasons: [] });
    expect(decide(tab('https://example.com/'))).toMatchObject({ level: 'low', requiresApproval: false });
  });

  it('www and the bare host are the same site, both ways', () => {
    expect(decide(nav('https://www.example.com/'))).toMatchObject({ requiresApproval: false });
    expect(decide(nav('https://example.com/'), { navigationScope: scope('https://www.example.com/') })).toMatchObject({ requiresApproval: false });
  });

  it('subdomain rule: a subdomain or the parent of a visited site is the same site; a sibling subdomain or a look-alike is new', () => {
    expect(decide(nav('https://docs.example.com/'))).toMatchObject({ requiresApproval: false });
    expect(decide(nav('https://example.com/'), { navigationScope: scope('https://docs.example.com/') })).toMatchObject({ requiresApproval: false });
    expect(decide(nav('https://api.example.com/'), { navigationScope: scope('https://docs.example.com/') })).toMatchObject({ level: 'sensitive', requiresApproval: true });
    expect(decide(nav('https://example.com.example.test/'))).toMatchObject({ requiresApproval: true });
    expect(decide(nav('https://notexample.com/'))).toMatchObject({ requiresApproval: true });
  });

  it('a blocked domain is still refused, never turned into an approval prompt, and the refusal is not mixed with the new-site reason', () => {
    const d = decide(nav('https://blocked.example.org/'), { domainPolicy: { mode: 'open', allow: [], block: ['blocked.example.org'] } });
    expect(d).toMatchObject({ level: 'blocked', requiresApproval: false });
    expect(d.reasons.join(' ')).not.toMatch(NEW_SITE);
    const off = decide(tab('https://elsewhere.example.org/'), { domainPolicy: { mode: 'allowlist', allow: ['example.com'], block: [] } });
    expect(off).toMatchObject({ level: 'blocked', requiresApproval: false });
    expect(off.reasons.join(' ')).not.toMatch(NEW_SITE);
  });

  it.each(['https://www.linkedin.com/in/synthetic-example', 'https://lnkd.in/example0000'])('LinkedIn is still refused (manual-only), never asked: %s', (url) => {
    for (const make of [nav, tab]) {
      const d = decide(make(url));
      expect(d).toMatchObject({ level: 'blocked', requiresApproval: false });
      expect(d.reasons.join(' ')).toMatch(/manual-only/);
      expect(d.reasons.join(' ')).not.toMatch(NEW_SITE);
    }
  });

  it('a browser-internal address is still refused', () => {
    expect(decide(nav('chrome://settings/'))).toMatchObject({ level: 'blocked', requiresApproval: false });
  });
});

describe('the other modes and callers', () => {
  it('assisted mode asks as before (every non-read action), new site or not', () => {
    expect(decide(nav('https://example.com/x'), { mode: 'assisted' })).toMatchObject({ level: 'low', requiresApproval: true });
    expect(decide(nav('https://other.example.org/'), { mode: 'assisted' })).toMatchObject({ requiresApproval: true });
  });

  it('autonomous mode never asks about a new site (owner decision 2026-12-20); blocked and manual-only sites stay refused', () => {
    expect(decide(nav('https://example.com/x'), { mode: 'autonomous' })).toMatchObject({ level: 'low', requiresApproval: false });
    expect(decide(nav('https://other.example.org/'), { mode: 'autonomous' })).toMatchObject({ level: 'low', requiresApproval: false });
    expect(decide(nav('https://www.linkedin.com/in/someone'), { mode: 'autonomous' })).toMatchObject({ level: 'blocked' });
  });

  it('the owner (user), a saved workflow step and a caller without a task scope are not asked', () => {
    expect(decide(nav('https://other.example.org/'), { initiator: 'user' })).toMatchObject({ requiresApproval: false });
    expect(decide(nav('https://other.example.org/'), { initiator: 'workflow' })).toMatchObject({ requiresApproval: false });
    const { navigationScope: _omit, ...noScope } = base;
    expect(classifyAction(nav('https://other.example.org/'), { ...noScope, url: 'https://other.example.org/' })).toMatchObject({ requiresApproval: false });
  });

  it('other actions on a page of another site are not affected', () => {
    expect(classifyAction({ type: 'click', target: { name: 'Next' } }, { ...base, url: 'https://other.example.org/' })).toMatchObject({ level: 'low', requiresApproval: false });
    expect(classifyAction({ type: 'back' }, { ...base, url: 'https://other.example.org/' })).toMatchObject({ requiresApproval: false });
  });
});
