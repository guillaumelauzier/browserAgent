/**
 * #144: the task scope is decided by code from the user's own words. The
 * owner's live-test prompts and other wordings of the seven simple reads are
 * page reads with no model; explicit prohibitions ("do not click or
 * navigate", "do not interact with any elements") are limits, not requests;
 * anything that asks for a change stays a model-driven task.
 */
import { describe, expect, it } from 'vitest';
import { asksForChange, decideScope, sameDocument } from '../../src/agent/scope';
import { pageReadPlan } from '../../src/agent/pageRead';

const tab = { id: 1, url: 'https://chat.example.test/c/synthetic-0001', title: 'Synthetic' };
const scope = (instruction: string, extra: Partial<Parameters<typeof decideScope>[0]> = {}) => decideScope({ instruction, tab, ...extra });

describe('task scope (#144)', () => {
  const DETERMINISTIC: [string, string[]][] = [
    // The owner's live tests 01–03.
    ['Read the current webpage title only. Do not click or navigate.', ['title']],
    ['Extract the visible text from the current webpage. Do not interact with any elements.', ['text']],
    ['Extract all links from the current webpage. Do not interact with any elements.', ['links']],
    // The seven operations in other words.
    ['What is the URL of the current tab?', ['url']],
    ['Get the current tab URL', ['url']],
    ['What is the title of this ChatGPT conversation?', ['title']],
    ['Get all the text on the page without interacting with it', ['text']],
    ['Read the text of this page; do not navigate away from the page or click anything.', ['text']],
    ['Extract the links and their destinations from this page. Do not click anything.', ['links']],
    ['List the headings on this page. Do not click anything.', ['headings']],
    ['Extract the headings from the current webpage. Do not interact with any elements.', ['headings']],
    ['Read the page metadata. Do not navigate.', ['meta']],
    ['List my open tabs', ['tabs']],
    ['Which tabs are open?', ['tabs']],
    ['List all open tabs with their titles and URLs. Do not switch tabs.', ['tabs']],
    ['List the headings and links on this page without clicking any links', ['headings', 'links']],
    ['What is the title of this page and which tabs are open?', ['title', 'tabs']],
  ];
  for (const [prompt, parts] of DETERMINISTIC) {
    it(`"${prompt}" → page read of ${parts.join(', ')}, answered without the model`, () => {
      expect(scope(prompt)).toMatchObject({ mode: 'page_read', parts, answer: 'format', tabId: 1, origin: { url: tab.url } });
    });
  }

  it('questions and summaries about the page are page reads answered by the model with no tools', () => {
    expect(scope('Summarize this page. Do not interact with anything.')).toMatchObject({ mode: 'page_read', answer: 'model' });
    expect(scope('Is there any pricing on this page?')).toMatchObject({ mode: 'page_read', answer: 'model' });
    expect(scope('Which tabs are about cooking?')).toMatchObject({ mode: 'page_read', parts: ['tabs'], answer: 'model' });
  });

  // #134 (found by the live recovery run): "email address" was read as the page's own address, so the task reported the
  // page URL as the answer, with no model call.
  for (const prompt of [
    'Collect the email address shown on this page',
    'What is the email address on this page?',
    'Show the postal address on this page',
    'What is the shipping address here?',
    'List the IP address on this page',
    'What is the address shown on this page?',
    "What is the company's address on this page?",
  ]) {
    it(`"${prompt}" asks for page content, not the page's URL`, () => {
      const s = scope(prompt);
      expect(s).toMatchObject({ mode: 'page_read', answer: 'model' });
      expect(s.parts).not.toContain('url');
    });
  }

  it('the page address is still its URL, and a mixed request is not answered from the listed parts alone', () => {
    for (const p of ['What is the address of this page?', 'What is the web address of this page?', 'Give me the page address', "Show this tab's address", 'Read the address of the current tab']) {
      expect(scope(p)).toMatchObject({ mode: 'page_read', parts: ['url'], answer: 'format' });
    }
    expect(scope('Read the title and address of this page')).toMatchObject({ parts: ['title', 'url'], answer: 'format' });
    expect(scope('List the headings and the email address on this page')).toMatchObject({ parts: ['headings'], answer: 'model' });
  });

  it('a question followed by a prohibition is still a page read', () => {
    // Removing the prohibition used to leave a "." after the question mark, so the question was not recognised (#174 PERF-11 finding).
    expect(scope('Is there any pricing on this page? Do not click anything.')).toMatchObject({ mode: 'page_read', answer: 'model' });
    expect(scope('What is the title of this page? Never touch any things.')).toMatchObject({ mode: 'page_read' });
    expect(asksForChange('Do not click anything')).toBe(false);
    expect(asksForChange("Don't click anything, but submit the form on this page")).toBe(true);
  });

  const ACT = [
    "Don't click anything, but submit the form on this page",
    'Do not click. Then delete the first item on this page',
    'Read the price and don’t forget to submit the form',
    'Find the cheapest hotel in Paris',
    'Check the terms box',
    'Close all tabs',
    'Open a new tab',
    'Switch to the tab with the guide',
    'Copy the text of this page',
    'Go to example.com and read the title',
    'Read the title of the pricing page',
    'Read the headings from another tab',
    'DELEGATE: read the counter page with a helper',
  ];
  for (const prompt of ACT) {
    it(`"${prompt}" is not a page read (it asks for a change, another page or more than reading)`, () => {
      expect(scope(prompt).mode).toBe('act');
    });
  }

  it('a prohibition is removed before deciding, but only the prohibited verb and its object', () => {
    expect(asksForChange('Do not click or navigate')).toBe(false);
    expect(asksForChange('Do not interact with any elements')).toBe(false);
    expect(asksForChange('never navigate away from the page')).toBe(false);
    expect(asksForChange('Do not click, then submit')).toBe(true);
  });

  it('embedded and coordinator tasks keep their own flows; no tab means no page read', () => {
    expect(scope('What is the title of this page?', { embedded: true }).mode).toBe('read');
    expect(decideScope({ instruction: 'What is the title of this page?' }).mode).toBe('act');
    expect(scope('List my open tabs', { embedded: true }).mode).toBe('act');
  });

  it('the plan of a page read is direct reads only: the tab record, the tab list, one page inspection', () => {
    expect(pageReadPlan(scope('Read the current webpage title only.')).steps.map((s) => (s.kind === 'subgoal' ? s.direct?.type : undefined))).toEqual(['inspectPage']);
    expect(pageReadPlan(scope('List my open tabs')).steps.map((s) => (s.kind === 'subgoal' ? s.direct?.type : undefined))).toEqual(['listTabs']);
    expect(pageReadPlan(scope('What is the title of this page and which tabs are open?')).steps.map((s) => (s.kind === 'subgoal' ? s.direct?.type : undefined))).toEqual(['listTabs', 'inspectPage']);
    const first = pageReadPlan(scope('Extract the visible text from the current webpage.')).steps[0]!;
    expect(first.kind === 'subgoal' && first.direct).toMatchObject({ type: 'inspectPage', include: ['text'], maxTextLength: 50_000 });
  });

  it('the same document ignores the fragment only', () => {
    expect(sameDocument('https://a.test/p#x', 'https://a.test/p')).toBe(true);
    expect(sameDocument('https://a.test/p?q=1', 'https://a.test/p')).toBe(false);
  });
});

describe('root cause of the 15-call title task (#144, build without this scope decision)', () => {
  it("the older word-list gate rejects the owner's wording; the scope decision reads it directly", async () => {
    const { isReadOnlyInstruction } = await import('../../src/agent/readOnly');
    const owner = 'Read the current webpage title only. Do not click or navigate.';
    // "click" and "navigate" are write words to the word list, even when forbidden: that build sent the task to the model.
    expect(isReadOnlyInstruction(owner)).toBe(false);
    expect(scope(owner)).toMatchObject({ mode: 'page_read', parts: ['title'], answer: 'format' });
  });
});
