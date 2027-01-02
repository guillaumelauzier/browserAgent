import { describe, expect, it, vi } from 'vitest';
import { AgentError } from '../../src/shared/types/results';
import { DrivePublicationVerifier } from '../../src/research/loop/DriveVerifier';
import { driveAccessDiagnostic } from '../../src/research/loop/driveAccessDiagnostic';

const folder = { id: 'synthetic-folder', name: 'Synthetic folder', mimeType: 'application/vnd.google-apps.folder', trashed: false };

describe('Drive destination authorization', () => {
  it('uses the required read grant for exact/pool preflight, preserving metadata-only legacy checks', async () => {
    const meta = { fileMeta: vi.fn(async () => folder), listFolder: vi.fn(async () => []) };
    const content = { fileMeta: vi.fn(async () => folder), readText: vi.fn(async () => '') };
    const v = new DrivePublicationVerifier(meta, content);
    expect(await v.checkFolder(folder.id)).toEqual({ ok: true, name: folder.name });
    expect(meta.fileMeta).toHaveBeenCalledTimes(1);
    expect(content.fileMeta).not.toHaveBeenCalled();
    expect(await v.checkFolder(folder.id, true)).toEqual({ ok: true, name: folder.name });
    expect(content.fileMeta).toHaveBeenCalledWith(folder.id);
    expect(content.readText).not.toHaveBeenCalled();
    expect(meta.fileMeta).toHaveBeenCalledTimes(1);
  });

  it('does not treat metadata access as sufficient for a content-required loop', async () => {
    const meta = { fileMeta: vi.fn(async () => folder), listFolder: vi.fn(async () => []) };
    const v = new DrivePublicationVerifier(meta);
    expect(await v.checkFolder(folder.id, true)).toMatchObject({ ok: false, reason: 'auth' });
    expect(meta.fileMeta).not.toHaveBeenCalled();
    const content = { fileMeta: vi.fn(async () => { throw new AgentError('AUTH_REQUIRED', 'PRIVATE_TEST_VALUE', false, { kind: 'scope_insufficient' }); }) };
    expect(await new DrivePublicationVerifier(meta, content).checkFolder(folder.id, true)).toMatchObject({ ok: false, reason: 'auth', message: expect.stringContaining('required Drive read permissions') });
    expect(meta.fileMeta).not.toHaveBeenCalled();
  });

  it.each([
    ['DATA_SOURCE_ERROR', { status: 403, reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }, 'auth', 'read permissions'],
    ['DATA_SOURCE_ERROR', { status: 403, reason: 'SERVICE_DISABLED' }, 'denied', 'API is unavailable'],
    ['DATA_SOURCE_ERROR', { status: 403, reason: 'domainPolicy' }, 'denied', 'Workspace policy'],
    ['DATA_SOURCE_ERROR', { status: 403 }, 'denied', 'does not establish the cause'],
    ['DATA_SOURCE_ERROR', { httpStatus: 403, kind: 'rate_limit' }, 'error', 'limiting requests'],
    ['DATA_SOURCE_ERROR', { status: 403, reason: 'dailyLimitExceeded' }, 'error', 'quota is exhausted'],
    ['INVALID_STATE', { kind: 'account_mismatch' }, 'auth', 'bound account'],
    ['AUTH_REQUIRED', { kind: 'not_configured' }, 'auth', 'not configured'],
    ['AUTH_REQUIRED', { kind: 'connection_changed' }, 'auth', 'changed during sign-in'],
    ['AUTH_REQUIRED', { kind: 'disconnected' }, 'auth', 'explicitly disconnected'],
    ['AUTH_REQUIRED', { kind: 'not_signed_in' }, 'auth', 'silent sign-in'],
    ['AUTH_REQUIRED', { kind: 'session_expired' }, 'auth', 'silent sign-in'],
    ['AUTH_REQUIRED', { status: 401, kind: 'auth_revoked' }, 'auth', 'DRIVE_AUTH_REVOKED'],
    ['NOT_FOUND', { status: 404 }, 'missing', 'was not found'],
  ] as const)('classifies %s %j safely', (code, details, reason, message) => {
    expect(driveAccessDiagnostic(code, details, 'The folder')).toMatchObject({ reason, message: expect.stringContaining(message) });
  });

  it('never reflects unknown provider reason or free-text error', async () => {
    const meta = { fileMeta: vi.fn(async () => { throw new AgentError('DATA_SOURCE_ERROR', 'PRIVATE_TEST_VALUE', false, { status: 403, reason: 'PRIVATE_TEST_REASON' }); }), listFolder: vi.fn(async () => []) };
    const result = await new DrivePublicationVerifier(meta).checkFolder(folder.id);
    expect(result).toMatchObject({ ok: false, reason: 'denied' });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_TEST');
  });

  it('does not substitute a similarly named file after permission to the reported document was denied', async () => {
    const meta = {
      fileMeta: vi.fn(async () => { throw new AgentError('DATA_SOURCE_ERROR', 'PRIVATE_TEST_VALUE', false, { status: 403 }); }),
      listFolder: vi.fn(async () => [{ id: 'OtherSyntheticDoc', name: 'Research report' }]),
    };
    const v = new DrivePublicationVerifier(meta);
    const result = await v.verify({
      assignment: { agent: 'perplexity', researchId: 'SYN-W1', expectedFile: 'Research report', driveFolderId: folder.id },
      report: { status: 'published', fileId: 'PrivateSyntheticDoc', agent: 'perplexity', researchId: 'SYN-W1' },
      notBefore: 1,
      settings: { mode: 'metadata', minChars: 0, publicationTimeoutMs: 60_000 },
      claimed: [],
    });
    expect(result).toMatchObject({ status: 'error', auth: false, message: expect.stringContaining('permission denied') });
    expect(meta.listFolder).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('PRIVATE_TEST');
  });
});
