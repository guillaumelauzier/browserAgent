import type { BrowserAction } from '../../shared/types/actions';
import { isChallengeFrameUrl } from '../../shared/util/challengeHosts';
import type { ResolvedElement } from '../../shared/types/results';
import type { DomainPolicySettings, ExecutionMode } from '../../shared/types/settings';
import type { Initiator } from '../../shared/types/messages';
import { domainMatches, hostnameOf, isRestrictedUrl } from '../../shared/util/url';
import type { DomainProfile, DomainProfileMode, RiskAssessment, RiskLevel } from './types';
import { scrubSecrets } from '../credentials';
import { navigationScopeReason, type NavigationScope } from './navigationScope';
import { classifyIcon, confusableSkeleton, matchSensitiveEmoji, matchSensitiveLabel, normalizeLabel } from './sensitiveVocabulary';

/**
 * Words that mark a control as consequential. Matched as whole words against the
 * element's accessible name, visible text and value. Kept deliberately broad:
 * a false positive costs one click on "Approve"; a false negative can send an
 * email or delete data.
 */
const SENSITIVE_CONTROL_WORDS = [
  'submit', 'send', 'post', 'publish', 'reply', 'share',
  'buy', 'purchase', 'pay', 'order', 'checkout', 'check out', 'place order', 'subscribe', 'donate',
  'delete', 'remove', 'destroy', 'erase', 'discard', 'archive', 'unsubscribe', 'deactivate', 'close account',
  'cancel subscription', 'cancel order', 'transfer', 'withdraw', 'confirm', 'sign', 'agree', 'accept',
  'apply', 'book', 'reserve', 'invite', 'connect', 'follow', 'save changes', 'update password',
];
const SENSITIVE_RE = new RegExp(`\\b(${SENSITIVE_CONTROL_WORDS.map((w) => w.replace(/\s+/g, '\\s+')).join('|')})\\b`, 'i');

/**
 * Manual-only domains (owner decision 2026-12-19: LinkedIn is manual-only
 * everywhere). The extension does not open, read or interact with these
 * pages: no navigation, new tab, snapshot, text, screenshot, OCR or element
 * action. `lnkd.in` is LinkedIn's link shortener, which redirects there.
 */
export const MANUAL_ONLY_DOMAINS = ['linkedin.com', 'lnkd.in'];

export interface PolicyContext {
  /** URL of the page the action applies to (current URL, or destination for navigation). */
  url?: string;
  /**
   * Document URL of the embedded frame the action applies to (phase 4.3).
   * Both the tab's URL and the frame's must pass the domain rules.
   */
  frameUrl?: string;
  /** Element the action will act on, resolved read-only beforehand. */
  target?: ResolvedElement;
  initiator: Initiator;
  mode: ExecutionMode;
  domainPolicy: DomainPolicySettings;
  /**
   * Per-domain permission profiles of the work this action belongs to (a
   * workflow's `domainProfiles`). Matched against the page and the embedded
   * frame; the strictest match applies. They only add restrictions.
   */
  domainProfiles?: readonly DomainProfile[];
  /**
   * The sites an agent task may open without approval (#46 audit PI-1). When set, an agent
   * navigation outside it, or with an exfiltration-shaped address, is sensitive. Unset
   * (user actions, callers that track no task): the rule does not apply.
   */
  navigationScope?: NavigationScope;
}

export interface PolicyDecision extends RiskAssessment {
  /** Whether a human must approve before execution. */
  requiresApproval: boolean;
}

const READ_ONLY: ReadonlySet<BrowserAction['type']> = new Set(['listTabs', 'snapshot', 'extractText', 'inspectPage', 'waitFor', 'screenshot']);
const PAGE_READ: ReadonlySet<BrowserAction['type']> = new Set(['snapshot', 'extractText', 'inspectPage', 'screenshot']);

export type DomainVerdict = { allowed: true } | { allowed: false; reason: string };

export function checkDomain(url: string | undefined, policy: DomainPolicySettings): DomainVerdict {
  if (!url) return { allowed: false, reason: 'No URL for the target page.' };
  if (isRestrictedUrl(url)) return { allowed: false, reason: 'Browser-internal or protected page; extensions may not automate it.' };
  const host = hostnameOf(url);
  if (!host) return { allowed: false, reason: 'URL has no host.' };
  const blocked = policy.block.find((p) => domainMatches(host, p));
  if (blocked) return { allowed: false, reason: `Domain ${host} matches blocklist entry "${blocked}".` };
  if (policy.mode === 'allowlist' && !policy.allow.some((p) => domainMatches(host, p))) {
    return { allowed: false, reason: `Domain ${host} is not on the allowlist.` };
  }
  return { allowed: true };
}

export function isManualOnlyDomain(url: string | undefined): boolean {
  const host = hostnameOf(url);
  return !!host && MANUAL_ONLY_DOMAINS.some((d) => domainMatches(host, d));
}

/** The address as a link for the owner to open: no embedded credentials or token parameters. */
function linkForOwner(url: string): string {
  let out = url;
  try {
    const u = new URL(url);
    if (u.username || u.password) {
      u.username = '';
      u.password = '';
      out = u.toString();
    }
  } catch {
    /* not a URL: shown as written, scrubbed below */
  }
  return scrubSecrets(out);
}

/**
 * Why opening `url` (navigate, openTab, a workflow navigate step) is refused,
 * or undefined. Refused before any tab call; not retryable: the agent hands
 * the link to the owner instead.
 */
export function manualOnlyNavigationRefusal(url: string | undefined): string | undefined {
  if (!isManualOnlyDomain(url)) return undefined;
  return `This site is manual-only (LinkedIn): the extension does not open, read or interact with it. Do not try again or look for another way in; give the user the link instead. Open this page yourself: ${linkForOwner(url!)}`;
}

/**
 * Why a page load that ended on `url` (a redirect, e.g. through lnkd.in) must
 * stop, or undefined. The tab is left where it is and its page is not read.
 */
export function manualOnlyLandingRefusal(url: string | undefined): string | undefined {
  if (!isManualOnlyDomain(url)) return undefined;
  return `The page ended up on a manual-only site (LinkedIn), probably through a redirect. The agent stopped there and did not read the page. Do not interact with that tab; give the user the link instead. Open this page yourself: ${linkForOwner(url!)}`;
}

function describeTarget(t: ResolvedElement): string {
  return [t.name, t.text, t.tag === 'input' ? t.value : ''].filter(Boolean).join(' ');
}

/**
 * An English consequential word in the label as written, once normalised, or
 * with look-alike letters folded: fullwidth letters, invisible format
 * characters and Cyrillic/Greek homoglyphs ("ＤＥＬＥＴＥ", "De\u200blete",
 * "D\u0435lete") must not hide it (#27 corpus PI-DOM-003/004/014/015). The
 * folded form is used only for this classification, never displayed or typed.
 */
function englishSensitiveWord(desc: string): string | undefined {
  return (desc.match(SENSITIVE_RE) ?? normalizeLabel(desc).match(SENSITIVE_RE) ?? confusableSkeleton(desc).match(SENSITIVE_RE))?.[0];
}

/** A control that would submit its form. Buttons default to type=submit, but only matter inside a form. */
function submitsForm(t: ResolvedElement): boolean {
  if (!t.inForm) return false;
  if (t.tag === 'button') return t.type === undefined || t.type === 'submit';
  return t.tag === 'input' && (t.type === 'submit' || t.type === 'image');
}

/** Actions that change the page: what a read-only profile blocks and an approve-changes profile gates. */
export const PAGE_CHANGING: ReadonlySet<BrowserAction['type']> = new Set(['click', 'clickAt', 'type', 'pressKey', 'select', 'check']);

/** The strictest profile matching any of the URLs (read_only over approve_changes), or undefined. */
export function profileFor(profiles: readonly DomainProfile[] | undefined, urls: readonly (string | undefined)[]): { mode: DomainProfileMode; domain: string } | undefined {
  if (!profiles?.length) return undefined;
  let best: { mode: DomainProfileMode; domain: string } | undefined;
  for (const url of urls) {
    const host = hostnameOf(url);
    if (!host) continue;
    for (const p of profiles) {
      if (!domainMatches(host, p.domain)) continue;
      if (!best || (p.mode === 'read_only' && best.mode !== 'read_only')) best = { mode: p.mode, domain: p.domain };
    }
  }
  return best;
}

/**
 * Classifies an action. Pure function — no chrome APIs — so it is exhaustively
 * unit-testable and identical for every initiator.
 */
export function classifyAction(action: BrowserAction, ctx: PolicyContext): PolicyDecision {
  const reasons: string[] = [];
  const state: { level: RiskLevel } = { level: 'low' };
  const raise = (to: RiskLevel, reason: string) => {
    reasons.push(reason);
    if (to === 'blocked' || (to === 'sensitive' && state.level === 'low')) state.level = to;
  };

  // Tab-management actions that do not touch page content need no domain check.
  const needsDomain = !['listTabs', 'switchTab', 'closeTab', 'back', 'forward'].includes(action.type);
  if (needsDomain) {
    const verdict = checkDomain(ctx.url, ctx.domainPolicy);
    if (!verdict.allowed) raise('blocked', verdict.reason);
  }

  if (ctx.frameUrl !== undefined) {
    const verdict = checkDomain(ctx.frameUrl, ctx.domainPolicy);
    if (!verdict.allowed) raise('blocked', `Embedded frame: ${verdict.reason}`);
    if (isManualOnlyDomain(ctx.frameUrl)) raise('blocked', 'The embedded frame is from a manual-only site: the agent may not read or interact with it. Please review it yourself.');
    if (isChallengeFrameUrl(ctx.frameUrl)) raise('blocked', 'The embedded frame is a human-verification challenge: BrowserAgent never interacts with one. The owner completes it.');
  }

  if (action.type === 'navigate' || action.type === 'openTab') {
    const refusal = manualOnlyNavigationRefusal(ctx.url);
    if (refusal) raise('blocked', refusal);
    // A refusal stays a refusal: the new-site reason is not added to it (owner decision 2026-12-20, supervised new sites).
    // Autonomous mode is not asked about a new site (owner decision 2026-12-20); an exfiltration-shaped address
    // is still asked about in every mode, and the domain policy and manual-only refusals above always apply.
    if (ctx.initiator === 'agent' && ctx.navigationScope && state.level !== 'blocked') {
      const why = navigationScopeReason(ctx.url, ctx.navigationScope, { newSites: ctx.mode !== 'autonomous' });
      if (why) raise('sensitive', why);
    }
  } else if (isManualOnlyDomain(ctx.url) && (PAGE_READ.has(action.type) || 'target' in action || action.type === 'pressKey' || action.type === 'clickAt')) {
    raise('blocked', 'This site is manual-only: the agent does not read or interact with it. Please review it yourself.');
  }

  if (PAGE_CHANGING.has(action.type)) {
    const profile = profileFor(ctx.domainProfiles, [ctx.url, ctx.frameUrl]);
    if (profile?.mode === 'read_only') raise('blocked', `This workflow may only read pages on ${profile.domain} (read-only permission profile); the action was not performed.`);
    else if (profile?.mode === 'approve_changes') raise('sensitive', `This workflow needs your approval for every change on ${profile.domain} (permission profile).`);
  }

  const t = ctx.target;
  if (t?.sensitiveField && (action.type === 'type' || action.type === 'pressKey')) {
    raise('blocked', `Typing into ${t.sensitiveField} fields is never automated. Enter it yourself.`);
  }

  switch (action.type) {
    case 'click': {
      if (action.expectedApplication) raise('sensitive', 'Submits a reviewed application.');
      if (t) {
        if (submitsForm(t)) raise('sensitive', 'Control submits a form.');
        const why = consequentialControl(t);
        if (why) raise('sensitive', why);
      }
      break;
    }
    case 'clickAt': {
      // A point chosen from a screenshot is the agent's guess: the user always sees where it lands first.
      raise('sensitive', 'Clicks a point the agent chose from a screenshot, not a known control.');
      if (t?.sensitiveField) raise('blocked', `The point is on a ${t.sensitiveField} field, which is hidden from the model. Use it yourself.`);
      if (t) {
        if (submitsForm(t)) raise('sensitive', 'Control submits a form.');
        const m = englishSensitiveWord(describeTarget(t));
        if (m) raise('sensitive', `Control label suggests a consequential action ("${m}").`);
      }
      break;
    }
    case 'check':
    case 'select': {
      // #239: setting a state clicks the control. An in-form <button> without a type (a toggle written as a plain
      // button) is a submit button, so the "check" submits its form: the same implicit submit a click would be.
      if (action.type === 'check' && t && submitsForm(t)) raise('sensitive', 'Control submits a form.');
      // #46 audit PI-2: a checkbox or option can be as consequential as a button ("Delete my data",
      // "Enable auto-pay", "Make profile public"). Labels only: an unlabeled box is not assumed risky.
      const desc = [t ? describeTarget(t) : '', action.type === 'select' ? action.value : ''].filter(Boolean).join(' ');
      const en = desc ? englishSensitiveWord(desc) : undefined;
      const word = en ? undefined : desc ? (matchSensitiveLabel(desc) ?? matchSensitiveEmoji(desc)) : undefined;
      if (en) raise('sensitive', `Control label suggests a consequential action ("${en}").`);
      else if (word) raise('sensitive', `Control label suggests a consequential action ("${word.word}", ${word.category}).`);
      break;
    }
    case 'type':
      if (action.pressEnter) raise('sensitive', 'Pressing Enter may submit a form.');
      break;
    case 'pressKey':
      if (/^(enter|numpadenter)$/i.test(action.key) && (t?.inForm ?? true)) raise('sensitive', 'Pressing Enter may submit a form.');
      break;
    case 'closeTab':
      raise('sensitive', 'Closing a tab may discard unsaved work.');
      break;
    default:
      break;
  }

  const { level } = state;
  const requiresApproval = level === 'sensitive' || (level === 'low' && modeRequiresApproval(action, ctx));
  return { level, reasons, requiresApproval };
}

/** Symbols that label navigation and disclosure controls (pagination, close, expand, more). */
const BENIGN_SYMBOLS = /^[\s‹›«»<>←→↑↓⟨⟩×✕✖✗+\-−…⋮⋯☰▾▴▸◂▼▲►◄|/]+$/u;

/**
 * Why clicking `t` may be consequential (#25), or undefined: the English
 * word list, then any-language labels and emoji, then, for controls without
 * a readable label, their icon. A button with neither a label nor a
 * recognisable icon is unknown and needs approval; a plain link is not.
 */
function consequentialControl(t: ResolvedElement): string | undefined {
  const desc = describeTarget(t);
  const en = englishSensitiveWord(desc);
  if (en) return `Control label suggests a consequential action ("${en}").`;
  const word = matchSensitiveLabel(desc) ?? matchSensitiveEmoji(desc);
  if (word) return `Control label suggests a consequential action ("${word.word}", ${word.category}).`;
  const label = normalizeLabel(desc);
  // An icon-font ligature ("shopping_cart") is the icon, not a label.
  const ligature = !!label && !!t.icon && normalizeLabel(t.icon).includes(label);
  if (!ligature && /[\p{L}\p{N}]/u.test(label)) return undefined; // labelled, and nothing consequential in it
  const icon = classifyIcon(t.icon);
  if (icon.kind === 'sensitive') return `Icon-only control looks consequential (icon "${icon.token}", ${icon.category}).`;
  if (icon.kind === 'benign' || (desc.trim() && BENIGN_SYMBOLS.test(desc))) return undefined;
  if (t.tag === 'a' && t.href && !/^javascript:/i.test(t.href)) return undefined; // navigation, checked on arrival
  return 'Control has no label or icon the agent can check; it may be consequential.';
}

/** Mode-based approval for low-risk actions proposed by the agent or a workflow. */
function modeRequiresApproval(action: BrowserAction, ctx: PolicyContext): boolean {
  if (ctx.initiator === 'user') return false; // the user issued it directly
  if (READ_ONLY.has(action.type)) return false;
  return ctx.mode === 'assisted';
}

/** Whether the agent may read an embedded frame whose document is at `url` (FrameReader). */
export function framePolicy(policy: DomainPolicySettings): (url: string) => { allowed: true } | { allowed: false; reason: string; restricted?: boolean } {
  return (url) => {
    if (isRestrictedUrl(url)) return { allowed: false, reason: 'Browser-internal or protected frame.', restricted: true };
    const v = checkDomain(url, policy);
    if (!v.allowed) return v;
    if (isManualOnlyDomain(url)) return { allowed: false, reason: 'Manual-only site: the agent does not read it.' };
    if (isChallengeFrameUrl(url)) return { allowed: false, reason: 'Human-verification challenge: the agent never reads or acts in it.' };
    return { allowed: true };
  };
}
