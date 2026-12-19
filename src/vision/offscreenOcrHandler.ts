/**
 * Message handler of the offscreen OCR document (#3). Accepts only
 * `bia-ocr` requests from this extension (the service worker), runs them on
 * the local Tesseract.js runner one at a time, and answers with words and
 * lines in image pixels. `cancel` terminates the engine; the next request
 * starts a new one. Every other message (side panel ↔ background traffic is
 * broadcast to extension pages too) is ignored.
 */
import { OCR_CHANNEL, type OcrResponseMessage } from './ocrProtocol';
import type { TesseractRunner } from './ocrRunner';

type Sender = { id?: string; url?: string };

export function createOcrMessageHandler(runner: TesseractRunner, extensionId: string, extensionOrigin: string) {
  return (msg: unknown, sender: Sender, sendResponse: (r: OcrResponseMessage | { ok: true }) => void): boolean | undefined => {
    const m = msg as { channel?: unknown; cmd?: unknown; image?: unknown } | null;
    if (!m || typeof m !== 'object' || m.channel !== OCR_CHANNEL) return undefined;
    if (sender.id !== extensionId || !sender.url?.startsWith(extensionOrigin)) return undefined;
    if (m.cmd === 'cancel') {
      void runner.terminate().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (m.cmd === 'recognize' && typeof m.image === 'string' && /^data:image\/(png|jpeg);base64,/.test(m.image)) {
      runner.recognize(m.image).then(
        (raw) => sendResponse({ ok: true, raw }),
        (e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }),
      );
      return true;
    }
    sendResponse({ ok: false, error: 'unsupported OCR request' });
    return undefined;
  };
}
