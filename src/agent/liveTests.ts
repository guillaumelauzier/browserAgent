import type { PagePart } from './types';

/**
 * The owner's live tests 01–07 of #144 (docs/LIVE-TESTING-144.md), word for
 * word, and the parts each must read. Each must be decided as a page read
 * answered without the model; the browser self-test checks that the running
 * build does so, before any task is started.
 */
export const LIVE_TEST_READS: readonly { id: string; instruction: string; parts: readonly PagePart[] }[] = [
  { id: '01', instruction: 'Read the current webpage title only. Do not click or navigate.', parts: ['title'] },
  { id: '02', instruction: 'Extract the visible text from the current webpage. Do not interact with any elements.', parts: ['text'] },
  { id: '03', instruction: 'Extract all links from the current webpage. Do not interact with any elements.', parts: ['links'] },
  { id: '04', instruction: 'What is the URL of the current tab?', parts: ['url'] },
  { id: '05', instruction: 'List the headings on this page. Do not click anything.', parts: ['headings'] },
  { id: '06', instruction: 'Read the page metadata. Do not navigate.', parts: ['meta'] },
  { id: '07', instruction: 'List my open tabs. Do not switch tabs.', parts: ['tabs'] },
];
