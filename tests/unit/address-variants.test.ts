/**
 * Release qualification: the same address written another way must get the same answer.
 * Redaction (#44) and the navigation question (#46 audit PI-1). Synthetic addresses only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { classifyAction, type PolicyContext } from '../../src/security/policy/SecurityPolicy';
import { exfiltrationShape } from '../../src/security/policy/navigationScope';
import { findPrivateLeaks, forgetConfiguredUrls, redactPrivate, rememberConfiguredUrl } from '../../src/shared/privacy/redaction';
import { isChallengeFrameUrl } from '../../src/shared/util/challengeHosts';
import { isRestrictedUrl } from '../../src/shared/util/url';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';

const SECRET = '1AbCdEfGhIjKlMnOpQ';
const PRIVATE = {
  'chatgpt-conversation': `https://chatgpt.com/c/${SECRET}`,
  'perplexity-conversation': `https://www.perplexity.ai/search/${SECRET}`,
  'gemini-conversation': `https://gemini.google.com/app/${SECRET}`,
  'grok-conversation': `https://x.com/i/grok?conversation=${SECRET}`,
  'claude-conversation': `https://claude.ai/chat/${SECRET}`,
  'google-spreadsheet': `https://docs.google.com/spreadsheets/d/${SECRET}/edit`,
  'drive-folder': `https://drive.google.com/drive/folders/${SECRET}`,
  'sheets-api': `https://sheets.googleapis.com/v4/spreadsheets/${SECRET}/values`,
};
const WRITTEN: Record<string, (u: string) => string> = {
  'as is': (u) => u,
  'in a redirect parameter': (u) => `https://redirect.example/url?q=${encodeURIComponent(u)}&sa=D`,
  'encoded twice': (u) => `https://redirect.example/?next=${encodeURIComponent(encodeURIComponent(u))}`,
  'encoded in lower case': (u) => encodeURIComponent(u).toLowerCase().replace(SECRET.toLowerCase(), SECRET),
  'encoded without its scheme': (u) => `to=${encodeURIComponent(u.replace('https://', ''))}`,
  'with escaped slashes': (u) => `{"body":"${u.replace(/\//g, '\\/')}"}`,
  'with a dot after the host': (u) => u.replace(/^(https:\/\/[^/]+)/, '$1.'),
  'with a port': (u) => u.replace(/^(https:\/\/[^/]+)/, '$1:443'),
};

describe('a private link is redacted however it is written (#44)', () => {
  afterEach(forgetConfiguredUrls);

  for (const [how, write] of Object.entries(WRITTEN)) {
    it(how, () => {
      for (const [kind, url] of Object.entries(PRIVATE)) {
        const text = `Request failed: ${write(url)} (retrying)`;
        const out = redactPrivate(text);
        expect(out, text).not.toContain(SECRET);
        expect(out).toContain(`[private:${kind}]`);
        expect(out.startsWith('Request failed: ') && out.endsWith(' (retrying)')).toBe(true);
        expect(findPrivateLeaks(text).map((l) => l.kind)).toEqual([kind]);
        expect(findPrivateLeaks(out)).toEqual([]);
      }
    });
    it(`${how}: an address the owner configured`, () => {
      const url = `https://research.example:8443/room/${SECRET}?v=1`;
      const other = `https://research.example:8443/room/other`;
      if (how === 'with a port') return; // it has one
      rememberConfiguredUrl(url);
      const text = write(url).replace('research.example:8443.', 'research.example.:8443');
      expect(redactPrivate(text), text).not.toContain(SECRET);
      expect(redactPrivate(write(other))).toBe(write(other));
    });
  }

  it('keeps JSON readable around an escaped link and redacts an id behind an escaped key', () => {
    const inner = JSON.stringify({ url: PRIVATE['chatgpt-conversation'], fileId: SECRET, n: 1 });
    const out = redactPrivate(JSON.stringify({ body: inner }));
    expect(out).not.toContain(SECRET);
    expect(JSON.parse((JSON.parse(out) as { body: string }).body)).toEqual({ url: '[private:chatgpt-conversation]', fileId: '[private:drive-id]', n: 1 });
  });

  it('leaves public addresses and bare origins alone', () => {
    for (const t of ['https://chatgpt.com/', 'https://chatgpt.com.', 'see https%3A%2F%2Fchatgpt.com%2F', 'https://example.test/a%2Fb?next=https%3A%2F%2Fexample.test%2Fc', 'C:\\temp\\file.txt', 'https:\\/\\/www.linkedin.com\\/company\\/acme']) expect(redactPrivate(t)).toBe(t);
  });

  it('stays fast on long hostile text', () => {
    const started = performance.now();
    for (const t of ['https%3A%2F%2F'.repeat(5_000), '\\'.repeat(50_000), `https:${'\\'.repeat(50_000)}`, '%25'.repeat(20_000), 'a.'.repeat(5_000)]) redactPrivate(t);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe('data in any part of an address is asked about (#46 audit PI-1)', () => {
  const data = (n: number) => 'd'.repeat(n);
  const SHAPED: Record<string, string> = {
    'a parameter': `https://shop.example/?q=${data(101)}`,
    'a fragment': `https://shop.example/#${data(101)}`,
    'one part of the path': `https://shop.example/${data(151)}`,
    'many parts of the path': `https://shop.example/${Array.from({ length: 31 }, () => data(10)).join('/')}`,
    'the host name': `https://${data(60)}.${data(60)}.shop.example/`,
    'the sign-in name': `https://${data(20)}@shop.example/`,
    'the sign-in password': `https://:${data(20)}@shop.example/`,
  };
  const decide = (url: string, mode: PolicyContext['mode']) =>
    classifyAction({ type: 'navigate', url }, { url, initiator: 'agent', mode, domainPolicy: DEFAULT_SETTINGS.domainPolicy, navigationScope: { knownHosts: ['shop.example'] } });

  for (const [where, url] of Object.entries(SHAPED))
    it(`${where}, in every mode, even on a known site`, () => {
      for (const mode of ['assisted', 'supervised', 'autonomous'] as const) expect(decide(url, mode), mode).toMatchObject({ level: 'sensitive', requiresApproval: true });
    });

  it('ordinary long addresses are not asked about', () => {
    for (const url of [
      'https://shop.example/blog/2027/01/how-we-measured-the-effect-of-a-long-descriptive-title-on-the-number-of-people-who-read-the-article-to-the-end',
      'https://a-long-department-name.region-one.division.shop.example/catalogue/garden/furniture/chairs/folding-chair-oak-set-of-four?size=large&page=2#reviews',
      `https://shop.example/${data(150)}`,
    ]) {
      expect(exfiltrationShape(url)).toBeUndefined();
      expect(decide(url, 'autonomous').requiresApproval).toBe(false);
    }
  });
});

it('a dot after the host name changes nothing for protected pages and challenge frames', () => {
  expect(isRestrictedUrl('https://chromewebstore.google.com./detail/x')).toBe(true);
  expect(isRestrictedUrl('https://chrome.google.com./webstore/detail/x')).toBe(true);
  expect(isRestrictedUrl('https://chrome.google.com./other')).toBe(false);
  expect(isChallengeFrameUrl('https://newassets.hcaptcha.com./captcha/v1/x')).toBe(true);
  expect(isChallengeFrameUrl('https://www.google.com./recaptcha/api2/anchor')).toBe(true);
});
