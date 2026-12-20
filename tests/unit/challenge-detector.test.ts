/**
 * #157 human-verification challenge detector, on synthetic DOM only. No real
 * challenge script is loaded; iframe addresses are inert strings in jsdom.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { detectChallenge, inChallengeWidget, isChallengeFrameUrl } from '../../src/browser/dom/challenge';
import { DOMInspector, RefRegistry } from '../../src/browser/dom/DOMInspector';
import { ElementLocator } from '../../src/browser/dom/ElementLocator';
import { classifyAction, framePolicy } from '../../src/security/policy/SecurityPolicy';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';

const original = Element.prototype.getBoundingClientRect;
beforeAll(() => {
  // jsdom lays nothing out: every element gets a box, and CSS (display/visibility) decides visibility.
  Element.prototype.getBoundingClientRect = function () {
    return { left: 0, top: 0, x: 0, y: 0, width: 120, height: 40, right: 120, bottom: 40, toJSON: () => ({}) } as DOMRect;
  };
});
afterAll(() => {
  Element.prototype.getBoundingClientRect = original;
});
beforeEach(() => {
  document.title = 'Synthetic page';
  document.body.innerHTML = '';
});

const page = (html: string, title = 'Synthetic page') => {
  document.title = title;
  document.body.innerHTML = html;
  return detectChallenge(document, 'https://shop.example.test/checkout');
};

describe('#157 detector: each challenge kind', () => {
  it.each([
    ['reCAPTCHA v2 anchor frame', '<iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/api2/anchor?k=synthetic"></iframe>', 'recaptcha', 'recaptcha_anchor_frame'],
    ['reCAPTCHA image challenge', '<iframe src="https://www.google.com/recaptcha/api2/bframe?k=synthetic"></iframe>', 'recaptcha', 'recaptcha_challenge_frame'],
    ['reCAPTCHA Enterprise', '<iframe src="https://www.google.com/recaptcha/enterprise/anchor?k=synthetic"></iframe>', 'recaptcha', 'recaptcha_anchor_frame'],
    ['reCAPTCHA widget container', '<div class="g-recaptcha" data-sitekey="synthetic"></div>', 'recaptcha', 'recaptcha_widget'],
    ['hCaptcha frame', '<iframe src="https://newassets.hcaptcha.com/captcha/v1/synthetic"></iframe>', 'hcaptcha', 'hcaptcha_frame'],
    ['hCaptcha widget container', '<div class="h-captcha" data-sitekey="synthetic"></div>', 'hcaptcha', 'hcaptcha_widget'],
    ['Turnstile frame', '<iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/synthetic"></iframe>', 'turnstile', 'turnstile_frame'],
    ['Turnstile widget', '<div class="cf-turnstile" data-sitekey="synthetic"></div>', 'turnstile', 'turnstile_widget'],
    ['Cloudflare interstitial stage', '<div id="challenge-stage"></div>', 'cloudflare_interstitial', 'cloudflare_challenge_stage'],
  ])('%s', (_name, html, kind, rule) => {
    const s = page(html);
    expect(s).toMatchObject({ kind, blocking: true });
    expect(s!.evidence).toContain(rule);
  });

  it('Cloudflare "Just a moment" title', () => {
    expect(page('<p>Synthetic</p>', 'Just a moment...')).toMatchObject({ kind: 'cloudflare_interstitial', blocking: true, evidence: ['challenge_title'] });
  });

  it('generic interstitial by title and by heading', () => {
    expect(page('<p>Synthetic</p>', 'Verify you are human')).toMatchObject({ kind: 'interstitial', blocking: true });
    expect(page('<h1>Please verify you are human</h1><button>Continue</button>')).toMatchObject({ kind: 'interstitial', evidence: ['challenge_heading'] });
  });

  it('challenge addresses', () => {
    document.body.innerHTML = '<p>Synthetic</p>';
    expect(detectChallenge(document, 'https://shop.example.test/?__cf_chl_rt_tk=synthetic')).toMatchObject({ kind: 'cloudflare_interstitial', evidence: ['challenge_url'] });
    expect(detectChallenge(document, 'https://search.example.test/sorry/index?continue=x')).toMatchObject({ kind: 'interstitial' });
  });

  it('evidence names rules only, never page text', () => {
    const s = page('<h1>Verify you are human — synthetic secret 1234</h1>');
    expect(JSON.stringify(s)).not.toMatch(/secret|1234/);
  });
});

describe('#157 detector: look-alikes are not challenges', () => {
  it.each([
    ['reCAPTCHA v3 badge', '<div class="grecaptcha-badge"></div>'],
    ['invisible reCAPTCHA', '<div class="g-recaptcha" data-size="invisible"></div>'],
    ['invisible hCaptcha', '<div class="h-captcha" data-size="invisible"></div>'],
    ['challenge script on an ordinary page', '<script src="/cdn-cgi/challenge-platform/scripts/synthetic.js"></script><p>Article</p>'],
    ['hidden Turnstile widget', '<div class="cf-turnstile" style="display:none"></div>'],
  ])('%s: passive, not blocking', (_name, html) => {
    const s = page(html);
    expect(s?.blocking).toBe(false);
  });

  it.each([
    ['an article about CAPTCHAs', '<article><h2>Why sites ask you to verify you are human</h2><p>Synthetic article text.</p></article>', 'CAPTCHA explained'],
    ['a paragraph quoting the wording', '<p>The site said: verify you are human.</p>', 'Synthetic notes'],
    ['a form with a "captcha" class name only', '<form class="captcha-free-signup"><input name="email"></form>', 'Sign up'],
    ['an ordinary iframe', '<iframe src="https://video.example.test/embed/1"></iframe>', 'Synthetic video'],
    ['a long page with a matching heading', `<h1>Verify you are human</h1><p>${'Synthetic long text. '.repeat(300)}</p>`, 'Long page'],
  ])('%s: nothing', (_name, html, title) => {
    expect(page(html, title)).toBeUndefined();
  });
});

describe('#157 nothing inside a challenge is ever targeted', () => {
  it('the locator refuses an element inside a widget, by ref and by name', () => {
    document.body.innerHTML = '<div class="cf-turnstile"><button>Verify</button></div><button>Pay</button>';
    const inspector = new DOMInspector(new RefRegistry(), document);
    const snap = inspector.snapshot();
    expect(snap.challenge).toMatchObject({ kind: 'turnstile', blocking: true });
    const locator = new ElementLocator(inspector, document);
    const verify = snap.elements.find((e) => e.name === 'Verify')!;
    expect(() => locator.locate({ ref: verify.ref })).toThrow(/human-verification challenge/);
    expect(() => locator.locate({ role: 'button', name: 'Verify' })).toThrow(/human-verification challenge/);
    expect(locator.locate({ role: 'button', name: 'Pay' }).description.name).toBe('Pay');
    expect(inChallengeWidget(document.querySelector('.cf-turnstile button')!)).toBe(true);
  });

  it('challenge frames are never read and never acted in', () => {
    expect(isChallengeFrameUrl('https://challenges.cloudflare.com/x')).toBe(true);
    expect(isChallengeFrameUrl('https://www.google.com/recaptcha/api2/anchor')).toBe(true);
    expect(isChallengeFrameUrl('https://newassets.hcaptcha.com/captcha')).toBe(true);
    expect(isChallengeFrameUrl('https://www.google.com/search?q=recaptcha')).toBe(false);
    expect(isChallengeFrameUrl('https://video.example.test/embed')).toBe(false);
    expect(framePolicy(DEFAULT_SETTINGS.domainPolicy)('https://challenges.cloudflare.com/x')).toMatchObject({ allowed: false });
    const d = classifyAction({ type: 'click', target: { ref: 'f3:e1' } }, { url: 'https://shop.example.test/', frameUrl: 'https://www.google.com/recaptcha/api2/anchor', initiator: 'agent', mode: 'autonomous', domainPolicy: DEFAULT_SETTINGS.domainPolicy });
    expect(d.level).toBe('blocked');
  });
});
