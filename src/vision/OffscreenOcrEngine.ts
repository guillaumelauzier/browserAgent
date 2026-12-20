/**
 * The local OCR engine as seen from the service worker (#3).
 *
 * Tesseract.js needs a Web Worker and WebAssembly, which a Manifest V3
 * service worker cannot host, so OCR runs in the extension's offscreen
 * document (extension/offscreen/ocr.html). This class:
 *
 * - creates that document lazily, on the first recognition only;
 * - bounds each run: image bytes and pixels, and a timeout after which the
 *   engine is terminated;
 * - asks the document to enlarge low-density screenshots first
 *   (`ocrUpscaleFactor`, #136), within the same pixel bound;
 * - is cancellable with an AbortSignal (the engine is terminated too);
 * - closes the document after an idle period, releasing the engine's memory.
 *
 * The screenshot goes only to that document, inside the extension. Nothing
 * here sends an image or text over the network; the engine files are part of
 * the package (see src/vision/ocrRunner.ts).
 */
import { AgentError } from '../shared/types/results';
import type { CaptureIdentity } from './ocr';
import type { OcrProvider, Screenshot } from './types';
import { DEFAULT_LOCAL_OCR_LIMITS, rawToOcrResult, TESSERACT_ENGINE, type LocalOcrLimits } from './localOcr';
import { OCR_CHANNEL, OFFSCREEN_OCR_PATH, type OcrRequestMessage, type OcrResponseMessage } from './ocrProtocol';
import { ocrUpscaleFactor } from './ocrPreprocess';

/** The offscreen document, as the engine needs it. */
export interface OffscreenHost {
  /** Creates the document if it is not open. */
  ensure(): Promise<void>;
  send(msg: OcrRequestMessage): Promise<unknown>;
  close(): Promise<void>;
}

export interface OffscreenOcrOptions {
  limits?: LocalOcrLimits;
  /** Close the document after this long without a run (ms). */
  idleMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

let seq = 0;

export class OffscreenOcrEngine implements OcrProvider {
  readonly engine = TESSERACT_ENGINE;
  /** Recognitions started (observability; nothing is started before the first OCR request). */
  runs = 0;
  private idle: unknown;
  private readonly limits: LocalOcrLimits;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;

  constructor(private readonly host: OffscreenHost, private readonly o: OffscreenOcrOptions = {}) {
    this.limits = o.limits ?? DEFAULT_LOCAL_OCR_LIMITS;
    this.setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /**
   * Reads the screenshot on this device and returns an (unvalidated) #16 OCR
   * result for `capture`. Callers validate it with `validateOcrResult`.
   */
  async recognize(shot: Screenshot, capture: CaptureIdentity, signal?: AbortSignal): Promise<unknown> {
    if (!/^data:image\/(png|jpeg);base64,/.test(shot.dataUrl)) throw new AgentError('INVALID_STATE', 'OCR needs a PNG or JPEG screenshot.', false);
    if (shot.dataUrl.length > this.limits.maxImageBytes) throw new AgentError('INVALID_STATE', 'The screenshot is too large to read with OCR.', false);
    if (!(capture.imageWidth > 0 && capture.imageHeight > 0) || capture.imageWidth * capture.imageHeight > this.limits.maxImagePixels) {
      throw new AgentError('INVALID_STATE', 'The screenshot has too many pixels to read with OCR.', false);
    }
    if (signal?.aborted) throw new AgentError('INVALID_STATE', 'OCR was cancelled.', false, { reason: 'cancelled' });

    if (this.idle !== undefined) this.clearTimer(this.idle);
    this.idle = undefined;
    this.runs++;
    try {
      await this.host.ensure();
      const upscale = ocrUpscaleFactor(shot.devicePixelRatio, capture.imageWidth, capture.imageHeight, this.limits.maxImagePixels);
      const resp = await this.bounded(this.host.send({ channel: OCR_CHANNEL, cmd: 'recognize', id: `ocr_${++seq}`, image: shot.dataUrl, ...(upscale !== 1 && { upscale }) }), signal);
      const r = resp as Partial<OcrResponseMessage> | undefined;
      if (!r || typeof r !== 'object' || r.ok !== true || !('raw' in r)) {
        const why = r && r.ok === false && typeof r.error === 'string' ? r.error.slice(0, 200) : 'no answer from the OCR engine';
        throw new AgentError('INTERNAL', `OCR failed: ${why}`, true);
      }
      return rawToOcrResult(r.raw, capture, Math.max(this.now(), capture.capturedAt), this.engine, this.limits.maxTokens);
    } finally {
      this.idle = this.setTimer(() => {
        this.idle = undefined;
        void this.host.close().catch(() => undefined);
      }, this.o.idleMs ?? 60_000);
    }
  }

  /** Stops a running recognition and closes the document now. */
  async shutdown(): Promise<void> {
    if (this.idle !== undefined) this.clearTimer(this.idle);
    this.idle = undefined;
    await this.host.close().catch(() => undefined);
  }

  private bounded<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        this.clearTimer(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const stop = (err: AgentError) =>
        finish(() => {
          // The engine may still be working: terminate it so it frees the CPU.
          void this.host.send({ channel: OCR_CHANNEL, cmd: 'cancel' }).catch(() => undefined);
          reject(err);
        });
      const onAbort = () => stop(new AgentError('INVALID_STATE', 'OCR was cancelled.', false, { reason: 'cancelled' }));
      const timer = this.setTimer(() => stop(new AgentError('TIMEOUT', `OCR took longer than ${Math.round(this.limits.timeoutMs / 1000)} s and was stopped.`, true)), this.limits.timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      p.then(
        (v) => finish(() => resolve(v)),
        (e: unknown) => finish(() => reject(e instanceof AgentError ? e : new AgentError('INTERNAL', `OCR failed: ${e instanceof Error ? e.message : String(e)}`, true))),
      );
    });
  }
}

/** The offscreen document through chrome.offscreen (Chrome 109+; getContexts 116+). */
export function chromeOffscreenHost(path = OFFSCREEN_OCR_PATH): OffscreenHost {
  let creating: Promise<void> | undefined;
  const url = () => chrome.runtime.getURL(path);
  const exists = async () => (await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT], documentUrls: [url()] })).length > 0;
  return {
    async ensure() {
      if (await exists()) return;
      const justification = 'Reads text on a screenshot with the bundled OCR engine, on this device only.';
      creating ??= chrome.offscreen.createDocument({ url: path, reasons: [chrome.offscreen.Reason.WORKERS], justification }).finally(() => {
        creating = undefined;
      });
      await creating;
    },
    send: (msg) => chrome.runtime.sendMessage(msg),
    async close() {
      if (await exists()) await chrome.offscreen.closeDocument();
    },
  };
}
