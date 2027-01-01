import { readPage } from '../../src/qa/content/pageReader';

(globalThis as typeof globalThis & { __biaReadQaContent?: (url: string) => ReturnType<typeof readPage> | null }).__biaReadQaContent =
  (url) => location.href === url ? readPage(document) : null;
