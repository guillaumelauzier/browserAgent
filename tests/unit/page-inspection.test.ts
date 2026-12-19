/**
 * Read-only page inspection (#144): metadata, headings, links and text are read
 * from the DOM without changing it; links are http(s) only, without credentials
 * or token-like parameters. Synthetic page only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { inspectDocument, safeLinkHref } from '../../src/browser/dom/pageInspection';
import { formatFastPathAnswer, isReadOnlyInstruction, matchFastPath, renderInspection } from '../../src/agent/readOnly';
import { READ_ONLY_ACTION_TYPES, parseDecision, toolsFor } from '../../src/agent/tools/browserTools';

const HTML = `
  <h1>Example Docs</h1>
  <h2>Getting started</h2>
  <h3 style="display:none">Hidden heading</h3>
  <p>Synthetic visible text for the test.</p>
  <a href="/guide">Guide</a>
  <a href="https://other.example.test/page?ref=1&session_id=abc123#x">Partner</a>
  <a href="https://user:pw@example.test/private?token=s3cret&page=2">Account</a>
  <a href="javascript:alert(1)">Script link</a>
  <a href="mailto:someone@example.test">Mail</a>
  <a href="/callback#access_token=abc">Callback</a>
  <a href="/hidden" style="display:none">Hidden link</a>
  <a href="/icon" aria-label="Settings"></a>
  <button>Open profile menu</button>`;

function setPage() {
  document.head.innerHTML = `
    <meta name="description" content="Synthetic description.">
    <meta property="og:title" content="OG Title">
    <meta name="csrf-token" content="must-not-appear">
    <link rel="canonical" href="https://example.test/docs?utm=1&auth=zzz">`;
  document.documentElement.setAttribute('lang', 'en');
  document.title = 'Example Docs — Home';
  document.body.innerHTML = HTML;
}

afterEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

describe('inspectDocument', () => {
  it('reads metadata, visible headings and safe links without changing the page', () => {
    setPage();
    const before = document.documentElement.outerHTML;
    const r = inspectDocument(document, { include: ['meta', 'headings', 'links', 'text'], maxLinks: 50, maxTextLength: 1000 });
    expect(document.documentElement.outerHTML).toBe(before);
    expect(r.title).toBe('Example Docs — Home');
    expect(r.lang).toBe('en');
    expect(r.meta).toEqual({ description: 'Synthetic description.', ogTitle: 'OG Title', canonical: 'https://example.test/docs?utm=1' });
    expect(JSON.stringify(r)).not.toContain('must-not-appear');
    expect(r.headings).toEqual([
      { level: 1, text: 'Example Docs' },
      { level: 2, text: 'Getting started' },
    ]);
    const hrefs = r.links!.map((l) => l.href);
    expect(r.links!.map((l) => l.text)).toEqual(['Guide', 'Partner', 'Account', 'Callback', 'Settings']);
    expect(hrefs.join(' ')).not.toMatch(/s3cret|abc123|pw@|access_token|javascript:|mailto:/);
    expect(hrefs).toContain('https://example.test/private?page=2');
    expect(r.links!.find((l) => l.text === 'Partner')!.sameOrigin).toBe(false);
    expect(r.linksOmitted).toBe(3);
    expect(r.text).toContain('Synthetic visible text');
  });

  it('caps links and text', () => {
    setPage();
    const r = inspectDocument(document, { include: ['links', 'text'], maxLinks: 2, maxTextLength: 10 });
    expect(r.links).toHaveLength(2);
    expect(r.text).toHaveLength(10);
    expect(r.textTruncated).toBe(true);
    expect(r.meta).toBeUndefined();
  });

  it('safeLinkHref keeps http(s) only', () => {
    expect(safeLinkHref('ftp://example.test/a', 'https://example.test/')).toBeUndefined();
    expect(safeLinkHref('data:text/html,x', 'https://example.test/')).toBeUndefined();
    expect(safeLinkHref('/a?q=shoes&apiKey=1', 'https://example.test/')).toBe('https://example.test/a?q=shoes');
  });
});

describe('read-only tasks', () => {
  it('recognises read-only instructions from the user\'s own words', () => {
    for (const t of ['Inspect this page', 'List the headings on this page', 'What is the title of this tab?', 'List my open tabs', 'Summarize the current page', 'Show the links on this page and where they go'])
      expect(isReadOnlyInstruction(t), t).toBe(true);
    for (const t of ['Click the profile menu', 'Log in and list my orders', 'Open https://example.test and read the title', 'Fill the form on this page', 'Search for shoes', 'Go to the pricing page'])
      expect(isReadOnlyInstruction(t), t).toBe(false);
  });

  it('maps common requests to one deterministic read-only action', () => {
    expect(matchFastPath('What is the URL and title of this page?')).toMatchObject({ intent: 'page_info', needsModel: false, action: { type: 'inspectPage' } });
    expect(matchFastPath('List the headings on this page')).toMatchObject({ intent: 'headings', needsModel: false });
    expect(matchFastPath('Show the links on this page')).toMatchObject({ intent: 'links', action: { include: ['links'] } });
    expect(matchFastPath('Get the metadata of the current page')).toMatchObject({ intent: 'meta' });
    expect(matchFastPath('Read the visible text of this page')).toMatchObject({ intent: 'text' });
    expect(matchFastPath('List my open tabs')).toMatchObject({ intent: 'tabs', action: { type: 'listTabs' } });
    expect(matchFastPath('Inspect this page')).toMatchObject({ intent: 'summary', needsModel: true });
    expect(matchFastPath('Find the support email on this page')).toBeUndefined();
    expect(matchFastPath('Click the first link on this page')).toBeUndefined();
    for (const fp of ['Inspect this page', 'List the headings on this page', 'List my open tabs'].map(matchFastPath)) expect(READ_ONLY_ACTION_TYPES.has(fp!.action.type)).toBe(true);
  });

  it('formats answers without a model', () => {
    setPage();
    const r = inspectDocument(document, { include: ['meta', 'headings', 'links'], maxLinks: 10, maxTextLength: 100 });
    expect(formatFastPathAnswer('headings', r)).toContain('- H1 Example Docs');
    expect(formatFastPathAnswer('links', r)).toContain('Partner → https://other.example.test/page?ref=1#x (external)');
    expect(formatFastPathAnswer('meta', r)).toContain('Description: Synthetic description.');
    expect(formatFastPathAnswer('tabs', [{ id: 1, url: 'https://example.test/', title: 'Home', active: true }])).toContain('Home — https://example.test/ (active)');
    expect(renderInspection(r)).toContain('H2 Getting started');
  });

  it('offers a read-only task no tool that clicks, types, submits or navigates', () => {
    for (const kind of ['act', 'condition'] as const) {
      const names = toolsFor(kind, { readOnly: true, vision: true }).map((t) => t.name);
      expect(names).toContain('inspect_page');
      for (const forbidden of ['click', 'type_text', 'press_key', 'select_option', 'set_checked', 'navigate', 'go_back', 'open_tab', 'switch_tab', 'close_tab', 'click_at', 'click_text'])
        expect(names, `${kind}: ${forbidden}`).not.toContain(forbidden);
    }
    const tools = toolsFor('act', { readOnly: true });
    expect(() => parseDecision({ id: 'c', name: 'click', arguments: '{"ref":"e1"}' }, tools)).toThrow(/not available/);
    expect(parseDecision({ id: 'c', name: 'inspect_page', arguments: '{"include":["headings","links"]}' }, tools)).toMatchObject({ kind: 'action', action: { type: 'inspectPage', include: ['headings', 'links'] } });
    expect(() => parseDecision({ id: 'c', name: 'inspect_page', arguments: '{"include":["cookies"]}' }, tools)).toThrow(/include/);
  });
});

describe('fast path: several parts in one read', () => {
  it('reads every part the request names in one inspection and lists each', () => {
    const fp = matchFastPath('List the headings and links on this page')!;
    expect(fp).toMatchObject({ intent: 'page_parts', needsModel: false, action: { type: 'inspectPage', include: ['headings', 'links'] } });
    setPage();
    const r = inspectDocument(document, { include: ['headings', 'links'], maxLinks: 10, maxTextLength: 100 });
    const answer = formatFastPathAnswer('page_parts', r);
    expect(answer).toContain('2 heading(s):');
    expect(answer).toContain('Guide → ');
    expect(answer.indexOf('Page: ')).toBe(0);
    expect(answer.match(/Page: /g)).toHaveLength(1);
  });
});
