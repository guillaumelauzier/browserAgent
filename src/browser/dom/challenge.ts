/**
 * Human-verification challenge detector (#157).
 *
 * Deterministic and read-only: it looks at element selectors, iframe
 * addresses, the document title, top-level headings and the page address.
 * It never clicks, types into, scripts or loads a challenge, and reports
 * evidence as rule names only, never page text.
 *
 * A challenge is *blocking* when the person has to act before the page can
 * be used: a visible widget, a challenge popup, or an interstitial page.
 * Invisible markers (a reCAPTCHA v3 badge, a hidden widget, a challenge
 * script on an ordinary page) are reported as not blocking and never pause
 * anything.
 */
import { CHALLENGE_TEXT_RE, CHALLENGE_TITLE_RE } from '../../research/orchestration/adapters/notices';
import { isVisible } from './DOMInspector';

export type ChallengeKind = 'recaptcha' | 'hcaptcha' | 'turnstile' | 'cloudflare_interstitial' | 'interstitial';

export interface ChallengeSignal {
  kind: ChallengeKind;
  /** Names of the rules that matched (never page text). */
  evidence: string[];
  /** The person must act before the page can be used. */
  blocking: boolean;
}

interface Rule {
  name: string;
  kind: ChallengeKind;
  selector: string;
  /** Matches count only when visible (default true). */
  visible?: boolean;
}

/** Widgets and challenge frames, by provider. Order matters: the first blocking match names the kind. */
const WIDGET_RULES: readonly Rule[] = [
  { name: 'recaptcha_challenge_frame', kind: 'recaptcha', selector: 'iframe[src*="/recaptcha/api2/bframe"], iframe[src*="/recaptcha/enterprise/bframe"]' },
  { name: 'recaptcha_anchor_frame', kind: 'recaptcha', selector: 'iframe[src*="/recaptcha/api2/anchor"], iframe[src*="/recaptcha/enterprise/anchor"], iframe[src*="recaptcha.net/recaptcha"], iframe[title="reCAPTCHA"]' },
  { name: 'recaptcha_widget', kind: 'recaptcha', selector: '.g-recaptcha:not([data-size="invisible"])' },
  { name: 'hcaptcha_frame', kind: 'hcaptcha', selector: 'iframe[src*="hcaptcha.com"], iframe[data-hcaptcha-widget-id]' },
  { name: 'hcaptcha_widget', kind: 'hcaptcha', selector: '.h-captcha:not([data-size="invisible"])' },
  { name: 'turnstile_frame', kind: 'turnstile', selector: 'iframe[src*="challenges.cloudflare.com"]' },
  { name: 'turnstile_widget', kind: 'turnstile', selector: '.cf-turnstile' },
  { name: 'cloudflare_challenge_stage', kind: 'cloudflare_interstitial', selector: '#challenge-stage, #challenge-form, #cf-challenge-running, #cf-please-wait, #challenge-running, form#captcha-form' },
];

/** Markers that show a challenge provider is present but ask nothing of the person. */
const PASSIVE_RULES: readonly Rule[] = [
  { name: 'recaptcha_v3_badge', kind: 'recaptcha', selector: '.grecaptcha-badge', visible: false },
  { name: 'recaptcha_invisible', kind: 'recaptcha', selector: '.g-recaptcha[data-size="invisible"]', visible: false },
  { name: 'hcaptcha_invisible', kind: 'hcaptcha', selector: '.h-captcha[data-size="invisible"]', visible: false },
  { name: 'challenge_platform_script', kind: 'cloudflare_interstitial', selector: 'script[src*="/cdn-cgi/challenge-platform/"]', visible: false },
  { name: 'hidden_widget', kind: 'turnstile', selector: '.cf-turnstile, iframe[src*="challenges.cloudflare.com"]', visible: false },
  { name: 'hidden_widget', kind: 'recaptcha', selector: '.g-recaptcha, iframe[src*="/recaptcha/"]', visible: false },
  { name: 'hidden_widget', kind: 'hcaptcha', selector: '.h-captcha, iframe[src*="hcaptcha.com"]', visible: false },
];

/** Interstitial titles beyond the Cloudflare ones the research loop knows. */
const EXTRA_TITLE_RE = /^(?:verify you are (?:a )?human|are you a robot|security check|checking your browser|please verify you are a human|human verification)\b/i;
/** Page addresses of challenge interstitials. */
const URL_RE = /[?&]__cf_chl_|\/cdn-cgi\/challenge-platform\/|\/captcha(?:[/?#]|$)|\/sorry\/index/i;
/** A page with this much visible text is an article, not an interstitial: its body text is not checked. */
const INTERSTITIAL_TEXT_LIMIT = 3_000;

/** The selectors of every widget and challenge frame: used to refuse any interaction with them. */
export const CHALLENGE_WIDGET_SELECTOR = WIDGET_RULES.map((r) => r.selector).join(', ');

/** Hosts that serve challenge frames: never read into, never acted in. */
export function isChallengeFrameUrl(url: string | undefined): boolean {
  if (!url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (host === 'challenges.cloudflare.com' || host === 'hcaptcha.com' || host.endsWith('.hcaptcha.com') || host === 'recaptcha.net' || host.endsWith('.recaptcha.net')) return true;
  return /(^|\.)google\.com$|(^|\.)gstatic\.com$/.test(host) && /^\/recaptcha\//.test(u.pathname);
}

/** Whether an element is, or is inside, a challenge widget or frame. */
export function inChallengeWidget(el: Element): boolean {
  try {
    return !!el.closest(CHALLENGE_WIDGET_SELECTOR) || (el.tagName === 'IFRAME' && isChallengeFrameUrl((el as HTMLIFrameElement).src));
  } catch {
    return false;
  }
}

function matches(doc: Document, rule: Rule): boolean {
  let els: Element[];
  try {
    els = Array.from(doc.querySelectorAll(rule.selector));
  } catch {
    return false;
  }
  if (rule.visible === false) return els.length > 0;
  return els.some((e) => isVisible(e));
}

function collapse(s: string | null | undefined): string {
  return (s ?? '').replace(/\s+/g, ' ').trim();
}

/** Detects a human-verification challenge in a document. Undefined when there is none. */
export function detectChallenge(doc: Document, url: string = doc.location?.href ?? ''): ChallengeSignal | undefined {
  const evidence: string[] = [];
  let kind: ChallengeKind | undefined;
  for (const rule of WIDGET_RULES) {
    if (!matches(doc, rule)) continue;
    if (!evidence.includes(rule.name)) evidence.push(rule.name);
    kind ??= rule.kind;
  }

  const title = collapse(doc.title);
  if (CHALLENGE_TITLE_RE.test(title) || EXTRA_TITLE_RE.test(title)) {
    evidence.push('challenge_title');
    kind ??= /^(just a moment|attention required)/i.test(title) ? 'cloudflare_interstitial' : 'interstitial';
  }
  if (URL_RE.test(url)) {
    evidence.push('challenge_url');
    kind ??= /__cf_chl_|challenge-platform/i.test(url) ? 'cloudflare_interstitial' : 'interstitial';
  }
  // Wording such as "Verify you are human" counts only on a short page, in its headings or its few lines of text:
  // an article that quotes it is not a challenge.
  const body = doc.body;
  if (body && !kind) {
    const headings = Array.from(doc.querySelectorAll('h1, h2, h3')).filter((h) => isVisible(h)).map((h) => collapse(h.textContent));
    const text = collapse(body.textContent);
    if (headings.some((h) => CHALLENGE_TEXT_RE.test(h) || EXTRA_TITLE_RE.test(h)) && text.length < INTERSTITIAL_TEXT_LIMIT) {
      evidence.push('challenge_heading');
      kind = 'interstitial';
    } else if (text.length < 600 && CHALLENGE_TEXT_RE.test(text)) {
      evidence.push('challenge_text');
      kind = 'interstitial';
    }
  }
  if (kind) return { kind, evidence, blocking: true };

  for (const rule of PASSIVE_RULES) {
    if (!matches(doc, rule)) continue;
    if (!evidence.includes(rule.name)) evidence.push(rule.name);
    kind ??= rule.kind;
  }
  return kind ? { kind, evidence, blocking: false } : undefined;
}

/** What the owner is told: the kind in words. */
export const CHALLENGE_LABEL: Record<ChallengeKind, string> = {
  recaptcha: 'reCAPTCHA',
  hcaptcha: 'hCaptcha',
  turnstile: 'Cloudflare Turnstile',
  cloudflare_interstitial: 'Cloudflare check',
  interstitial: 'verification page',
};
