/**
 * Message handler of the offscreen OCR document (#3). Accepts only
 * `bia-ocr` requests from this extension (the service worker), runs them on
 * the local Tesseract.js runner one at a time, and answers with words and
 * lines in image pixels. `cancel` terminates the engine; the next request
 * starts a new one. Every other message (side panel ↔ background traffic is
 * broadcast to extension pages too) is ignored.
 *
 * With `upscale` (#136) and a `resize` function (a canvas in the offscreen
 * document), the image is read as captured and enlarged, and the two reads
 * are merged (`mergeRawPages`) with boxes in the original image's pixels, so
 * the caller never sees the factor. A factor outside 1..`OCR_MAX_UPSCALE` is
 * refused.
 */
import { OCR_CHANNEL, type OcrResponseMessage } from './ocrProtocol';
import type { TesseractRunner } from './ocrRunner';
import { mergeRawPages, OCR_MAX_UPSCALE, scaleRawPage } from './ocrPreprocess';

/** Enlarges a PNG/JPEG data URL by `k` and returns a PNG data URL. */
export type ImageResizer = (image: string, k: number) => Promise<string>;

type Sender = { id?: string; url?: string };

export function createOcrMessageHandler(runner: TesseractRunner, extensionId: string, extensionOrigin: string, resize?: ImageResizer) {
  return (msg: unknown, sender: Sender, sendResponse: (r: OcrResponseMessage | { ok: true }) => void): boolean | undefined => {
    const m = msg as { channel?: unknown; cmd?: unknown; image?: unknown; upscale?: unknown } | null;
    if (!m || typeof m !== 'object' || m.channel !== OCR_CHANNEL) return undefined;
    if (sender.id !== extensionId || !sender.url?.startsWith(extensionOrigin)) return undefined;
    if (m.cmd === 'cancel') {
      void runner.terminate().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (m.cmd === 'recognize' && typeof m.image === 'string' && /^data:image\/(png|jpeg);base64,/.test(m.image)) {
      const k = m.upscale === undefined ? 1 : m.upscale;
      if (typeof k !== 'number' || !Number.isFinite(k) || k < 1 || k > OCR_MAX_UPSCALE) {
        sendResponse({ ok: false, error: 'unsupported OCR upscale factor' });
        return undefined;
      }
      const image = m.image;
      const read = async () => {
        const plain = await runner.recognize(image);
        if (k === 1 || !resize) return plain;
        return mergeRawPages(plain, scaleRawPage(await runner.recognize(await resize(image, k)), k));
      };
      read().then(
        (raw) => sendResponse({ ok: true, raw }),
        (e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }),
      );
      return true;
    }
    sendResponse({ ok: false, error: 'unsupported OCR request' });
    return undefined;
  };
}
