/**
 * Built-in example workflows (M5 phase 5.3, issue #4).
 *
 * Synthetic and illustrative only: they point at example.com addresses and
 * are never published automatically. The Workflows page loads one into its
 * editor; the person adapts it and presses Publish. Every example passes
 * `validateWorkflowDefinition` (tests/unit/workflow-authoring.test.ts).
 */
import type { WorkflowDefinition } from './types';

export interface WorkflowExample {
  /** What the example shows, in a few words (the picker's label). */
  label: string;
  definition: WorkflowDefinition;
}

export const WORKFLOW_EXAMPLES: readonly WorkflowExample[] = [
  {
    label: 'Read a page heading (read-only profile, budget)',
    definition: {
      id: 'example-read-heading',
      name: 'Read a page heading',
      description: 'Opens a page and reads its main heading. Read-only: it never clicks or types.',
      version: 1,
      parameters: [{ name: 'page', type: 'url', required: true, default: 'https://example.com/', description: 'The page to read.' }],
      steps: [
        { id: 'open', type: 'action', action: { type: 'navigate', url: '{{page}}' }, idempotent: true },
        { id: 'heading', type: 'action', action: { type: 'extractText', target: { selector: 'h1' } }, idempotent: true },
      ],
      completionCriteria: ['The heading text was read.'],
      allowedDomains: ['example.com'],
      budget: { maxActions: 10, maxPages: 2, maxMinutes: 5 },
      domainProfiles: [{ domain: 'example.com', mode: 'read_only' }],
    },
  },
  {
    label: 'Search a site (typed parameter, approvals for changes)',
    definition: {
      id: 'example-site-search',
      name: 'Search a site',
      description: 'Types a query into the search box of a page, submits it and reads the results. Every change asks for approval.',
      version: 1,
      parameters: [
        { name: 'page', type: 'url', required: true, default: 'https://example.com/search', description: 'The page with the search box.' },
        { name: 'query', type: 'string', required: true, description: 'What to search for.' },
      ],
      steps: [
        { id: 'open', type: 'action', action: { type: 'navigate', url: '{{page}}' }, idempotent: true },
        { id: 'query', type: 'action', action: { type: 'type', target: { role: 'searchbox' }, text: '{{query}}' }, idempotent: true },
        { id: 'submit', type: 'action', action: { type: 'pressKey', key: 'Enter', target: { role: 'searchbox' } }, idempotent: false },
        { id: 'settle', type: 'action', action: { type: 'waitFor', condition: { kind: 'idle' } }, idempotent: true, retry: { maxAttempts: 2, backoffMs: 1000, retryOn: ['TIMEOUT'] } },
        { id: 'results', type: 'action', action: { type: 'extractText', target: { role: 'main' }, maxLength: 4000 }, idempotent: true },
      ],
      completionCriteria: ['The results for the query were read.'],
      allowedDomains: ['example.com'],
      budget: { maxActions: 20, maxPages: 4, maxMinutes: 5 },
      domainProfiles: [{ domain: 'example.com', mode: 'approve_changes' }],
    },
  },
  {
    label: 'Read several pages (loop over a list)',
    definition: {
      id: 'example-read-pages',
      name: 'Read several pages',
      description: 'Opens each address of a list (one per line) and reads its heading.',
      version: 1,
      parameters: [{ name: 'pages', type: 'string', required: true, default: 'https://example.com/a\nhttps://example.com/b', description: 'Addresses, one per line.' }],
      steps: [
        {
          id: 'each',
          type: 'forEach',
          items: 'pages',
          as: 'page',
          body: [
            { id: 'open', type: 'action', action: { type: 'navigate', url: '{{page}}' }, idempotent: true },
            { id: 'heading', type: 'action', action: { type: 'extractText', target: { selector: 'h1' } }, idempotent: true },
          ],
        },
      ],
      completionCriteria: ['Every page in the list was read.'],
      allowedDomains: ['example.com'],
      budget: { maxActions: 100, maxPages: 50, maxMinutes: 15 },
      domainProfiles: [{ domain: 'example.com', mode: 'read_only' }],
    },
  },
  {
    label: 'Summarize, then check with a person (agent step, pause)',
    definition: {
      id: 'example-summarize-and-check',
      name: 'Summarize a page, then check with a person',
      description: 'Opens a page, lets the agent note its main points, then waits for a person before finishing. The agent step uses the model.',
      version: 1,
      parameters: [{ name: 'page', type: 'url', required: true, default: 'https://example.com/', description: 'The page to summarize.' }],
      steps: [
        { id: 'open', type: 'action', action: { type: 'navigate', url: '{{page}}' }, idempotent: true },
        { id: 'summary', type: 'agent', instruction: 'Read this page and remember its three main points as "points". Do not click links or change anything.' },
        { id: 'check', type: 'pauseForUser', message: 'Check the summary in the Agent tab, then press Continue.' },
      ],
      completionCriteria: ['The main points were noted and a person checked them.'],
      allowedDomains: ['example.com'],
      budget: { maxActions: 15, maxPages: 3, maxMinutes: 10 },
      domainProfiles: [{ domain: 'example.com', mode: 'read_only' }],
    },
  },
];
