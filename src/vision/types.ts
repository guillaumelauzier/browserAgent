/** Milestone 4 contracts — visual intelligence. Interfaces only. */
import type { BoundingBox } from '../shared/types/results';
import type { CaptureIdentity, OcrEngineInfo } from './ocr';

export interface Screenshot {
  dataUrl: string;
  width: number;
  height: number;
  devicePixelRatio: number;
  url: string;
}

/** @deprecated Pixel boxes without engine or capture identity; use OcrToken / OcrResult from ./ocr (#16). */
export interface OcrWord { text: string; box: BoundingBox; confidence: number }

/**
 * An OCR engine. Its output is untrusted: callers pass it through
 * validateOcrResult with the capture they asked about before using it (#16).
 */
export interface OcrProvider {
  readonly engine: OcrEngineInfo;
  recognize(shot: Screenshot, capture: CaptureIdentity): Promise<unknown>;
}

export interface VisualElement {
  label: string;
  kind: 'button' | 'link' | 'input' | 'icon' | 'text' | 'image' | 'other';
  box: BoundingBox;
  confidence: number;
  /** Set when the visual element was matched to a DOM element ("set-of-marks"). */
  ref?: string;
}

export interface VisionProvider {
  /** Requires explicit user consent (settings.privacy.allowExternalModelScreenshots). */
  describeLayout(shot: Screenshot): Promise<{ summary: string; elements: VisualElement[] }>;
  locate(shot: Screenshot, description: string): Promise<VisualElement[]>;
}
