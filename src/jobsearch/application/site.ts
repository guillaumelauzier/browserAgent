/**
 * Whether a form may be filled in on a site (#363). Job boards follow the
 * registry (#341) and stay manual. An employer's own site is not in the
 * registry: the owner confirms it for one job.
 */
import { decideJobAction, MANUAL_PATH } from '../../integrations/jobs/decide';
import { JOB_SOURCES as REGISTERED } from '../../integrations/jobs/registry';
import { isManualOnlyDomain } from '../../security/policy/SecurityPolicy';
import { JOB_SOURCES } from '../sources';
import { sourceOf } from '../sources/contract';

export type FormSite =
  | { mode: 'confirm'; origin: string }
  | { mode: 'manual'; reason: string };

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

export function formSite(url: string | undefined, employer: string, now: number): FormSite {
  let u: URL;
  try {
    u = new URL(url ?? '');
  } catch {
    return { mode: 'manual', reason: 'Open the application form in a tab first.' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { mode: 'manual', reason: 'Open the application form in a tab first.' };
  if (u.protocol === 'http:' && !LOOPBACK.test(u.hostname)) return { mode: 'manual', reason: 'This site is not encrypted (http), so your answers could be read on the way. Look for its https address.' };
  if (isManualOnlyDomain(u.href)) return { mode: 'manual', reason: `${u.hostname} is manual-only. ${MANUAL_PATH.draft_form}` };
  const board = sourceOf(u.href, JOB_SOURCES);
  if (board) {
    const allowed = REGISTERED.filter((p) => p.provider === board.id).some((p) => p.sites.some((s) => decideJobAction({ market: p.market, provider: p.provider, locale: s.locale, action: 'draft_form', url: u.href, expectedEmployer: employer, landedEmployer: employer }, now).allowed));
    if (!allowed) return { mode: 'manual', reason: `${board.name} is a job board without a reviewed permission for this. ${MANUAL_PATH.draft_form}` };
  }
  return { mode: 'confirm', origin: u.origin };
}
