/**
 * Scoped tab inventory (tabScope.ts): parsing the owner's tab filters, exact origin matching, filtering before
 * formatting, list positions versus Chrome IDs, and the scope decision. Synthetic URLs only.
 */
import { describe, expect, it } from 'vitest';
import { decideScope, withoutProhibitions } from '../../src/agent/scope';
import { applyTabFilter, formatTabInventory, onOrigin, parseTabFilter, projectTabsFrom, type TabFilter } from '../../src/agent/tabScope';
import type { TabInfo } from '../../src/shared/types/results';

const tab = (id: number, url: string, p: Partial<TabInfo> = {}): TabInfo => ({ id, windowId: 1, url, title: `Tab ${id}`, active: false, status: 'complete', agentControlled: false, ...p });
const parse = (s: string) => parseTabFilter(withoutProhibitions(s));
const START = { id: 1, url: 'http://127.0.0.1:4173/', title: 'Local app' };

describe('parseTabFilter: supported filters', () => {
  it('the owner live instruction: exact origin, tab IDs requested, the prohibition is not a filter', () => {
    expect(parse('List all open browser tabs belonging to 127.0.0.1:4173, including their tab IDs, titles and URLs. Do not switch, close or navigate any tabs.')).toEqual({
      origins: [{ host: '127.0.0.1', port: '4173' }],
      show: { tabIds: true, windowIds: false, groups: false },
    });
  });

  const cases: [string, Partial<TabFilter>][] = [
    ['List the tabs on example.test', { origins: [{ host: 'example.test' }] }],
    ['List the tabs on http://localhost:5173/app', { origins: [{ scheme: 'http', host: 'localhost', port: '5173' }] }],
    ['List tabs from https://app.example.test', { origins: [{ scheme: 'https', host: 'app.example.test' }] }],
    ['List tabs on example.test or 127.0.0.1:4173', { origins: [{ host: 'example.test' }, { host: '127.0.0.1', port: '4173' }] }],
    ['List the tabs on port 4173', { origins: [{ port: '4173' }] }],
    ['List the tabs in this window', { origins: [], window: 'current' }],
    ['List the tabs in the current window', { origins: [], window: 'current' }],
    ['List the tabs in window 12', { origins: [], window: 12 }],
    ['List the tabs of the Alpha project', { origins: [], project: 'Alpha' }],
    ['List tabs for project "Big Data"', { origins: [], project: 'Big Data' }],
    ['List tabs for project Beta with their window IDs and groups', { origins: [], project: 'Beta', show: { tabIds: false, windowIds: true, groups: true } }],
  ];
  for (const [instruction, want] of cases) it(instruction, () => expect(parse(instruction)).toMatchObject(want));
});

describe('parseTabFilter: plain lists have no filter; unknown qualifiers are kept, never dropped', () => {
  for (const instruction of [
    'List all currently open browser tabs with their titles and URLs. Do not switch, navigate or close any tabs.',
    'List my open tabs.',
    'Show me every tab I have open',
    'What tabs are open right now?',
    'Which tabs do I have open?',
    'List the tabs open in Chrome.',
    'How many tabs are open?',
    'What are all the tabs I currently have open? Do not touch them.',
    "Give me the titles and URLs of my open tabs; don't close or switch any.",
  ]) {
    it(`no filter: ${JSON.stringify(instruction)}`, () => {
      const f = parse(instruction);
      expect(f.origins).toEqual([]);
      expect(f.project).toBeUndefined();
      expect(f.window).toBeUndefined();
      expect(f.unresolved).toBeUndefined();
    });
  }

  for (const [instruction, words] of [
    ['List all open tabs belonging to the staging server', 'belonging to the staging server'],
    ['List all tabs from my bank', 'from my bank'],
    ['List the tabs whose title mentions invoices', 'whose title mentions invoices'],
  ] as const) {
    it(`unresolved: ${JSON.stringify(instruction)}`, () => expect(parse(instruction).unresolved).toBe(words));
  }

  it('file names, invalid IPs and invalid ports are not origins', () => {
    expect(parse('List tabs showing report.pdf').origins).toEqual([]);
    expect(parse('List tabs on 999.1.1.1').origins).toEqual([]);
    expect(parse('List tabs on 127.0.0.1:99999').origins).toEqual([]);
  });

  it('"the project", "my project" and "project tabs" name no project', () => {
    expect(parse('List the tabs of the project').project).toBeUndefined();
    expect(parse('List project tabs').project).toBeUndefined();
  });
});

describe('onOrigin: exact hostname and port', () => {
  const o = { host: '127.0.0.1', port: '4173' };
  it('matches the exact host and port, any path, query or fragment', () => {
    expect(onOrigin('http://127.0.0.1:4173/', o)).toBe(true);
    expect(onOrigin('http://127.0.0.1:4173/a/b?c=d#e', o)).toBe(true);
  });
  it('never another port, host, subdomain, look-alike or non-web scheme', () => {
    expect(onOrigin('http://127.0.0.1:5173/', o)).toBe(false);
    expect(onOrigin('http://127.0.0.2:4173/', o)).toBe(false);
    expect(onOrigin('http://localhost:4173/', o)).toBe(false);
    expect(onOrigin('https://evil.example.test/?u=http://127.0.0.1:4173/', o)).toBe(false);
    expect(onOrigin('http://127.0.0.1.example.test:4173/', o)).toBe(false);
    expect(onOrigin('chrome://extensions', { host: 'extensions' })).toBe(false);
    expect(onOrigin('not a url', o)).toBe(false);
    expect(onOrigin('https://sub.example.test/', { host: 'example.test' })).toBe(false);
  });
  it('a named port must match, default ports included; a named scheme must match', () => {
    expect(onOrigin('https://example.test/', { host: 'example.test', port: '443' })).toBe(true);
    expect(onOrigin('http://example.test/', { host: 'example.test', port: '443' })).toBe(false);
    expect(onOrigin('https://example.test:8443/', { host: 'example.test' })).toBe(true);
    expect(onOrigin('http://example.test/', { scheme: 'https', host: 'example.test' })).toBe(false);
    expect(onOrigin('http://a.example.test:4173/', { port: '4173' })).toBe(true);
  });
});

describe('applyTabFilter and formatTabInventory', () => {
  const tabs = [
    tab(11, 'http://127.0.0.1:4173/', { active: true }),
    tab(12, 'https://chat.example.test/c/canary-private', { title: 'Private canary' }),
    tab(23, 'http://127.0.0.1:4173/x', { windowId: 2, groupId: 5 }),
  ];
  const f = (p: Partial<TabFilter>): TabFilter => ({ origins: [], show: { tabIds: true, windowIds: false, groups: false }, ...p });

  it('drops non-matching tabs before formatting: they appear only as a count', () => {
    const filter = f({ origins: [{ host: '127.0.0.1', port: '4173' }] });
    const r = applyTabFilter(tabs, filter);
    expect(r).toMatchObject({ status: 'listed', excluded: 1 });
    expect(r.tabs.map((t) => t.id)).toEqual([11, 23]);
    const text = formatTabInventory(r, filter);
    expect(text).not.toContain('canary-private');
    expect(text).not.toContain('Private canary');
    expect(text.split('\n')).toEqual([
      'Open tabs on 127.0.0.1:4173 (2; 1 other open tab was not listed):',
      '1. [tab ID 11, window ID 1] Tab 11 — http://127.0.0.1:4173/ (active)',
      '2. [tab ID 23, window ID 2] Tab 23 — http://127.0.0.1:4173/x',
      "The numbers 1, 2… are positions in this list; the tab and window IDs are Chrome's own and stay the same while the tab is open.",
    ]);
  });

  it('groups are shown by title and ID when asked', () => {
    const filter = f({ show: { tabIds: true, windowIds: true, groups: true } });
    const text = formatTabInventory(applyTabFilter(tabs, filter), filter, new Map([[5, 'Alpha']]));
    expect(text).toContain('3. [tab ID 23, window ID 2, group "Alpha" (group ID 5)]');
    expect(text).toContain('1. [tab ID 11, window ID 1, no group]');
  });

  it('a constraint that cannot be applied lists nothing; never every tab', () => {
    for (const [filter, ctx] of [
      [f({ unresolved: 'from my bank' }), {}],
      [f({ window: 'current' }), {}],
      [f({ project: 'Alpha' }), {}],
      [f({ project: 'Alpha' }), { project: { status: 'unknown' as const } }],
      [f({ project: 'Alpha' }), { project: { status: 'ambiguous' as const } }],
    ] as const) {
      const r = applyTabFilter(tabs, filter, ctx);
      expect(r).toMatchObject({ status: 'unresolved', tabs: [], excluded: 3 });
      expect(formatTabInventory(r, filter)).toMatch(/^No tabs listed\. /);
    }
  });

  it('window and project filters', () => {
    expect(applyTabFilter(tabs, f({ window: 'current' }), { currentWindowId: 2 }).tabs.map((t) => t.id)).toEqual([23]);
    expect(applyTabFilter(tabs, f({ window: 1 })).tabs.map((t) => t.id)).toEqual([11, 12]);
    expect(applyTabFilter(tabs, f({ project: 'Alpha' }), { project: { status: 'found', tabIds: [12, 99] } }).tabs.map((t) => t.id)).toEqual([12]);
  });
});

describe('projectTabsFrom (#66 associations)', () => {
  const projects = [
    { id: 'a', name: 'Alpha' },
    { id: 'b', name: 'Beta' },
    { id: 'b2', name: 'beta' },
  ];
  const assoc = [
    { projectId: 'a', tabId: 1, state: 'open' },
    { projectId: 'a', tabId: 2, state: 'missing' },
    { projectId: 'a', state: 'open' },
    { projectId: 'b', tabId: 3, state: 'open' },
  ];
  it('exact name (case and spacing aside), open or attention tabs only, no other project', () => {
    expect(projectTabsFrom(projects, assoc, ' alpha ')).toEqual({ status: 'found', tabIds: [1] });
    expect(projectTabsFrom(projects, assoc, 'Alph')).toEqual({ status: 'unknown' });
    expect(projectTabsFrom(projects, assoc, 'Beta')).toEqual({ status: 'ambiguous' });
  });
});

describe('decideScope: scoped tab lists are page reads with a filter', () => {
  it('the live instruction: page_read, formatted, with the origin filter', () => {
    const s = decideScope({ instruction: 'List all open browser tabs belonging to 127.0.0.1:4173, including their tab IDs, titles and URLs. Do not switch, close or navigate any tabs.', tab: START });
    expect(s).toMatchObject({ mode: 'page_read', parts: ['tabs'], answer: 'format', tabFilter: { origins: [{ host: '127.0.0.1', port: '4173' }], show: { tabIds: true } } });
  });

  it('a domain in a tab filter is not a site to visit', () => {
    expect(decideScope({ instruction: 'List all tabs on example.com', tab: START })).toMatchObject({ mode: 'page_read', tabFilter: { origins: [{ host: 'example.com' }] } });
  });

  it('a plain list has no filter (unchanged)', () => {
    const s = decideScope({ instruction: 'List my open tabs.', tab: START });
    expect(s.mode).toBe('page_read');
    expect(s.tabFilter).toBeUndefined();
  });

  it('a question about tabs keeps its topic for the model, but still applies the origin', () => {
    const s = decideScope({ instruction: 'Which tabs on 127.0.0.1:4173 are about settings?', tab: START });
    expect(s).toMatchObject({ mode: 'page_read', answer: 'model', tabFilter: { origins: [{ host: '127.0.0.1', port: '4173' }] } });
    expect(s.tabFilter?.unresolved).toBeUndefined();
  });

  it('changes to tabs still go to the planner', () => {
    for (const instruction of ['Close all tabs on example.com', 'Switch to the tab on 127.0.0.1:4173', 'Open example.com in a new tab', 'List my tabs on example.com and close the duplicates']) {
      expect(decideScope({ instruction, tab: START }).mode, instruction).toBe('act');
    }
  });
});
