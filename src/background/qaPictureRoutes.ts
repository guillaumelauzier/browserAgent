import type { PictureReview } from '../qa/visual/PictureReview';
import type { UiRequest } from '../shared/types/messages';
import type { QaPictureRequest, QaPictureResponseMap } from '../shared/types/qaPictureMessages';
import { AgentError } from '../shared/types/results';

export const isQaPictureRequest = (req: UiRequest): req is QaPictureRequest => req.type.startsWith('qaPicture');

function text(v: unknown, name: string, max: number): string {
  if (typeof v !== 'string' || !v || v.length > max) throw new AgentError('INVALID_ACTION', `${name} is missing or not valid.`, false);
  return v;
}
const idOf = (v: unknown) => text(v, 'id', 5_000);
const digestOf = (v: unknown) => text(v, 'digest', 64);

/** Pictures of the visual checks (#350). Only the panel can send these. */
export async function routeQaPicture(req: QaPictureRequest, s: PictureReview): Promise<QaPictureResponseMap[QaPictureRequest['type']]> {
  switch (req.type) {
    case 'qaPictureList':
      return s.list();
    case 'qaPictureShow':
      return s.show(idOf(req.id), digestOf(req.digest));
    case 'qaPictureApprove':
      return s.approve(idOf(req.id), digestOf(req.digest), req.replaces === null ? null : digestOf(req.replaces));
    case 'qaPictureDiscard':
      await s.discard(idOf(req.id));
      return null;
    case 'qaPictureRemove':
      await s.remove(idOf(req.id));
      return null;
    case 'qaPictureClear':
      await s.clear();
      return null;
    default:
      throw new AgentError('INVALID_ACTION', 'Unknown picture request.', false);
  }
}
