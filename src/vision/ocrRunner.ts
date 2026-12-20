/**
 * Tesseract.js runner (#3). Used by the offscreen document (extension) and by
 * the Node integration test. The engine is created lazily on the first
 * recognition, runs one job at a time and can be terminated at any moment
 * (cancellation, timeout, idle); the next job creates a new one.
 *
 * In the extension every engine file (worker script, WASM core, English
 * language data) is part of the package: `extensionOcrPaths` builds
 * chrome-extension:// URLs and `assertPackagedPaths` refuses anything else,
 * so Tesseract.js never falls back to its CDN defaults. `cacheMethod: 'none'`
 * keeps it from writing the language data to IndexedDB.
 */
import { createWorker, OEM, PSM, type Worker as TesseractWorker } from 'tesseract.js';
import { pageToRaw, type RawOcrPage } from './ocrProtocol';

export interface TesseractPaths {
  /** Worker script (browser only; Node uses the package's own worker). */
  workerPath?: string;
  /** One WASM core file (browser only). */
  corePath?: string;
  /** Directory holding eng.traineddata.gz. */
  langPath: string;
}

/** Where the build puts the engine files inside the package (see vite.config.ts). */
export const OCR_ASSET_DIR = 'ocr';
export const OCR_ASSETS = { worker: 'worker.min.js', core: 'tesseract-core-simd-lstm.wasm.js', lang: 'eng.traineddata.gz' } as const;

/** Packaged engine paths, from `chrome.runtime.getURL`. */
export function extensionOcrPaths(getURL: (path: string) => string): Required<TesseractPaths> {
  return {
    workerPath: getURL(`${OCR_ASSET_DIR}/${OCR_ASSETS.worker}`),
    corePath: getURL(`${OCR_ASSET_DIR}/${OCR_ASSETS.core}`),
    langPath: getURL(OCR_ASSET_DIR),
  };
}

/** Throws unless every path is inside the extension package (`origin`, e.g. chrome-extension://<id>/). */
export function assertPackagedPaths(paths: TesseractPaths, origin: string): void {
  if (!/^chrome-extension:\/\/[^/]+\/$/.test(origin)) throw new Error('OCR engine paths need the extension origin.');
  for (const [k, v] of Object.entries(paths)) {
    if (typeof v !== 'string' || !v.startsWith(origin)) throw new Error(`OCR engine ${k} must be a file of the extension package.`);
  }
}

export interface TesseractRunner {
  recognize(image: string): Promise<RawOcrPage>;
  /** Stops the engine (a running job rejects). The next recognize starts a new one. */
  terminate(): Promise<void>;
  readonly loaded: boolean;
}

type CreateWorker = typeof createWorker;

/**
 * A lazily created, terminable Tesseract.js engine, LSTM only. The extension
 * bundles English only (ADR-015); `langs` exists for the calibration
 * experiments in docs/OCR-CALIBRATION.md, with data in `paths.langPath`.
 */
export function createTesseractRunner(paths: TesseractPaths, create: CreateWorker = createWorker, langs: readonly string[] = ['eng']): TesseractRunner {
  let worker: Promise<TesseractWorker> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const options = {
    langPath: paths.langPath,
    ...(paths.workerPath && { workerPath: paths.workerPath, workerBlobURL: false }),
    ...(paths.corePath && { corePath: paths.corePath }),
    cacheMethod: 'none',
    gzip: true,
  };
  // Sparse text: a page screenshot is scattered labels and buttons, not one block of prose
  // (Tesseract.js defaults to a single block, which misses text inside drawn boxes).
  const setup = async () => {
    const w = await create(langs.length === 1 ? langs[0]! : [...langs], OEM.LSTM_ONLY, options);
    await w.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
    return w;
  };
  const get = () => (worker ??= setup().catch((e: unknown) => {
    worker = undefined;
    throw e;
  }));
  return {
    get loaded() {
      return worker !== undefined;
    },
    recognize(image: string) {
      const job = queue.then(async () => {
        const w = await get();
        const r = await w.recognize(image, {}, { blocks: true, text: false });
        return pageToRaw(r.data);
      });
      queue = job.catch(() => undefined);
      return job;
    },
    async terminate() {
      const w = worker;
      worker = undefined;
      // A job the terminated engine never answers must not block the next one.
      queue = Promise.resolve();
      if (w) await (await w.catch(() => undefined))?.terminate().catch(() => undefined);
    },
  };
}
