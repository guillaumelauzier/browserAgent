import { describe, expect, it } from 'vitest';
import { domainMatches, isRestrictedUrl, normalizeNavigableUrl, originPermissionPattern } from '../../src/shared/util/url';

describe('normalizeNavigableUrl', () => {
  it.each([
    ['example.com', 'https://example.com/'],
    ['https://example.com/a?b=1', 'https://example.com/a?b=1'],
    ['http://localhost:3000', 'http://localhost:3000/'],
    ['localhost:8080/x', 'https://localhost:8080/x'],
    ['  sub.example.org/path  ', 'https://sub.example.org/path'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeNavigableUrl(input)).toBe(expected);
  });

  it.each(['', 'javascript:alert(1)', 'chrome://settings', 'file:///etc/passwd', 'data:text/html,hi'])('rejects %s', (input) => {
    expect(normalizeNavigableUrl(input)).toBeNull();
  });
});

describe('isRestrictedUrl', () => {
  it.each(['chrome://extensions', 'chrome-extension://abc/x.html', 'about:blank', 'https://chromewebstore.google.com/detail/x', 'https://chrome.google.com/webstore/x', 'file:///tmp/a', undefined])(
    'restricts %s',
    (u) => expect(isRestrictedUrl(u)).toBe(true),
  );
  it.each(['https://example.com', 'http://127.0.0.1:8080/', 'https://chrome.google.com/other'])('allows %s', (u) => expect(isRestrictedUrl(u)).toBe(false));
});

describe('domainMatches', () => {
  it('matches domain and subdomains', () => {
    expect(domainMatches('example.com', 'example.com')).toBe(true);
    expect(domainMatches('www.example.com', 'example.com')).toBe(true);
    expect(domainMatches('badexample.com', 'example.com')).toBe(false);
  });
  it('wildcard matches subdomains only', () => {
    expect(domainMatches('a.example.com', '*.example.com')).toBe(true);
    expect(domainMatches('example.com', '*.example.com')).toBe(false);
  });
  it('tolerates pasted URLs and case', () => {
    expect(domainMatches('shop.Example.com', 'https://EXAMPLE.com/path')).toBe(true);
  });
});

describe('originPermissionPattern', () => {
  it('builds a host pattern', () => {
    expect(originPermissionPattern('https://a.b.com:8443/x?y')).toBe('https://a.b.com/*');
    expect(originPermissionPattern('chrome://x')).toBeNull();
  });
});
