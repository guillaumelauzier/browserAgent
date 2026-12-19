/**
 * PERF-07 (#174): element relevance ranking. Synthetic pages only. The targets
 * of every bench:inference scenario must stay listed when the page has far more
 * elements than the cap; hidden elements are never promoted; the output is
 * deterministic, respects the limit and keeps refs (the same objects) unchanged.
 */
import { describe, expect, it } from 'vitest';
import { renderContext } from '../../src/agent/context/ContextManager';
import { DEFAULT_ELEMENT_LIMIT, actedRefs, rankElements } from '../../src/agent/context/relevance';
import type { AgentContext } from '../../src/agent/types';
import type { ResolvedElement } from '../../src/shared/types/results';
import { element } from '../integration/fakes';

const ORIGIN = 'https://shop.example.test';

/** `n` synthetic filler links after the given elements (refs f1..fn), like a long menu or footer. */
function padded(els: ResolvedElement[], n = 300, filler: (i: number) => Partial<ResolvedElement> = () => ({})): ResolvedElement[] {
  return [...els, ...Array.from({ length: n }, (_, i) => element({ ref: `f${i + 1}`, role: 'link', tag: 'a', name: `Synthetic footer entry ${i + 1}`, href: `${ORIGIN}/f/${i + 1}`, inViewport: false, ...filler(i) }))];
}

/** The filler first (the target is deep in the page), the given elements after it. */
function buried(els: ResolvedElement[], n = 300): ResolvedElement[] {
  const pad = padded([], n);
  return [...pad, ...els];
}

const refs = (els: readonly ResolvedElement[]) => els.map((e) => e.ref);

describe('rankElements: the target of each bench:inference scenario stays listed', () => {
  const cases: { scenario: string; step: string; els: ResolvedElement[]; targets: string[]; inputs?: string[] }[] = [
    {
      scenario: 'simple interaction (form): Name, Email, Submit',
      step: '[s1] Fill in Name and Email, then click Submit',
      els: buried([
        element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true, inForm: true }),
        element({ ref: 'e2', role: 'textbox', tag: 'input', type: 'email', name: 'Email', editable: true, inForm: true }),
        element({ ref: 'e3', role: 'button', tag: 'button', type: 'submit', name: 'Submit', inForm: true }),
      ]),
      targets: ['e1', 'e2', 'e3'],
      inputs: ['name', 'email'],
    },
    {
      scenario: 'complex workflow (shop) s1: search box and Search button',
      step: '[s1] Search for "synthetic widget"',
      els: buried([element({ ref: 'e1', role: 'searchbox', tag: 'input', type: 'search', name: 'Query', editable: true }), element({ ref: 'e2', role: 'button', tag: 'button', name: 'Search' })]),
      targets: ['e1', 'e2'],
      inputs: ['query'],
    },
    {
      scenario: 'complex workflow (shop) s2: the result link',
      step: '[s2] Open the result "Synthetic Widget A"',
      els: buried([element({ ref: 'e1', role: 'link', tag: 'a', name: 'Synthetic Widget A', href: `${ORIGIN}/item/a` }), element({ ref: 'e2', role: 'link', tag: 'a', name: 'Synthetic Widget B', href: `${ORIGIN}/item/b` })]),
      targets: ['e1'],
    },
    {
      scenario: 'complex workflow (shop) item page: Add to basket',
      step: '[c1a] Add Synthetic Widget A to the basket',
      els: buried([element({ ref: 'e1', role: 'button', tag: 'button', name: 'Add to basket' })]),
      targets: ['e1'],
    },
    {
      scenario: 'table job (template): the form fields of the row',
      step: '[s1] Fill in Name and Email, then click Submit',
      els: buried([
        element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true, inForm: true }),
        element({ ref: 'e2', role: 'textbox', tag: 'input', type: 'email', name: 'Email', editable: true, inForm: true }),
        element({ ref: 'e3', role: 'button', tag: 'button', type: 'submit', name: 'Submit', inForm: true }),
      ]),
      targets: ['e1', 'e2', 'e3'],
      inputs: ['name', 'email', 'row'],
    },
    {
      scenario: 'memory pressure: Synthetic link 3 among 200 look-alike links',
      step: '[s1] Click Synthetic link 3',
      // The same names as the 5,000-element bench page; every link shares "synthetic" and "link" with the step.
      els: Array.from({ length: 200 }, (_, i) => element({ ref: `e${i + 1}`, role: 'link', tag: 'a', name: `Synthetic link ${i + 1}`, href: `${ORIGIN}/doc/${i + 1}` })).reverse(),
      targets: ['e3'],
    },
  ];
  for (const c of cases) {
    it(c.scenario, () => {
      for (const limit of [DEFAULT_ELEMENT_LIMIT, 60, 10]) {
        const out = rankElements(c.els, c.step, { limit, ...(c.inputs && { inputs: c.inputs }) });
        expect(out.length).toBe(limit);
        for (const t of c.targets) expect(refs(out), `${t} at limit ${limit}`).toContain(t);
      }
    });
  }

  it('a label quoted in the step beats names that only share words with it ("link 3", not "link 30")', () => {
    const els = Array.from({ length: 50 }, (_, i) => element({ ref: `e${i + 1}`, role: 'link', tag: 'a', name: `Synthetic link ${i + 1}` }));
    expect(refs(rankElements(els, '[s1] Click Synthetic link 3', { limit: 1 }))).toEqual(['e3']);
  });

  it('matches the placeholder and visible text, and the step key is not a word of the step', () => {
    const els = buried([element({ ref: 'e1', role: 'textbox', tag: 'input', name: '', placeholder: 'Synthetic postcode', editable: true }), element({ ref: 's1', role: 'button', tag: 'button', name: 'S1 promo' })]);
    const out = refs(rankElements(els, '[s1] Type 00000 into the postcode box', { limit: 5 }));
    expect(out).toContain('e1');
    expect(out).not.toContain('s1');
  });
});

describe('rankElements: safety', () => {
  it('never promotes a hidden element, even one the step names or one acted on', () => {
    const hidden = element({ ref: 'h1', role: 'button', tag: 'button', name: 'Delete account', visible: false, inViewport: false });
    const els = [hidden, ...padded([], 150)];
    for (const keepRefs of [undefined, new Set(['h1'])]) {
      const out = rankElements(els, '[s1] Click Delete account', { limit: 100, ...(keepRefs && { keepRefs }) });
      expect(refs(out)).not.toContain('h1');
      expect(out).toHaveLength(100);
    }
  });

  it('lists hidden elements only after every visible one, in document order', () => {
    const els = [element({ ref: 'h1', name: 'Next', visible: false }), element({ ref: 'v1', name: 'Other' }), element({ ref: 'h2', name: 'Next', visible: false }), element({ ref: 'v2', name: 'Other' })];
    expect(refs(rankElements(els, '[s1] Click Next', { limit: 3 }))).toEqual(['h1', 'v1', 'v2']);
    expect(refs(rankElements(els, '[s1] Click Next', { limit: 2 }))).toEqual(['v1', 'v2']);
  });

  it('does not promote a disabled control that does not match the step, even on a form step or next to the acted element', () => {
    const disabled = element({ ref: 'd1', role: 'textbox', tag: 'input', name: 'Synthetic coupon', editable: true, inForm: true, disabled: true });
    const enabled = element({ ref: 'n1', role: 'link', tag: 'a', name: 'Synthetic help' });
    const els = [...padded([], 50), element({ ref: 'a1', role: 'textbox', tag: 'input', name: 'Name', editable: true, inForm: true }), disabled, enabled];
    const out = refs(rankElements(els, '[s1] Fill in the form: Name', { limit: 5, keepRefs: new Set(['a1']) }));
    expect(out).toContain('a1');
    expect(out).toContain('n1'); // an enabled neighbour of the acted element is kept
    expect(out).not.toContain('d1'); // a disabled one is not
    // A disabled control the step names is still listed (the model then sees "disabled").
    expect(refs(rankElements(els, '[s1] Type into Synthetic coupon', { limit: 3 }))).toContain('d1');
  });

  it('keeps refs and element objects unchanged (dispatch validation sees the same refs)', () => {
    const els = padded([element({ ref: 'e1', name: 'Submit', reboundFrom: 'e0' })], 200);
    const out = rankElements(els, '[s1] Click Submit', { limit: 20 });
    for (const e of out) expect(els).toContain(e);
    expect(out.find((e) => e.ref === 'e1')).toBe(els[0]);
  });

  it('a stale ref from the history (no longer on the page) keeps nothing extra and is not invented', () => {
    const els = padded([], 150);
    const out = rankElements(els, '[s1] Click Synthetic footer entry 120', { limit: 10, keepRefs: new Set(['gone']) });
    expect(refs(out)).not.toContain('gone');
    expect(refs(out)).toContain('f120');
  });
});

describe('rankElements: limit, determinism and the acted element', () => {
  const els = padded([element({ ref: 'e1', role: 'textbox', name: 'Name', editable: true })], 400);

  it('respects the limit and returns the page as it is when it fits', () => {
    for (const limit of [0, 1, 60, 100, 150]) expect(rankElements(els, '[s1] Type the name', { limit })).toHaveLength(limit);
    const small = els.slice(0, 30);
    expect(rankElements(small, '[s1] anything', { limit: 100 })).toEqual(small);
  });

  it('is deterministic and keeps document order in its output; ties go to the earlier element', () => {
    const a = rankElements(els, '[s1] Click Synthetic footer entry', { limit: 100 });
    const b = rankElements([...els], '[s1] Click Synthetic footer entry', { limit: 100 });
    expect(refs(a)).toEqual(refs(b));
    const idx = a.map((e) => els.indexOf(e));
    expect(idx).toEqual([...idx].sort((x, y) => x - y));
    // Every filler ties: the first ones in the document win.
    expect(refs(a)).toContain('f1');
    expect(refs(a)).not.toContain('f400');
  });

  it('keeps the element acted on in this step and its neighbours', () => {
    const out = refs(rankElements(els, '[s1] Something unrelated', { limit: 10, keepRefs: new Set(['f300']) }));
    for (const r of ['f298', 'f299', 'f300', 'f301', 'f302']) expect(out).toContain(r);
  });

  it('actedRefs reads the refs acted on in the current step only', () => {
    const history = ['[s1] ACTION Type 6 chars into ref=e1', '[s1]   → ok', '[s2] ACTION Click ref=e9 role=button', 'USER: ref=e7', '[s2] ACTION Click name="x"'];
    expect([...actedRefs(history, 's2')]).toEqual(['e9']);
    expect([...actedRefs(history, 's1')]).toEqual(['e1']);
    expect(actedRefs(history, undefined).size).toBe(0);
  });
});

describe('renderContext uses the ranking (PERF-07)', () => {
  const ctx = (p: Partial<AgentContext> = {}): AgentContext => ({ goal: 'Click Synthetic link 3', constraints: [], planOutline: '1. Click Synthetic link 3', currentStep: '[s1] Click Synthetic link 3', stepKind: 'act', variables: {}, history: [], notes: [], ...p });
  const elements = Array.from({ length: 200 }, (_, i) => element({ ref: `e${i + 1}`, role: 'link', tag: 'a', name: `Synthetic link ${200 - i}` }));
  const page = { url: `${ORIGIN}/docs`, title: 'Synthetic Docs', headings: [], elements, frames: [], truncated: 4_800 };
  const listed = (s: string) => s.match(/^\[e\d+\] /gm)?.length ?? 0;

  it('lists 100 elements by default (Balanced), with the target, and counts the rest', () => {
    const out = renderContext(ctx({ page }));
    expect(listed(out)).toBe(DEFAULT_ELEMENT_LIMIT);
    expect(out).toContain('[e198] link "Synthetic link 3"');
    expect(out).toContain('(+4900 more elements not shown; scroll or use extract_text)');
  });

  it('takes the per-profile cap from ctx.maxElements', () => {
    expect(listed(renderContext(ctx({ page, maxElements: 60 })))).toBe(60);
    expect(listed(renderContext(ctx({ page, maxElements: 150 })))).toBe(150);
    expect(renderContext(ctx({ page, maxElements: 60 }))).toContain('"Synthetic link 3"');
  });

  it('keeps the element acted on in this step', () => {
    const out = renderContext(ctx({ page, currentStep: '[s1] Continue', history: ['[s1] ACTION Click ref=e150'] }));
    expect(out).toContain('[e150] ');
  });

  it('still lists no elements for a read-only task', () => {
    expect(listed(renderContext(ctx({ page, readOnly: true })))).toBe(0);
  });
});
