import type { ErrorCode } from '../types/results';

/** Errors that prove the action was not performed: the controller refused or failed before dispatching it. */
export const NOT_PERFORMED: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'TARGET_NOT_FOUND',
  'AMBIGUOUS_TARGET',
  'TARGET_NOT_INTERACTABLE',
  'TARGET_OCCLUDED',
  'RESTRICTED_PAGE',
  'PERMISSION_REQUIRED',
  'POLICY_BLOCKED',
  'APPROVAL_REJECTED',
  'APPROVAL_STALE',
  'INVALID_ACTION',
  'TAB_NOT_FOUND',
  'STALE_REF',
  'CONSENT_REQUIRED',
  'BUDGET_EXCEEDED',
]);
