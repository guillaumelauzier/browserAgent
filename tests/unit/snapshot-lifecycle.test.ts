/**
 * DOM snapshot lifecycle (#144): "Element e12 is no longer attached to the
 * page. Take a new snapshot." Synthetic pages that behave like the owner's:
 * React re-rendering a list, a sidebar that collapses and comes back, and a
 * single-page app that moves to another address without a new document.
 *
 * A ref names the control it was issued for, on the page it was issued at:
 * - re-rendered on the same page: found again only if exactly one visible
 *   control has the same role, name and tag;
 * - a recycled node now showing another control is never used as the old one;
 * - a ref from before a navigation (new document or SPA route) is refused;
 * - the agent re-reads the page itself, a bounded number of times, and never
 *   asks the user about element references.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { PageController } from '../../src/browser/content-side/PageController';
import { RefRegistry } from '../../src/browser/dom/DOMInspector';
import { pageKey } from '../../src/shared/util/pageKey';
import { staleReason } from '../../src/security/approval/revalidation';
import type { ContentRequest, ContentRequestBody, Envelope, PerformResult } from '../../src/shared/types/messages';
import type { PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { DEFAULT_RECOVERY_LIMITS, RecoverySupervisor } from '../../src/agent/recovery/RecoverySupervisor';
import { toolsFor } from '../../src/agent/tools/browserTools';
import type { ActionResult } from '../../src/shared/types/results';
import type { BrowserAction } from '../../src/shared/types/actions';

let pc: PageController;
const req = (r: ContentRequestBody) => pc.handle({ channel: 'bia', ...r } as ContentRequest);
const perform = async (action: unknown) => (await req({ type: 'perform', action, timeoutMs: 2000 } as never)) as Envelope<PerformResult>;
const snapshot = async () => {
  const r = (await req({ type: 'snapshot', options: {} } as never)) as Envelope<PageSnapshot>;
  if (!r.ok) throw new Error('snapshot failed');
  return r.data;
};
const refOf = (s: PageSnapshot, name: string): ResolvedElement => {
  const el = s.elements.find((e) => e.name === name);
  if (!el) throw new Error(`no element named ${name}`);
  return el;
};
const errorOf = (r: Envelope<unknown>) => (r.ok ? undefined : r.error);

/** A React-like list: every render replaces the nodes, keeping what they show. */
function renderList(items: string[], clicks: string[]) {
  const ul = document.getElementById('list')!;
  ul.innerHTML = items.map((t) => `<li><button data-item="${t}">Archive ${t}</button></li>`).join('');
  ul.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => clicks.push(b.dataset.item!)));
}

beforeEach(() => {
  history.replaceState(null, '', '/inbox');
  document.body.innerHTML = `
    <nav id="sidebar"><a href="/inbox">Inbox</a><a href="/settings">Settings</a><button id="toggle">Collapse sidebar</button></nav>
    <main><ul id="list"></ul><p id="status">Ready</p></main>`;
  pc = new PageController(document, { settleQuietMs: 10, settleMaxMs: 100 });
});

describe('snapshot generations', () => {
  it('numbers each snapshot and refreshes the generation of the refs it lists', async () => {
    renderList(['A'], []);
    const s1 = await snapshot();
    const s2 = await snapshot();
    expect(s2.generation).toBe((s1.generation ?? 0) + 1);
    const ref = refOf(s2, 'Archive A').ref;
    expect(refOf(s1, 'Archive A').ref).toBe(ref);
    expect(pc.inspector.refs.record(ref)?.generation).toBe(s2.generation);
    expect(pc.inspector.refs.record(ref)?.fp).toMatchObject({ role: 'button', name: 'Archive A', tag: 'button' });
  });

  it('refs of another content-script instance are unknown here, and the message never says "Take a new snapshot"', async () => {
    const other = new RefRegistry(41);
    other.refFor(document.getElementById('toggle')!);
    const r = await perform({ type: 'click', target: { ref: 'e42' } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'unknown', ref: 'e42' } });
    expect(errorOf(r)?.message).not.toMatch(/take a new snapshot/i);
  });
});

describe('React re-rendering', () => {
  it('a control re-rendered with the same role and name is found again and acted on', async () => {
    const clicks: string[] = [];
    renderList(['A', 'B'], clicks);
    const old = refOf(await snapshot(), 'Archive B');
    renderList(['A', 'B'], clicks); // re-render: new nodes, same content
    expect(pc.inspector.refs.get(old.ref)).toBeUndefined();
    const r = await perform({ type: 'click', target: { ref: old.ref } });
    expect(r.ok).toBe(true);
    expect(clicks).toEqual(['B']);
    if (r.ok) expect(r.data.target).toMatchObject({ role: 'button', name: 'Archive B', reboundFrom: old.ref });
  });

  it('a recycled node that now shows another control is never used as the old one', async () => {
    const clicks: string[] = [];
    renderList(['A', 'B'], clicks);
    const old = refOf(await snapshot(), 'Archive A');
    // React keyed by index: removing A re-uses the first <button> for B.
    const first = document.querySelector('#list button') as HTMLButtonElement;
    document.querySelectorAll('#list li')[1]!.remove();
    first.textContent = 'Archive B';
    first.dataset.item = 'B';
    const r = await perform({ type: 'click', target: { ref: old.ref } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'changed' } });
    expect(clicks).toEqual([]);
  });

  it('a control the model was shown under its own ref is never taken over by another ref', async () => {
    const clicks: string[] = [];
    renderList(['A', 'B'], clicks);
    const old = refOf(await snapshot(), 'Archive A');
    // Re-ordered by recycling nodes: node 1 now shows B, node 2 (listed as "Archive B") now shows A.
    const [b1, b2] = Array.from(document.querySelectorAll('#list button')) as HTMLButtonElement[];
    b1!.textContent = 'Archive B';
    b1!.dataset.item = 'B';
    b2!.textContent = 'Archive A';
    b2!.dataset.item = 'A';
    const r = await perform({ type: 'click', target: { ref: old.ref } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'changed' } });
    expect(clicks).toEqual([]);
  });

  it("another row's identical control is never a re-bind (review finding: row A removed, row B's Delete left)", async () => {
    const clicks: string[] = [];
    renderList(['A', 'B'], clicks);
    document.querySelectorAll('#list button').forEach((b) => (b.textContent = 'Delete'));
    const s = await snapshot();
    const [rowA] = s.elements.filter((e) => e.name === 'Delete');
    document.querySelector('#list li')!.remove(); // row A gone; row B's Delete is now the only one
    const r = await perform({ type: 'click', target: { ref: rowA!.ref } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'detached' } });
    expect(clicks).toEqual([]);
  });

  it('a same-named control in another form or region is not the same control', async () => {
    document.getElementById('list')!.innerHTML = '<li><form name="profile"><button type="button">Save</button></form></li>';
    const old = refOf(await snapshot(), 'Save');
    document.getElementById('list')!.innerHTML = '<li><form name="billing"><button type="button">Save</button></form></li>';
    const r = await perform({ type: 'click', target: { ref: old.ref } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'detached' } });
  });

  it('the same node with a live counter or a rotating placeholder is still the same control', async () => {
    document.getElementById('list')!.innerHTML = '<li><button id="inbox">Inbox (12)</button><input id="q" placeholder="Search shoes"></li>';
    const s = await snapshot();
    const inbox = refOf(s, 'Inbox (12)');
    const q = refOf(s, 'Search shoes');
    document.getElementById('inbox')!.textContent = 'Inbox (13)';
    document.getElementById('q')!.setAttribute('placeholder', 'Search bags');
    expect((await req({ type: 'resolve', target: { ref: inbox.ref } } as never)).ok).toBe(true);
    const r = (await req({ type: 'resolve', target: { ref: q.ref } } as never)) as Envelope<ResolvedElement>;
    expect(r.ok && r.data.ref).toBe(q.ref);
  });

  it('a pinned ref (after policy and approval) is never re-bound', async () => {
    renderList(['A'], []);
    const old = refOf(await snapshot(), 'Archive A');
    renderList(['A'], []);
    const r = await perform({ type: 'click', target: { ref: old.ref, noRebind: true } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'detached' } });
    expect((await req({ type: 'resolve', target: { ref: old.ref } } as never)).ok).toBe(true);
  });

  it('never guesses between equally matching controls after a re-render', async () => {
    const clicks: string[] = [];
    renderList(['A'], clicks);
    const old = refOf(await snapshot(), 'Archive A');
    renderList(['A', 'A'], clicks);
    const r = await perform({ type: 'click', target: { ref: old.ref } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'detached' } });
    expect(clicks).toEqual([]);
  });

  it('a hidden twin is not a match: only visible controls are re-bound', async () => {
    const clicks: string[] = [];
    renderList(['A'], clicks);
    const old = refOf(await snapshot(), 'Archive A');
    renderList(['A'], clicks);
    (document.querySelector('#list li') as HTMLElement).style.display = 'none';
    const r = await perform({ type: 'click', target: { ref: old.ref } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'detached' } });
  });

  it('a control without a name is never re-bound', async () => {
    document.getElementById('list')!.innerHTML = '<li><button class="icon"></button></li>';
    const s = await snapshot();
    const old = s.elements.find((e) => e.tag === 'button' && !e.name);
    expect(old).toBeDefined();
    if (!old) return;
    document.getElementById('list')!.innerHTML = '<li><button class="icon"></button></li>';
    const r = await perform({ type: 'click', target: { ref: old.ref } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF' });
  });
});

describe('dynamic sidebar', () => {
  it('a link of a collapsed sidebar is stale; when the sidebar comes back its link is found again', async () => {
    const old = refOf(await snapshot(), 'Settings');
    const nav = document.getElementById('sidebar')!;
    const saved = nav.innerHTML;
    nav.innerHTML = '';
    let r = await perform({ type: 'click', target: { ref: old.ref } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'detached' } });
    nav.innerHTML = saved; // re-opened: new nodes
    let clicked = false;
    nav.querySelector('a[href="/settings"]')!.addEventListener('click', (e) => {
      e.preventDefault();
      clicked = true;
    });
    r = await perform({ type: 'click', target: { ref: old.ref } });
    expect(r.ok).toBe(true);
    expect(clicked).toBe(true);
  });

  it('a link to another address with the same name is not the same link', async () => {
    const old = refOf(await snapshot(), 'Settings');
    document.getElementById('sidebar')!.innerHTML = '<a href="/admin/settings">Settings</a>';
    const r = await perform({ type: 'click', target: { ref: old.ref } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'detached' } });
  });
});

describe('single-page application navigation', () => {
  it('refs issued before a route change are refused, even for elements still attached', async () => {
    const clicks: string[] = [];
    renderList(['A'], clicks);
    const s = await snapshot();
    const item = refOf(s, 'Archive A');
    const toggle = refOf(s, 'Collapse sidebar');
    history.pushState(null, '', '/inbox/thread-2'); // same document, another page
    renderList(['A'], clicks); // the new route also has an "Archive A"
    for (const ref of [item.ref, toggle.ref]) {
      const r = await perform({ type: 'click', target: { ref } });
      expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'navigated' } });
      expect(errorOf(r)?.message).not.toMatch(/take a new snapshot/i);
    }
    expect(clicks).toEqual([]);
    // After a new snapshot on the new route, its refs work, including the persistent sidebar's.
    const s2 = await snapshot();
    expect(refOf(s2, 'Collapse sidebar').ref).toBe(toggle.ref);
    const r = await perform({ type: 'click', target: { ref: refOf(s2, 'Archive A').ref } });
    expect(r.ok).toBe(true);
    expect(clicks).toEqual(['A']);
  });

  it('a hash route change (#/thread/2) is a navigation; refs from the earlier route are refused', async () => {
    history.replaceState(null, '', '/app#/thread/1');
    renderList(['A'], []);
    const old = refOf(await snapshot(), 'Archive A');
    history.pushState(null, '', '/app#/thread/2');
    renderList(['A'], []);
    const r = await perform({ type: 'click', target: { ref: old.ref } });
    expect(errorOf(r)).toMatchObject({ code: 'STALE_REF', details: { reason: 'navigated' } });
  });

  it('an in-page anchor (#fragment) is not a navigation', async () => {
    const s = await snapshot();
    history.pushState(null, '', '/inbox#section-2');
    const r = await req({ type: 'resolve', target: { ref: refOf(s, 'Inbox').ref } } as never);
    expect(r.ok).toBe(true);
  });

  it('approval revalidation sees a re-bound element as a different element', async () => {
    renderList(['A'], []);
    const old = refOf(await snapshot(), 'Archive A');
    renderList(['A'], []);
    const r = (await req({ type: 'resolve', target: { ref: old.ref } } as never)) as Envelope<ResolvedElement>;
    expect(r.ok && r.data.ref).not.toBe(old.ref);
    expect(r.ok && r.data.reboundFrom).toBe(old.ref);
  });
});

describe('agent recovery from stale elements', () => {
  const sup = new RecoverySupervisor();
  const click: BrowserAction = { type: 'click', target: { ref: 'e1012' } };
  const stale = (reason: string): ActionResult =>
    ({
      action: click,
      success: false,
      verification: { status: 'not_applicable', evidence: [] },
      error: { code: 'STALE_REF', message: 'Element e1012 (button "Archive A") was removed from the page and no single visible element matches it now.', retryable: false, details: { reason } },
      durationMs: 1,
      timestamp: 0,
    }) as ActionResult;

  it('re-reads the page and lets the model choose again, a bounded number of times, without counting replans', () => {
    const ledger = { replans: 0 };
    for (let i = 0; i < DEFAULT_RECOVERY_LIMITS.maxStaleRefreshesPerStep; i++) {
      const o = sup.afterResult(stale('detached'), { stepKey: 's1', attempt: 1, consecutiveFailures: 9, stepReplans: 99, staleRefreshes: i }, ledger);
      expect(o.decision).toMatchObject({ kind: 'reselect', note: expect.stringContaining('The page has been read again') });
      expect(o.decision && 'note' in o.decision && o.decision.note).toMatch(/Do not ask the user about elements/);
      expect(o.countedReplan).toBe(false);
    }
    expect(ledger.replans).toBe(0);
  });

  it('after the bound, asks the user to let the page settle, never to resolve an element reference', () => {
    const o = sup.afterResult(stale('navigated'), { stepKey: 's1', attempt: 1, consecutiveFailures: 0, stepReplans: 0, staleRefreshes: DEFAULT_RECOVERY_LIMITS.maxStaleRefreshesPerStep }, { replans: 0 });
    expect(o.decision?.kind).toBe('ask_user');
    const q = o.decision && 'question' in o.decision ? o.decision.question : '';
    expect(q).not.toMatch(/\be\d+\b|\bref\b|snapshot/i);
    expect(q).toMatch(/kept changing/);
  });
});

describe('read-only tasks do not depend on element references', () => {
  it('offer no interaction tool, and extract_text reads the whole page without a ref', () => {
    const tools = toolsFor('act', { readOnly: true });
    const names = tools.map((t) => t.name);
    for (const n of ['click', 'type', 'select', 'navigate', 'press_key', 'open_tab', 'click_at', 'click_text', 'hover']) expect(names).not.toContain(n);
    const extract = tools.find((t) => t.name === 'extract_text')!;
    expect(extract.description).toMatch(/whole page/);
    expect(extract.description).toMatch(/embedded frame/);
    expect((extract.parameters as { required?: string[] }).required ?? []).not.toContain('ref');
  });
});

describe('page identity', () => {
  it('ignores in-page anchors and keeps hash routes', () => {
    expect(pageKey('https://a.test/p#section-2')).toBe('https://a.test/p');
    expect(pageKey('https://a.test/p')).toBe('https://a.test/p');
    expect(pageKey('https://a.test/app#/inbox/2')).toBe('https://a.test/app#/inbox/2');
    expect(pageKey('https://a.test/app#!/inbox/2')).toBe('https://a.test/app#!/inbox/2');
    expect(pageKey(undefined)).toBe('');
  });

  it('approval revalidation treats a hash route change as another page', () => {
    const action: BrowserAction = { type: 'click', target: { ref: 'e1' } };
    expect(staleReason(action, { tab: { id: 1, url: 'https://a.test/app#/m/1' } }, { tab: { id: 1, url: 'https://a.test/app#/m/2', status: 'complete' } })).toMatch(/page changed/);
    expect(staleReason(action, { tab: { id: 1, url: 'https://a.test/p#top' } }, { tab: { id: 1, url: 'https://a.test/p#end', status: 'complete' } })).toBeUndefined();
  });
});
