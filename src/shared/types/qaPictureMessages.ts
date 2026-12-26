import type { PictureList, PictureView } from '../../qa/visual/PictureReview';

/** Pictures of the visual checks (#350). `replaces` is the approved picture that was shown with the new one, or null. */
export type QaPictureRequest =
  | { type: 'qaPictureList' }
  | { type: 'qaPictureShow'; id: string; digest: string }
  | { type: 'qaPictureApprove'; id: string; digest: string; replaces: string | null }
  | { type: 'qaPictureDiscard' | 'qaPictureRemove'; id: string }
  | { type: 'qaPictureClear' };

export interface QaPictureResponseMap {
  qaPictureList: PictureList;
  qaPictureShow: PictureView;
  qaPictureApprove: { removed: number };
  qaPictureDiscard: null;
  qaPictureRemove: null;
  qaPictureClear: null;
}
