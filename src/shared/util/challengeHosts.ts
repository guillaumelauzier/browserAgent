/**
 * Human-verification challenge hosts and labels (#157), shared by the page
 * side and the background (no DOM access here).
 */
import type { ChallengeKind } from '../types/results';

/** Hosts that serve challenge frames: never read into, never acted in. */
export function isChallengeFrameUrl(url: string | undefined): boolean {
  if (!url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'challenges.cloudflare.com' || host === 'hcaptcha.com' || host.endsWith('.hcaptcha.com') || host === 'recaptcha.net' || host.endsWith('.recaptcha.net')) return true;
  return /(^|\.)google\.com$|(^|\.)gstatic\.com$/.test(host) && /^\/recaptcha\//.test(u.pathname);
}

/** What the owner is told: the kind in words. */
export const CHALLENGE_LABEL: Record<ChallengeKind, string> = {
  recaptcha: 'reCAPTCHA',
  hcaptcha: 'hCaptcha',
  turnstile: 'Cloudflare Turnstile',
  cloudflare_interstitial: 'Cloudflare check',
  interstitial: 'verification page',
};
