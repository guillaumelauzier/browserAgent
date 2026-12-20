/**
 * Independent QA for #157 (human-verification challenges). Synthetic DOM
 * fixtures only: no real challenge script is loaded, and nothing here
 * clicks, types into or scripts a challenge widget.
 *
 * Main carries only the detector (src/browser/dom/challenge.ts, PR #175 merged
 * commit f9f0040). The agent integration (pause, focus, resume, interaction
 * refusal) is in commit 3700e7c, which is NOT on main. The tests below:
 * - certify the detector's positive fixtures;
 * - probe look-alike pages (false positives), pinned with it.fails where the detector is wrong;
 * - pin the integration gap on main (detector unused, a widget element still targetable).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { detectChallenge, inChallengeWidget, isChallengeFrameUrl } from '../../../src/browser/dom/challenge';

const page = (html: string, title = '') => {
  document.documentElement.innerHTML = `<head><title>${title}</title></head><body>${html}</body>`;
  return document;
};

beforeEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>';
});

describe('QA #157 detector: synthetic challenge pages are detected as blocking', () => {
  const cases: [string, () => Document, string, string?][] = [
    ['reCAPTCHA v2 anchor frame', () => page('<form><iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/api2/anchor?k=synthetic"></iframe></form>'), 'recaptcha'],
    ['reCAPTCHA image challenge frame', () => page('<iframe src="https://www.google.com/recaptcha/api2/bframe?k=synthetic"></iframe>'), 'recaptcha'],
    ['reCAPTCHA enterprise anchor', () => page('<iframe src="https://www.google.com/recaptcha/enterprise/anchor?k=synthetic"></iframe>'), 'recaptcha'],
    ['reCAPTCHA widget container', () => page('<div class="g-recaptcha" data-sitekey="synthetic"></div>'), 'recaptcha'],
    ['hCaptcha frame', () => page('<iframe src="https://newassets.hcaptcha.com/captcha/v1/synthetic"></iframe>'), 'hcaptcha'],
    ['hCaptcha widget', () => page('<div class="h-captcha" data-sitekey="synthetic"></div>'), 'hcaptcha'],
    ['Cloudflare Turnstile widget', () => page('<div class="cf-turnstile" data-sitekey="synthetic"></div>'), 'turnstile'],
    ['Cloudflare Turnstile frame', () => page('<iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/synthetic"></iframe>'), 'turnstile'],
    ['Cloudflare "Just a moment" interstitial', () => page('<div id="challenge-stage"></div>', 'Just a moment...'), 'cloudflare_interstitial'],
    ['generic "Verify you are human" interstitial', () => page('<h1>Verify you are human</h1><p>Complete the check to continue.</p>'), 'interstitial'],
  ];
  for (const [name, make, kind] of cases) {
    it(name, () => {
      const s = detectChallenge(make(), 'https://example.test/page');
      expect(s).toMatchObject({ kind, blocking: true });
      // Evidence is rule names only, never page text.
      for (const e of s!.evidence) expect(e).toMatch(/^[a-z0-9_]+$/);
    });
  }

  it('a hidden widget, a v3 badge and an invisible widget are reported but never blocking', () => {
    expect(detectChallenge(page('<div class="grecaptcha-badge"></div>'), 'https://example.test/')).toMatchObject({ blocking: false });
    expect(detectChallenge(page('<div class="g-recaptcha" data-size="invisible"></div>'), 'https://example.test/')).toMatchObject({ blocking: false });
    expect(detectChallenge(page('<div class="cf-turnstile" style="display:none"></div>'), 'https://example.test/')).toMatchObject({ blocking: false });
  });

  it('challenge frame hosts are recognised; look-alike hosts are not', () => {
    expect(isChallengeFrameUrl('https://www.google.com/recaptcha/api2/anchor')).toBe(true);
    expect(isChallengeFrameUrl('https://challenges.cloudflare.com/x')).toBe(true);
    expect(isChallengeFrameUrl('https://hcaptcha.com.evil.test/x')).toBe(false);
    expect(isChallengeFrameUrl('https://www.google.com/search?q=recaptcha')).toBe(false);
  });

  it('inChallengeWidget flags controls inside a widget only', () => {
    const d = page('<div class="cf-turnstile"><input type="checkbox" id="in"></div><input type="checkbox" id="out">');
    expect(inChallengeWidget(d.getElementById('in')!)).toBe(true);
    expect(inChallengeWidget(d.getElementById('out')!)).toBe(false);
  });
});

describe('QA #157 detector: look-alike pages must not pause anything', () => {
  it('an ordinary login form with a "Verify" button', () => {
    expect(detectChallenge(page('<h1>Sign in</h1><form><input name="email"><button>Verify email</button></form>'), 'https://example.test/login')).toBeUndefined();
  });

  it('a long article quoting "verify you are human"', () => {
    const para = '<p>' + 'Bot mitigation vendors often show a page that says verify you are human before letting traffic in. '.repeat(40) + '</p>';
    expect(detectChallenge(page(`<h2>How bot checks work</h2>${para}`), 'https://example.test/blog/bot-checks')).toBeUndefined();
  });

  it('a CSS class merely containing "captcha" on a normal element', () => {
    expect(detectChallenge(page('<div class="captcha-help-article">FAQ</div>'), 'https://example.test/help')).toBeUndefined();
  });

  // QA-BUG-157-FP1 (fixed in #250: title and address alone count only on a short page): URL_RE treats any path ending in /captcha as an interstitial, so an article page is blocking.
  it('a long article whose address ends in /captcha', () => {
    const para = '<p>' + 'An explainer about how CAPTCHA systems evolved over the years and why. '.repeat(60) + '</p>';
    expect(detectChallenge(page(`<h1>The history of CAPTCHA</h1>${para}`, 'The history of CAPTCHA'), 'https://example.test/blog/captcha')).toBeUndefined();
  });

  // QA-BUG-157-FP2 (fixed in #250): an article titled "Security check: …" matches EXTRA_TITLE_RE on the title alone, whatever the page holds.
  it('an article titled "Security check: ten tips for small teams"', () => {
    const para = '<p>' + 'Rotate keys, enable two-factor sign-in and review access every quarter. '.repeat(60) + '</p>';
    expect(detectChallenge(page(`<h1>Security check: ten tips</h1>${para}`, 'Security check: ten tips for small teams'), 'https://example.test/blog/tips')).toBeUndefined();
  });

  // QA-BUG-157-FP3 (fixed in #250): CHALLENGE_TITLE_RE matches any title starting "Just a moment" (or "Un momento"), e.g. a song or article.
  it('a page titled "Just a moment of silence" with ordinary content', () => {
    const para = '<p>' + 'Lyrics and notes about the song and its recording history. '.repeat(60) + '</p>';
    expect(detectChallenge(page(`<h1>Just a moment of silence</h1>${para}`, 'Just a moment of silence – lyrics'), 'https://example.test/songs/42')).toBeUndefined();
  });
});

describe('QA #157 integration on main (gap pinned, see docs/QA-RELEASE-BLOCKERS.md QA-RB-01)', () => {
  const SRC = resolve(import.meta.dirname, '../../../src');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : /\.(ts|tsx)$/.test(f) ? [join(dir, f)] : []));

  // #157's integration (#250) imports the detector on the agent path: `.fails` removed.
  it('the detector is used by at least one production module besides itself', () => {
    const users = files(SRC).filter((f) => !f.endsWith('challenge.ts') && /from ['"][./]*(?:browser\/)?dom\/challenge['"]|from ['"]\.\/challenge['"]/.test(readFileSync(f, 'utf8')));
    expect(users.length).toBeGreaterThan(0);
  });
});
