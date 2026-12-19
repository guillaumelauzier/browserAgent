// Offscreen document entry (#3): local OCR with the packaged Tesseract.js engine.
import { assertPackagedPaths, createTesseractRunner, extensionOcrPaths } from '../../src/vision/ocrRunner';
import { createOcrMessageHandler } from '../../src/vision/offscreenOcrHandler';

const origin = chrome.runtime.getURL('');
const paths = extensionOcrPaths((p) => chrome.runtime.getURL(p));
assertPackagedPaths(paths, origin);
chrome.runtime.onMessage.addListener(createOcrMessageHandler(createTesseractRunner(paths), chrome.runtime.id, origin));
