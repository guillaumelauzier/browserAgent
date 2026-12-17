import type { ActionResult, VerificationStatus } from '../../shared/types/results';
import type { RiskLevel } from '../../security/policy/types';
import type { Tone } from './primitives';

export function verificationTone(s: VerificationStatus): Tone {
  return s === 'verified' ? 'success' : s === 'failed' ? 'danger' : s === 'no_observable_change' ? 'warning' : 'neutral';
}

export function verificationLabel(s: VerificationStatus): string {
  return { verified: 'Verified', failed: 'Verification failed', no_observable_change: 'No visible change', not_applicable: 'Done' }[s];
}

export function riskTone(r: RiskLevel | undefined): Tone {
  return r === 'blocked' ? 'danger' : r === 'sensitive' ? 'warning' : 'neutral';
}

export function resultTone(r: ActionResult): Tone {
  return r.success ? verificationTone(r.verification.status) : 'danger';
}

export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function errorHint(code: string): string | undefined {
  switch (code) {
    case 'PERMISSION_REQUIRED':
      return 'Grant access to this site using the banner at the top.';
    case 'AMBIGUOUS_TARGET':
      return 'Several elements match. Add more detail, use nth, or pick an element in the Inspector.';
    case 'STALE_REF':
      return 'The page changed. Re-run the Inspector to get fresh element refs.';
    case 'TARGET_OCCLUDED':
      return 'Something (a dialog or banner?) covers the element. Close it first.';
    case 'RESTRICTED_PAGE':
      return 'Chrome does not allow extensions to automate this page.';
    case 'POLICY_BLOCKED':
      return 'Blocked by your security settings or site policy.';
    default:
      return undefined;
  }
}
