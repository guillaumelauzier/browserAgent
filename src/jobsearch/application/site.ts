/**
 * Whether a form may be filled in (#363) or submitted (#364) on a site. Job boards follow the
 * registry (#341) and stay manual. An employer's own site is not in the
 * registry: the owner confirms it for one job.
 */
import { decideJobAction, MANUAL_PATH } from '../../integrations/jobs/decide';
import { JOB_SOURCES as REGISTERED, type JobMarket } from '../../integrations/jobs/registry';
import { isManualOnlyDomain } from '../../security/policy/SecurityPolicy';
import { JOB_SOURCES } from '../sources';
import { sourceOf } from '../sources/contract';

export type FormSite =
  | { mode: 'confirm'; origin: string }
  | { mode: 'manual'; reason: string };

export interface FormSourceScope {
  market: JobMarket;
  sourceId: string;
  locale: string;
}

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

export function formSite(url: string | undefined, employer: string, now: number, action: 'draft_form' | 'submit_application' = 'draft_form', scope?: FormSourceScope): FormSite {
  let u: URL;
  try {
    u = new URL(url ?? '');
  } catch {
    return { mode: 'manual', reason: 'Open the application form in a tab first.' };
  }
  if (u.username || u.password) return { mode: 'manual', reason: 'The address contains credentials. Open the employer’s public application address.' };
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { mode: 'manual', reason: 'Open the application form in a tab first.' };
  if (u.protocol === 'http:' && !LOOPBACK.test(u.hostname)) return { mode: 'manual', reason: 'This site is not encrypted (http), so your answers could be read on the way. Look for its https address.' };
  if (isManualOnlyDomain(u.href)) return { mode: 'manual', reason: `${u.hostname} is manual-only. ${MANUAL_PATH[action]}` };
  const board = sourceOf(u.href, JOB_SOURCES);
  if (board) {
    const pair = scope?.sourceId === board.id ? REGISTERED.find((p) => p.provider === board.id && p.market === scope.market) : undefined;
    // This is the policy preflight. The content read still has to verify the employer and job before any action.
    const allowed = pair && scope && decideJobAction({ market: pair.market, provider: pair.provider, locale: scope.locale,
      action, url: u.href, expectedEmployer: employer, landedEmployer: employer }, now).allowed;
    if (!allowed) return { mode: 'manual', reason: `${board.name} is a job board without a reviewed permission for this. ${MANUAL_PATH[action]}` };
  }
  return { mode: 'confirm', origin: u.origin };
}
