import { describe, expect, it } from 'vitest';
import { checkDomain, classifyAction, type PolicyContext } from '../../src/security/policy/SecurityPolicy';
import type { ResolvedElement } from '../../src/shared/types/results';

const base: PolicyContext = { url: 'https://example.com/', initiator: 'agent', mode: 'supervised', domainPolicy: { mode: 'open', allow: [], block: [] } };

function el(p: Partial<ResolvedElement>): ResolvedElement {
  return { ref: 'e1', role: 'button', name: '', tag: 'button', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 1, height: 1 }, ...p };
}

describe('checkDomain', () => {
  it('blocklist wins over allowlist', () => {
    const v = checkDomain('https://a.example.com', { mode: 'allowlist', allow: ['example.com'], block: ['a.example.com'] });
    expect(v.allowed).toBe(false);
  });
  it('allowlist mode rejects unlisted domains', () => {
    expect(checkDomain('https://other.com', { mode: 'allowlist', allow: ['example.com'], block: [] }).allowed).toBe(false);
    expect(checkDomain('https://www.example.com', { mode: 'allowlist', allow: ['example.com'], block: [] }).allowed).toBe(true);
  });
  it('rejects restricted pages', () => {
    expect(checkDomain('chrome://settings', base.domainPolicy).allowed).toBe(false);
  });
});

describe('classifyAction', () => {
  it('routine click is low risk and needs no approval in supervised mode', () => {
    const d = classifyAction({ type: 'click', target: { name: 'Next' } }, { ...base, target: el({ name: 'Next page' }) });
    expect(d).toMatchObject({ level: 'low', requiresApproval: false });
  });

  it.each(['Send', 'Delete account', 'Place order', 'Buy now', 'Confirm transfer', 'Unsubscribe'])('click on "%s" is sensitive', (name) => {
    const d = classifyAction({ type: 'click', target: { name } }, { ...base, mode: 'autonomous', target: el({ name }) });
    expect(d.level).toBe('sensitive');
    expect(d.requiresApproval).toBe(true);
  });

  it('does not flag words that merely contain sensitive substrings', () => {
    const d = classifyAction({ type: 'click', target: { name: 'Postal code help' } }, { ...base, target: el({ name: 'Postal code help', type: 'button' }) });
    expect(d.level).toBe('low');
  });

  it('default-type buttons outside a form are not treated as submit', () => {
    const d = classifyAction({ type: 'click', target: { name: 'Increment' } }, { ...base, target: el({ name: 'Increment', type: 'submit', inForm: false }) });
    expect(d.level).toBe('low');
  });

  it('submit buttons are sensitive even with neutral labels', () => {
    const d = classifyAction({ type: 'click', target: { name: 'Go' } }, { ...base, target: el({ name: 'Go', type: 'submit', inForm: true }) });
    expect(d.level).toBe('sensitive');
  });

  it('typing into a password field is blocked', () => {
    const d = classifyAction({ type: 'type', target: { label: 'Password' }, text: 'x' }, { ...base, target: el({ role: 'textbox', tag: 'input', sensitiveField: 'password' }) });
    expect(d.level).toBe('blocked');
    expect(d.requiresApproval).toBe(false);
  });

  it('type + Enter is sensitive', () => {
    expect(classifyAction({ type: 'type', target: { label: 'Search' }, text: 'x', pressEnter: true }, base).level).toBe('sensitive');
  });

  it('assisted mode requires approval for agent actions but not reads', () => {
    const ctx = { ...base, mode: 'assisted' as const };
    expect(classifyAction({ type: 'scroll', direction: 'down' }, ctx).requiresApproval).toBe(true);
    expect(classifyAction({ type: 'snapshot' }, ctx).requiresApproval).toBe(false);
    expect(classifyAction({ type: 'scroll', direction: 'down' }, { ...ctx, initiator: 'user' }).requiresApproval).toBe(false);
  });

  it('user-initiated sensitive actions still need approval', () => {
    const d = classifyAction({ type: 'click', target: { name: 'Delete' } }, { ...base, initiator: 'user', target: el({ name: 'Delete' }) });
    expect(d.requiresApproval).toBe(true);
  });

  it('LinkedIn is manual-only: navigation, new tabs, reading and interaction are all blocked (owner decision 2026-12-19)', () => {
    const li = { ...base, url: 'https://www.linkedin.com/in/someone' };
    // Navigation used to be allowed; the owner made LinkedIn manual-only everywhere (#76, #70).
    expect(classifyAction({ type: 'navigate', url: li.url }, li).level).toBe('blocked');
    expect(classifyAction({ type: 'openTab', url: li.url }, li).level).toBe('blocked');
    expect(classifyAction({ type: 'extractText' }, li).level).toBe('blocked');
    expect(classifyAction({ type: 'snapshot' }, li).level).toBe('blocked');
    expect(classifyAction({ type: 'click', target: { name: 'Contact info' } }, li).level).toBe('blocked');
  });

  it('navigation to a blocked domain is blocked', () => {
    const d = classifyAction({ type: 'navigate', url: 'https://evil.test' }, { ...base, url: 'https://evil.test/', domainPolicy: { mode: 'open', allow: [], block: ['evil.test'] } });
    expect(d.level).toBe('blocked');
  });

  it('tab list/switch do not require a page domain', () => {
    expect(classifyAction({ type: 'listTabs' }, { ...base, url: 'chrome://newtab' }).level).toBe('low');
  });
});
