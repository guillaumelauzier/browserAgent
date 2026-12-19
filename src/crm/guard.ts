/**
 * LinkedIn manual-only guard for the CRM module (#75).
 *
 * Reuses the repository-wide policy (`MANUAL_ONLY_DOMAINS`, SecurityPolicy):
 * the CRM never navigates, reads, extracts or clicks on LinkedIn. The only
 * thing it offers is a plain link the owner clicks themselves, exactly like
 * any other hyperlink, and a form where the owner types what they saw.
 * CRM network traffic goes to the Google Sheets API only.
 */
import { isManualOnlyDomain } from '../security/policy/SecurityPolicy';
import { AgentError } from '../shared/types/results';
import { normalizeProfileUrl } from './profileUrl';

/** Hosts the CRM sync may contact. */
export const CRM_ALLOWED_API_HOSTS = ['sheets.googleapis.com'] as const;

/** Operations the CRM refuses on manual-only sites, whoever asks. */
export type AutomatedOp = 'navigate' | 'read' | 'extract' | 'click' | 'fetch';

/** Throws for any automated operation on a manual-only (LinkedIn) URL. */
export function assertNotAutomatedOnManualOnly(op: AutomatedOp, url: string): void {
  if (isManualOnlyDomain(url)) {
    throw new AgentError('POLICY_BLOCKED', `LinkedIn is manual-only: the CRM does not ${op} LinkedIn pages. Open the profile yourself and enter what you see.`, false);
  }
}

/** Throws unless the URL is an allowed CRM API endpoint (or the test/e2e mock). */
export function assertCrmApiUrl(url: string, extraHosts: readonly string[] = []): void {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    /* invalid */
  }
  assertNotAutomatedOnManualOnly('fetch', url);
  if (![...CRM_ALLOWED_API_HOSTS, ...extraHosts].includes(host)) throw new AgentError('POLICY_BLOCKED', 'The CRM only talks to the Google Sheets API.', false);
}

export interface ProfileLink {
  href: string;
  target: '_blank';
  rel: 'noopener noreferrer';
}

/**
 * Attributes for the owner-clicked "Open profile" link. A normal anchor: the
 * extension does not open, focus, read or script the tab.
 */
export function profileLink(url: string | undefined): ProfileLink | undefined {
  if (!url) return undefined;
  const r = normalizeProfileUrl(url);
  return r.ok ? { href: r.url, target: '_blank', rel: 'noopener noreferrer' } : undefined;
}
