import type { JourneyDefinition, JourneyStep } from '../../src/qa/journeys/types';

/** Journeys for the synthetic pages in tests/e2e/fixtures/qa-journeys. The same definition runs on a clean page and on its broken twin. */
const clear: JourneyStep[] = [{ id: 'clear', title: 'Clear the test data', action: { type: 'navigate', url: '{{baseUrl}}/reset.html' }, effect: 'mutates', expect: [{ kind: 'text', contains: 'Test data cleared' }] }];
const base = { schemaVersion: 1, version: 1, budgetMs: 60_000, teardown: clear, resettable: true } as const;
const link = (name: string) => ({ role: 'link', name });

export const editorSave: JourneyDefinition = {
  ...base,
  id: 'editor-save-reopen',
  name: 'Create a document and find it again',
  role: 'Test Editor',
  start: '{{baseUrl}}/editor.html',
  preconditions: [{ kind: 'text', contains: 'Signed in as Test Editor' }],
  data: { title: 'Sample note' },
  steps: [
    { id: 'empty', title: 'Wait until the empty list is loaded', action: { type: 'scroll', direction: 'top' }, expect: [{ kind: 'text', contains: 'No documents yet' }, { kind: 'text', contains: 'Loading documents', absent: true }], covers: ['empty', 'loading'] },
    { id: 'format', action: { type: 'click', target: { role: 'button', name: 'Format' } }, effect: 'view', expect: [{ kind: 'element', target: { role: 'button', name: 'Format' }, expanded: true }] },
    { id: 'no-title', title: 'Save without a title', action: { type: 'click', target: { role: 'button', name: 'Save' } }, expect: [{ kind: 'text', contains: 'Enter a title first' }], covers: ['validation_error'] },
    { id: 'title', action: { type: 'type', target: { label: 'Title' }, text: '{{title}}' } },
    { id: 'save', action: { type: 'click', target: { role: 'button', name: 'Save' } }, during: [{ kind: 'text', contains: 'Saving' }], expect: [{ kind: 'text', contains: 'Saved "{{title}}"' }, { kind: 'element', target: link('{{title}}'), added: 1 }], covers: ['slow'] },
  ],
  goal: { description: 'The new document is stored once.', checks: [{ kind: 'element', target: link('{{title}}'), count: 1 }], readBack: { via: 'reload' } },
  never: [{ kind: 'text', contains: 'Something went wrong' }],
};

export const editorUndo: JourneyDefinition = {
  ...base,
  id: 'editor-create-undo',
  name: 'Undo removes the document',
  start: '{{baseUrl}}/editor.html',
  data: { title: 'Sample note' },
  steps: [
    { id: 'title', action: { type: 'type', target: { label: 'Title' }, text: '{{title}}' } },
    { id: 'save', action: { type: 'click', target: { role: 'button', name: 'Save' } }, expect: [{ kind: 'element', target: link('{{title}}'), count: 1 }] },
    { id: 'undo', action: { type: 'click', target: { role: 'button', name: 'Undo last change' } }, expect: [{ kind: 'text', contains: 'Undone' }, { kind: 'element', target: link('{{title}}'), absent: true }] },
  ],
  goal: { description: 'After undo and reopening, the document is gone.', checks: [{ kind: 'text', contains: 'No documents yet' }, { kind: 'element', target: link('{{title}}'), absent: true }], readBack: { via: 'reload' } },
};

export const editorDraft: JourneyDefinition = {
  ...base,
  id: 'editor-unsaved-work',
  name: 'Leaving and coming back keeps unsaved work',
  start: '{{baseUrl}}/editor.html',
  data: { title: 'Half a title' },
  steps: [
    { id: 'title', action: { type: 'type', target: { label: 'Title' }, text: '{{title}}' } },
    { id: 'leave', action: { type: 'navigate', url: '{{baseUrl}}/gallery.html' }, expect: [{ kind: 'title', contains: 'Test' }] },
    { id: 'back', action: { type: 'navigate', url: '{{baseUrl}}/editor.html' }, expect: [{ kind: 'element', target: { role: 'textbox', name: 'Title' }, value: '{{title}}' }], covers: ['unsaved'] },
    { id: 'refresh', action: { type: 'reload' }, expect: [{ kind: 'element', target: { role: 'textbox', name: 'Title' }, value: '{{title}}' }], covers: ['refresh'] },
  ],
  goal: { description: 'The unfinished title is still there.', checks: [{ kind: 'element', target: { role: 'textbox', name: 'Title' }, value: '{{title}}' }] },
};

export const gallerySearch: JourneyDefinition = {
  ...base,
  id: 'gallery-search-filter',
  name: 'Find pictures by word and kind',
  start: '{{baseUrl}}/gallery.html',
  steps: [
    { id: 'none', action: { type: 'type', target: { label: 'Search' }, text: 'zebra' }, expect: [{ kind: 'text', contains: 'Nothing matches your search' }, { kind: 'text', contains: '0 results' }], covers: ['empty'] },
    { id: 'red', action: { type: 'type', target: { label: 'Search' }, text: 'red' }, expect: [{ kind: 'text', contains: '2 results' }] },
    { id: 'birds', action: { type: 'select', target: { label: 'Kind' }, value: 'birds' }, effect: 'view', expect: [{ kind: 'text', contains: '1 results' }, { kind: 'element', target: link('Red fox'), absent: true }] },
  ],
  goal: { description: 'Only the red bird is listed.', checks: [{ kind: 'element', target: link('Red kite'), count: 1 }, { kind: 'element', target: link('Red fox'), absent: true }] },
};

export const playerCaptions: JourneyDefinition = {
  ...base,
  id: 'player-start-captions',
  name: 'Play with captions',
  start: '{{baseUrl}}/player.html',
  steps: [
    { id: 'play', action: { type: 'click', target: { role: 'button', name: 'Play' } }, effect: 'view', expect: [{ kind: 'text', contains: 'Playing' }] },
    { id: 'captions', action: { type: 'click', target: { role: 'button', name: 'Captions' } }, effect: 'view', expect: [{ kind: 'element', target: { role: 'button', name: 'Captions' }, expanded: true }] },
  ],
  goal: { description: 'The video plays and its captions are shown.', checks: [{ kind: 'text', contains: 'Playing' }, { kind: 'text', contains: 'A bell rings' }] },
};

export const dashboardReset: JourneyDefinition = {
  ...base,
  id: 'dashboard-change-reset',
  name: 'Change a setting and restore the default',
  role: 'Test Manager',
  start: '{{baseUrl}}/dashboard.html',
  preconditions: [{ kind: 'text', contains: 'Signed in as Test Manager' }, { kind: 'text', contains: 'Showing 10 rows' }],
  steps: [
    { id: 'change', action: { type: 'select', target: { label: 'Rows per page' }, value: '50' }, expect: [{ kind: 'text', contains: 'Showing 50 rows' }] },
    { id: 'refresh', action: { type: 'reload' }, expect: [{ kind: 'text', contains: 'Showing 50 rows' }], covers: ['refresh'] },
    { id: 'reset', action: { type: 'click', target: { role: 'button', name: 'Restore defaults' } }, expect: [{ kind: 'text', contains: 'Showing 10 rows' }] },
  ],
  goal: { description: 'The default is back and stays.', checks: [{ kind: 'text', contains: 'Showing 10 rows' }], readBack: { via: 'reload' } },
};

export const billingDenied: JourneyDefinition = {
  ...base,
  id: 'billing-denied',
  name: 'A manager cannot open billing',
  role: 'Test Manager',
  start: '{{baseUrl}}/dashboard.html',
  preconditions: [{ kind: 'text', contains: 'Signed in as Test Manager' }],
  steps: [
    { id: 'billing', action: { type: 'click', target: { role: 'link', name: 'Billing' } }, effect: 'view', expect: [{ kind: 'url', equals: '{{baseUrl}}/billing.html' }, { kind: 'text', contains: 'You do not have access' }], covers: ['denied'] },
    { id: 'back', action: { type: 'back' }, expect: [{ kind: 'text', contains: 'Showing 10 rows' }], covers: ['back_forward'] },
    { id: 'forward', action: { type: 'forward' }, expect: [{ kind: 'text', contains: 'You do not have access' }], covers: ['back_forward'] },
  ],
  goal: { description: 'Billing stays closed for this role.', checks: [{ kind: 'text', contains: 'You do not have access' }] },
  never: [{ kind: 'text', contains: 'Invoices' }],
};

export const communityPreview: JourneyDefinition = {
  ...base,
  id: 'community-preview-cancel',
  name: 'Preview a message and go back without sending it',
  start: '{{baseUrl}}/community.html',
  data: { message: 'A fictional hello' },
  steps: [
    { id: 'write', action: { type: 'type', target: { label: 'Message' }, text: '{{message}}' } },
    { id: 'preview', action: { type: 'click', target: { role: 'button', name: 'Preview' } }, effect: 'view', expect: [{ kind: 'text', contains: 'Preview of: {{message}}' }] },
    { id: 'cancel', action: { type: 'click', target: { role: 'button', name: 'Back to editing' } }, effect: 'view', expect: [{ kind: 'text', contains: 'Preview of:', absent: true }] },
  ],
  goal: { description: 'Nothing was posted.', checks: [{ kind: 'element', target: link('{{message}}'), absent: true }], readBack: { via: 'reload' } },
};

export const communityPost: JourneyDefinition = {
  ...base,
  id: 'community-post-once',
  name: 'One click posts one message',
  start: '{{baseUrl}}/community.html',
  data: { message: 'A fictional hello' },
  steps: [
    { id: 'write', action: { type: 'type', target: { label: 'Message' }, text: '{{message}}' } },
    { id: 'post', action: { type: 'click', target: { role: 'button', name: 'Post message' } }, expect: [{ kind: 'text', contains: 'Message posted' }] },
  ],
  goal: { description: 'The message is there exactly once.', checks: [{ kind: 'text', contains: 'Message posted' }], readBack: { via: 'reload', checks: [{ kind: 'element', target: link('{{message}}'), count: 1 }] } },
};

export const ALL_JOURNEYS = [editorSave, editorUndo, editorDraft, gallerySearch, playerCaptions, dashboardReset, billingDenied, communityPreview, communityPost];
