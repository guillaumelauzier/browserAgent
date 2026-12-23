/** What a person still has to check. Automated results never close these tasks. */
import type { QaElement } from '../types';
import type { A11yResult, ManualTask, PageScan } from './types';

type Present = PageScan['present'];
const TASKS: (ManualTask & { when?: (p: Present) => boolean })[] = [
  { id: 'manual.reader.page', screenReader: true, criterion: 'WCAG 2.2 SC 1.3.1, 1.3.2', title: 'Read the page with a screen reader', steps: ['Start the screen reader and read from the top.', 'Go through the lists of headings, landmarks and links.'], expected: 'Everything on the screen is read, in an order that makes sense, and nothing is read that is not there.' },
  { id: 'manual.reader.controls', screenReader: true, criterion: 'WCAG 2.2 SC 4.1.2', title: 'Operate the main controls with a screen reader', steps: ['Tab to each main control and listen.', 'Change its state and listen again.'], expected: 'Name, role and state are announced, and the new state after a change.' },
  { id: 'manual.reader.form', screenReader: true, criterion: 'WCAG 2.2 SC 3.3.1, 3.3.3', title: 'Send the form with mistakes', steps: ['Leave required fields empty and send the form.', 'Listen to what is announced and correct the mistakes.'], expected: 'The error is announced, says which field is wrong and how to correct it.', when: (p) => p.forms },
  { id: 'manual.reader.dialog', screenReader: true, criterion: 'WCAG 2.2 SC 4.1.2, 2.4.3', title: 'Open and close each dialog and menu', steps: ['Open it, listen, move through it with the reading keys, close it.'], expected: 'Its name is announced, the page behind it is not read, and reading goes on where it was.', when: (p) => p.dialogs },
  { id: 'manual.reader.live', screenReader: true, criterion: 'WCAG 2.2 SC 4.1.3', title: 'Status messages', steps: ['Trigger a status message, such as a saved or loading notice.'], expected: 'It is announced without moving the focus, once.', when: (p) => p.live },
  { id: 'manual.images', screenReader: false, criterion: 'WCAG 2.2 SC 1.1.1, 1.4.5', title: 'Judge the text alternatives', steps: ['Compare each text alternative with its image and its purpose here.', 'Look for text inside images and background images.'], expected: 'The alternative serves the same purpose. Decorative images are empty. Text is text, not a picture.', when: (p) => p.images },
  { id: 'manual.headings', screenReader: false, criterion: 'WCAG 2.2 SC 2.4.6, 2.4.4', title: 'Judge headings, labels and link texts', steps: ['Read only the headings, then only the links and field labels.'], expected: 'Each says what it is about without the text around it, or together with it.' },
  { id: 'manual.focus', screenReader: false, criterion: 'WCAG 2.2 SC 2.4.3, 2.4.7', title: 'Watch the focus', steps: ['Tab through the page and back, without a mouse.'], expected: 'You always see where the focus is, and it moves in the order of the work.' },
  { id: 'manual.zoom', screenReader: false, criterion: 'WCAG 2.2 SC 1.4.4, 1.4.10, 1.4.12', title: 'Zoom and text spacing', steps: ['Zoom to 200% and to 400% on a window 1280 pixels wide.', 'Apply larger line, word and letter spacing.'], expected: 'Nothing is cut or overlaps, and reading needs no scrolling in two directions.' },
  { id: 'manual.color', screenReader: false, criterion: 'WCAG 2.2 SC 1.4.1, 1.4.11', title: 'Colour and states', steps: ['Look at links in text, charts, errors and selected items in greyscale.', 'Check hover, focus and selected states and icons.'], expected: 'Colour is never the only sign, and icons and states stand out by at least 3:1.' },
  { id: 'manual.pointer', screenReader: false, criterion: 'WCAG 2.2 SC 2.5.1, 2.5.2, 2.5.7, 1.4.13', title: 'Pointer gestures and hover content', steps: ['Look for dragging, swiping and content that appears on hover.'], expected: 'A single click does the same. Hover content can be reached, stays, and can be closed.' },
  { id: 'manual.media', screenReader: false, criterion: 'WCAG 2.2 SC 1.2.1 to 1.2.5, 1.4.2, 2.2.2', title: 'Audio, video and movement', steps: ['Play each item. Look for movement that starts by itself.'], expected: 'Captions, transcript and audio description are there. Movement and sound can be stopped.', when: (p) => p.media },
  { id: 'manual.time', screenReader: false, criterion: 'WCAG 2.2 SC 2.2.1, 3.2.1 to 3.2.6, 3.3.7, 3.3.8', title: 'Time limits, consistency and sign-in', steps: ['Look for time limits, surprise changes and repeated questions.', 'Compare navigation and help on several pages.'], expected: 'Limits can be extended, nothing changes unasked, and sign-in needs no memory test.' },
];

export function manualTasks(present: Present): ManualTask[] {
  return TASKS.filter((t) => !t.when || t.when(present)).map(({ when: _when, ...task }) => task);
}

/** A person's answer to a manual task, as a result. Only this makes a manual task pass or fail. */
export function answerManual(task: ManualTask, answer: { outcome: 'pass' | 'fail' | 'uncertain'; note?: string; elements?: QaElement[] }, observedAt: number): A11yResult {
  return { checkId: `a11y.${task.id}`, outcome: answer.outcome, method: 'manual', criterion: task.criterion, message: `${task.title}.`, expected: task.expected, observedAt, ...(answer.note && { actual: answer.note.slice(0, 500) }), ...(answer.elements && { elements: answer.elements }) };
}
