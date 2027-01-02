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
import type { ChallengeKind, ChallengeSignal } from '../../shared/types/results';
import { isChallengeFrameUrl } from '../../shared/util/challengeHosts';
import { openRoots } from './deepDom';
import { isVisible } from './DOMInspector';

export type { ChallengeKind, ChallengeSignal };
export { CHALLENGE_LABEL, isChallengeFrameUrl } from '../../shared/util/challengeHosts';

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

/** Whether an element is, or is inside, a challenge widget or frame. */
export function inChallengeWidget(el: Element): boolean {
  try {
    // A widget can be a web component, or sit in one: out of each shadow root to its host.
    for (let n: Element | null = el; n; ) {
      if (n.closest(CHALLENGE_WIDGET_SELECTOR)) return true;
      const root: Node = n.getRootNode();
      n = root instanceof ShadowRoot ? root.host : null;
    }
    return (el.tagName === 'IFRAME' && isChallengeFrameUrl((el as HTMLIFrameElement).src));
  } catch {
    return false;
  }
}

function matches(roots: readonly (Document | ShadowRoot | Element)[], rule: Rule): boolean {
  let els: Element[];
  try {
    els = roots.flatMap((r) => Array.from(r.querySelectorAll(rule.selector)));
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
  const roots = openRoots(doc);
  for (const rule of WIDGET_RULES) {
    if (!matches(roots, rule)) continue;
    if (!evidence.includes(rule.name)) evidence.push(rule.name);
    kind ??= rule.kind;
  }

  // QA-BUG-157-FP1..3: a title or an address alone ("Security check: ten tips", "Just a moment of silence",
  // /blog/captcha) does not make an article a challenge. They count with a visible widget, on a short page (an
  // interstitial), or (for the address) when it is a Cloudflare challenge address itself.
  const body = doc.body;
  const short = collapse(body?.textContent).length < INTERSTITIAL_TEXT_LIMIT;
  const title = collapse(doc.title);
  if ((CHALLENGE_TITLE_RE.test(title) || EXTRA_TITLE_RE.test(title)) && (kind || short)) {
    evidence.push('challenge_title');
    kind ??= /^(just a moment|attention required)/i.test(title) ? 'cloudflare_interstitial' : 'interstitial';
  }
  const cloudflareUrl = /[?&]__cf_chl_|\/cdn-cgi\/challenge-platform\//i.test(url);
  if (URL_RE.test(url) && (cloudflareUrl || kind || short)) {
    evidence.push('challenge_url');
    kind ??= cloudflareUrl ? 'cloudflare_interstitial' : 'interstitial';
  }
  // Wording such as "Verify you are human" counts only as a visible heading of a short page: an article or a chat
  // reply that quotes it is not a challenge (body text alone never counts).
  if (body && !kind) {
    const headings = Array.from(doc.querySelectorAll('h1, h2, h3')).filter((h) => isVisible(h) && !h.closest('article, [role="article"], main [role="log"]')).map((h) => collapse(h.textContent));
    if (headings.some((h) => CHALLENGE_TEXT_RE.test(h) || EXTRA_TITLE_RE.test(h)) && collapse(body.textContent).length < INTERSTITIAL_TEXT_LIMIT) {
      evidence.push('challenge_heading');
      kind = 'interstitial';
    }
  }
  if (kind) return { kind, evidence, blocking: true };

  for (const rule of PASSIVE_RULES) {
    if (!matches(roots, rule)) continue;
    if (!evidence.includes(rule.name)) evidence.push(rule.name);
    kind ??= rule.kind;
  }
  return kind ? { kind, evidence, blocking: false } : undefined;
}

