import { SCOPES, type GoogleAuth } from '../integrations/google-sheets/GoogleAuth';
import type { ResearchLoopEngine } from '../research/loop/ResearchLoopEngine';
import type { LoopDriveStatus, UiRequest, UiResponseMap } from '../shared/types/messages';

export interface LoopDeps {
  engine: ResearchLoopEngine;
  google: Pick<GoogleAuth, 'status' | 'getToken'>;
}

type LoopRequest = Extract<UiRequest, { type: `loop${string}` }>;

export function isLoopRequest(req: UiRequest): req is LoopRequest {
  return req.type.startsWith('loop');
}

/** The continuous research loop (Milestone 7). */
export async function routeLoop(req: LoopRequest, d: LoopDeps): Promise<UiResponseMap[LoopRequest['type']]> {
  const e = d.engine;
  switch (req.type) {
    case 'loopList':
      return e.list();
    case 'loopCreate':
      return e.create(req.input);
    case 'loopUpdate':
      return e.updateConfig(req.id, req.input);
    case 'loopGet':
      return e.view(req.id);
    case 'loopDelete':
      return e.remove(req.id);
    case 'loopInitialize':
      return e.initialize(req.id, { reinitialize: req.reinitialize === true });
    case 'loopConfirmConfig':
      return e.confirmConfig(req.id, req.accept);
    case 'loopStart':
      return e.start(req.id);
    case 'loopPause':
      return e.pause(req.id);
    case 'loopResume':
      return e.resume(req.id);
    case 'loopStop':
      return e.stop(req.id);
    case 'loopRequestNext':
      return e.requestNext(req.id);
    case 'loopRetryCoordinator':
      return e.retryCoordinator(req.id, { confirmDuplicate: req.confirmDuplicate === true });
    case 'loopRetryAgent':
      return e.retryAgent(req.id, req.agent, { confirmDuplicate: req.confirmDuplicate === true });
    case 'loopResolveUncertain':
      return e.resolveUncertain(req.turnId, req.sent);
    case 'loopRequestPublication':
      return e.requestPublication(req.assignmentId);
    case 'loopVerifyDrive':
      return e.verifyNow(req.id);
    case 'loopAttest':
      return e.attestPublication(req.assignmentId, req.url);
    case 'loopOpenSession':
      await e.openSession(req.id, req.session);
      return true as const;
    case 'loopCommand':
      return e.command(req.command);
    case 'loopEmergencyStop':
      return e.emergencyStopAll();
    case 'loopDriveStatus':
      return driveStatus(d);
    case 'loopDriveConnect':
      // Interactive: opens Google's consent screen for read-only Drive access.
      await d.google.getToken(req.content ? [SCOPES.driveMetadata, SCOPES.driveReadonly] : [SCOPES.driveMetadata], true);
      return driveStatus(d);
  }
}

async function driveStatus(d: LoopDeps): Promise<LoopDriveStatus> {
  const s = await d.google.status();
  return { configured: s.configured, metadata: s.connected && (s.scopes.includes(SCOPES.driveMetadata) || s.scopes.includes(SCOPES.driveReadonly)), content: s.connected && s.scopes.includes(SCOPES.driveReadonly) };
}
