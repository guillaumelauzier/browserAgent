/** Fixed local diagnostics. Provider free text is deliberately not reflected in UI or logs. */
export function driveAccessDiagnostic(code: string, details: Record<string, unknown> | undefined, what: string): {
  reason: 'auth' | 'missing' | 'denied' | 'error'; message: string;
} {
  const kind = details?.kind;
  const reason = details?.reason;
  const status = details?.status ?? details?.httpStatus;
  if (kind === 'drive_file_identity') {
    return { reason: 'error', message: '[DRIVE_FILE_IDENTITY] Google returned metadata for a different or unidentified file. Check the original document link before retrying.' };
  }
  if (kind === 'drive_export_html') {
    return { reason: 'denied', message: '[DRIVE_EXPORT_UNVERIFIED] Google returned a page instead of document text. Check that the bound account can open and export the original document.' };
  }
  if (kind === 'auth_revoked' || status === 401) {
    return { reason: 'auth', message: '[DRIVE_AUTH_REVOKED] Google rejected the current authorization. Use Resolve Google Drive access to reconnect the bound account, then verify the destination again.' };
  }
  if (kind === 'not_configured') {
    return { reason: 'auth', message: 'Google sign-in is not configured in this build. Check Settings → Google account and the OAuth client configuration.' };
  }
  if (kind === 'disconnected') {
    return { reason: 'auth', message: 'Google was explicitly disconnected. Use Resolve Google Drive access to reconnect before resuming.' };
  }
  if (kind === 'connection_changed') {
    return { reason: 'auth', message: 'The Google connection changed during sign-in. Review the selected OAuth client and reconnect the authorized account.' };
  }
  if (kind === 'not_signed_in' || kind === 'session_expired') {
    return { reason: 'auth', message: 'The Google session is missing or expired and silent sign-in did not succeed. Use Resolve Google Drive access to reconnect the authorized account.' };
  }
  if (kind === 'account_changed' || kind === 'account_mismatch') {
    return { reason: 'auth', message: 'The Google account changed or does not match the bound account. Reconnect the original authorized account.' };
  }
  if (kind === 'scope_insufficient' || reason === 'insufficientPermissions' || reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' || reason === 'insufficientScopes') {
    return { reason: 'auth', message: 'Google did not grant the required Drive read permissions. Use Resolve Google Drive access and grant the requested read access.' };
  }
  if (reason === 'accessNotConfigured' || reason === 'SERVICE_DISABLED' || reason === 'API_DISABLED') {
    return { reason: 'denied', message: 'The Google Drive API is unavailable for the OAuth project. Check that Google Drive API is enabled for that project, then reconnect.' };
  }
  if (reason === 'domainPolicy' || reason === 'appNotAuthorizedToFile') {
    return { reason: 'denied', message: 'Google denied this application access to the resource. Check Workspace policy and folder permissions; do not change sharing automatically.' };
  }
  if (reason === 'dailyLimitExceeded' || reason === 'quotaExceeded' || reason === 'storageQuotaExceeded' || reason === 'dailyLimitExceededUnreg' || reason === 'RATE_LIMIT_EXCEEDED_QUOTA') {
    return { reason: 'error', message: 'Google Drive quota is exhausted. Check the project quota before retrying.' };
  }
  if (kind === 'rate_limit' || status === 429) {
    return { reason: 'error', message: 'Google Drive is limiting requests. Wait a minute, then try again.' };
  }
  if (code === 'AUTH_REQUIRED') {
    return { reason: 'auth', message: 'Connect Google Drive (Research loop → Google Drive) so documents can be checked.' };
  }
  if (code === 'NOT_FOUND' || status === 404) {
    return { reason: 'missing', message: `${what} was not found, or this Google account cannot see it. Check the saved destination and authorized account.` };
  }
  if (status === 403 || kind === 'permission_denied') {
    return { reason: 'denied', message: `${what} cannot be read (permission denied). Check the connected account, Drive API and folder permissions. This response alone does not establish the cause.` };
  }
  return { reason: 'error', message: `${what} could not be checked. Retry or inspect the Google connection.` };
}
