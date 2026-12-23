import type { CandidateService } from '../candidate/service';
import type { CandidateRequest } from '../shared/types/candidateMessages';
import type { UiRequest, UiResponseMap } from '../shared/types/messages';
import { AgentError } from '../shared/types/results';

export interface CandidateDeps {
  service: CandidateService;
}

export function isCandidateRequest(req: UiRequest): req is CandidateRequest {
  return req.type.startsWith('candidate');
}

/**
 * Candidate profile routes (#342): local data only. Nothing is logged or
 * audited here, and an unexpected error is replaced by a fixed text, because
 * its message could carry candidate content.
 */
export async function routeCandidate(req: CandidateRequest, d: CandidateDeps): Promise<UiResponseMap[CandidateRequest['type']]> {
  try {
    return await dispatch(req, d.service);
  } catch (e) {
    if (e instanceof AgentError) throw e;
    throw new AgentError('INTERNAL', 'The candidate profile could not be read or saved.', false);
  }
}

async function dispatch(req: CandidateRequest, s: CandidateService): Promise<UiResponseMap[CandidateRequest['type']]> {
  switch (req.type) {
    case 'candidateProfiles':
      return s.profiles();
    case 'candidateProfileCreate':
      return s.createProfile(req.name);
    case 'candidateProfileDelete':
      await s.deleteProfile(req.profileId);
      return true;
    case 'candidateProfileGet':
      return s.view(req.profileId);
    case 'candidateFactSave':
      return s.saveFact(req.profileId, req.fact, req.edit);
    case 'candidateFactVerify':
      return s.verifyFact(req.profileId, req.id, req.revision);
    case 'candidateFactDelete':
      await s.deleteFact(req.profileId, req.id);
      return true;
    case 'candidateAttachmentSave':
      return s.saveAttachment(req.profileId, req.kind, req.file, req.id);
    case 'candidateAttachmentCheck':
      return s.checkAttachment(req.profileId, req.id, req.sha256);
    case 'candidateAttachmentDelete':
      await s.deleteAttachment(req.profileId, req.id);
      return true;
    case 'candidateImportPreview':
      return s.previewImport(req.profileId, req.file);
    case 'candidateImportApply':
      return s.applyImport(req.profileId, req.file, req.digest);
    case 'candidateExport':
      return s.export(req.profileId);
    case 'candidateDraftPreview':
      return s.previewDraft(req.profileId, req.input);
    case 'candidateDraftSave':
      return s.saveDraft(req.profileId, req.input, req.digest);
    case 'candidateDraftDelete':
      await s.deleteDraft(req.profileId, req.id);
      return true;
    case 'candidateDraftExport':
      return s.exportDraft(req.profileId, req.id);
    default:
      throw new AgentError('INVALID_ACTION', 'Unknown candidate request.', false);
  }
}
