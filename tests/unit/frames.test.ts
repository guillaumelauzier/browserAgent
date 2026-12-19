import { describe, expect, it } from 'vitest';
import { PageController } from '../../src/browser/content-side/PageController';
import type { ContentRequest, Envelope } from '../../src/shared/types/messages';
import { DEFAULT_FRAME_LIMITS, FrameAccessTracker, FrameReader, intersect, type FrameLimits, type FramePolicy } from '../../src/browser/frames/FrameReader';
import type { FramePort } from '../../src/browser/content-bridge/ContentBridge';
import { qualifyRef, REF_PATTERN, splitRef } from '../../src/browser/frames/frameRefs';
import { DOMInspector, RefRegistry } from '../../src/browser/dom/DOMInspector';
import { classifyAction, framePolicy, type PolicyContext } from '../../src/security/policy/SecurityPolicy';
import { frameLines } from '../../src/agent/context/ContextManager';
import { parseDecision, toolsFor } from '../../src/agent/tools/browserTools';
import { sameView } from '../../src/vision/marks';
import { AgentError, type FrameInfo, type PageSnapshot, type ResolvedElement } from '../../src/shared/types/results';
import { FakeContent } from '../integration/fakes';
import { call } from '../agent/helpers';

function el(p: Partial<ResolvedElement>): ResolvedElement {
  return { ref: 'e1', role: 'button', name: 'Go', tag: 'button', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 10, height: 10 }, ...p };
}

function snap(p: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url: 'https://shop.test/',
    title: 'Shop',
    documentId: 'top',
    viewport: { width: 1000, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 800, scrollWidth: 1000 },
    elements: [el({ ref: 'e1', name: 'Top button' })],
    truncated: 0,
    frames: [],
    headings: [],
    sensitive: [],
    ...p,
  };
}

const frame = (p: Partial<FrameInfo>): FrameInfo => ({ src: 'https://pay.test/form', box: { x: 100, y: 200, width: 300, height: 150 }, sameOrigin: false, token: 't5', ...p });
const allow: FramePolicy = () => ({ allowed: true });

type FrameTable = Record<number, { url?: string; snapshot?: PageSnapshot; error?: AgentError; tokens?: string[] }>;

/** A page whose frames answer from a table keyed by frame id. Frame N claims token "tN" unless told otherwise. */
function contentWith(frames: FrameTable) {
  return new FakeContent({
    frameTokens: (_b, f) => frames[f]?.tokens ?? [`t${f}`],
    pageInfo: (_b, f) => {
      const fr = frames[f];
      if (!fr) throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', 'gone');
      if (fr.error) throw fr.error;
      return { url: fr.url ?? fr.snapshot?.url ?? '', title: 't', readyState: 'complete', documentId: fr.snapshot?.documentId ?? 'd' };
    },
    snapshot: (_b, f) => frames[f]!.snapshot!,
  });
}

/** Chrome's side: the frames it injected into, and the sites the user granted. */
const portFor = (frames: FrameTable, granted: string[] = []): FramePort => ({
  injectAllFrames: async () => Object.keys(frames).map(Number),
  hasAccess: async (url) => granted.some((g) => url.startsWith(g)),
});
const reader = (frames: FrameTable, o: { granted?: string[]; limits?: Partial<FrameLimits> } = {}) => {
  const content = contentWith(frames);
  return { content, reader: new FrameReader(content, portFor(frames, o.granted), { ...DEFAULT_FRAME_LIMITS, ...o.limits }, async () => undefined) };
};
const vp = (width: number, height: number) => ({ width, height, scrollX: 0, scrollY: 0, scrollHeight: height, scrollWidth: width });

describe('frame refs', () => {
  it('qualifies and splits refs', () => {
    expect(qualifyRef(0, 'e3')).toBe('e3');
    expect(qualifyRef(5, 'e3')).toBe('f5:e3');
    expect(splitRef('f5:e3')).toEqual({ frameId: 5, local: 'e3' });
    expect(splitRef('e3')).toEqual({ frameId: 0, local: 'e3' });
    expect(['e1', 'f12:e4'].every((r) => REF_PATTERN.test(r))).toBe(true);
    expect(['f1', 'f:e1', 'e1:f2', 'x'].some((r) => REF_PATTERN.test(r))).toBe(false);
  });

  it('tools accept frame-qualified refs', () => {
    expect(parseDecision(call('click', { ref: 'f5:e3' }), toolsFor('act'))).toEqual({ kind: 'action', action: { type: 'click', target: { ref: 'f5:e3' } } });
    expect(() => parseDecision(call('click', { ref: 'f5' }), toolsFor('act'))).toThrow(/f3:e4/);
  });
});

describe('FrameReader', () => {
  it('reads a frame: qualified refs, top-level boxes, clipped visibility, sensitive fields, nested frames', async () => {
    const inner = snap({
      url: 'https://pay.test/form',
      documentId: 'pay1',
      viewport: { width: 300, height: 150, scrollX: 0, scrollY: 0, scrollHeight: 150, scrollWidth: 300 },
      elements: [el({ ref: 'e1', name: 'Pay', box: { x: 10, y: 10, width: 50, height: 20 } }), el({ ref: 'e2', name: 'Below', inViewport: false, box: { x: 10, y: 400, width: 50, height: 20 } })],
      sensitive: [{ kind: 'payment', box: { x: 10, y: 50, width: 200, height: 30 } }],
      frames: [frame({ token: 't9', src: 'https://3ds.test/', box: { x: 20, y: 100, width: 100, height: 40 } })],
    });
    const nested = snap({ url: 'https://3ds.test/', documentId: 'n1', viewport: vp(100, 40), elements: [el({ ref: 'e7', name: 'Confirm', box: { x: 1, y: 2, width: 30, height: 10 } })], sensitive: [] });
    const { reader: r } = reader({ 5: { snapshot: inner }, 9: { snapshot: nested } });
    const out = await r.snapshot(1, async () => snap({ frames: [frame({})] }), {}, allow);

    expect(out.elements.map((e) => [e.ref, e.name, e.box.x, e.box.y, e.inViewport])).toEqual([
      ['e1', 'Top button', 0, 0, true],
      ['f5:e1', 'Pay', 110, 210, true],
      ['f9:e7', 'Confirm', 121, 302, true],
      ['f5:e2', 'Below', 110, 600, false],
    ]);
    expect(out.sensitive).toEqual([{ kind: 'payment', box: { x: 110, y: 250, width: 200, height: 30 } }]);
    expect(out.frames.map((f) => [f.ref, f.access, f.depth, f.box])).toEqual([
      ['f5', 'read', 1, { x: 100, y: 200, width: 300, height: 150 }],
      ['f9', 'read', 2, { x: 120, y: 300, width: 100, height: 40 }],
    ]);
    expect(out.frames.some((f) => 'token' in f)).toBe(false);
    expect(r.known(1, 5)).toEqual({ documentId: 'pay1', url: 'https://pay.test/form' });
    expect(r.known(1, 9)?.documentId).toBe('n1');
    expect(r.known(2, 5)).toBeUndefined();
  });

  it('checks the frame URL before reading, and records why a frame was not read', async () => {
    const { content, reader: r } = reader(
      {
        5: { url: 'https://blocked.test/' },
        7: { error: new AgentError('RESTRICTED_PAGE', 'no') },
        8: { snapshot: { ...snap(), viewport: vp(300, 150), sensitive: undefined } },
        13: { snapshot: { ...snap(), viewport: vp(600, 150) } }, // not the size of its element
        14: { tokens: ['t14', 't15'] }, // claims two elements
        16: { tokens: ['t16'] },
        17: { tokens: ['t16'] }, // two frames claim one element
      },
      { granted: ['https://granted.test/'] },
    );
    const policy: FramePolicy = (url) => (url.includes('blocked') ? { allowed: false, reason: 'Domain is blocklisted.' } : { allowed: true });
    const top = snap({
      frames: [
        frame({ token: 't5' }),
        frame({ token: 't6', src: 'https://nope.test/x' }), // no frame claims it: not injected (no access)
        frame({ token: 't7' }),
        frame({ token: 't8' }),
        frame({ token: 't10', src: 'https://granted.test/' }), // granted, but nothing answered
        frame({ token: undefined, src: 'about:blank' }),
        frame({ token: 't11', box: { x: 0, y: 0, width: 1, height: 1 } }),
        frame({ token: 't12', box: { x: 0, y: 900, width: 300, height: 100 } }), // below the viewport
        frame({ token: 't13' }),
        frame({ token: 't14' }),
        frame({ token: 't16' }),
      ],
    });
    const out = await r.snapshot(1, async () => top, { viewportOnly: true }, policy);
    expect(out.frames.map((f) => [f.frameId, f.access])).toEqual([
      [5, 'blocked'],
      [undefined, 'no_permission'],
      [7, 'restricted'],
      [8, 'unavailable'],
      [undefined, 'unavailable'],
      [undefined, 'restricted'],
      [undefined, 'skipped'],
      [undefined, 'skipped'],
      [13, 'unavailable'],
      [undefined, 'unavailable'],
      [undefined, 'unavailable'],
    ]);
    expect(out.frames[1]!.reason).toBe('Access to nope.test has not been granted.');
    expect(out.frames[8]!.reason).toMatch(/size does not match/);
    expect(out.frames[9]!.reason).toMatch(/could not be identified with certainty/);
    expect(out.frames[10]!.reason).toMatch(/could not be identified with certainty/);
    // The blocked frame was asked only for its address, never for its content.
    expect(content.calls.filter((c) => c.frameId === 5 && c.type !== 'frameTokens').map((c) => c.type)).toEqual(['pageInfo']);
    expect(out.elements.map((e) => e.ref)).toEqual(['e1']);
  });

  it('caps frames, depth and elements', async () => {
    const child = (id: number, depth: number): PageSnapshot =>
      snap({
        documentId: `d${id}`,
        viewport: id === 1 ? vp(300, 150) : vp(50, 50),
        elements: [el({ ref: 'e1' }), el({ ref: 'e2' })],
        frames: depth < 5 ? [frame({ token: `t${id + 1}`, box: { x: 0, y: 0, width: 50, height: 50 } })] : [],
      });
    const table: FrameTable = Object.fromEntries([1, 2, 3, 4, 5].map((id) => [id, { snapshot: child(id, id) }]));
    const out = await reader(table, { limits: { maxDepth: 2 } }).reader.snapshot(1, async () => snap({ frames: [frame({ token: 't1' })] }), { maxElements: 4 }, allow);
    expect(out.frames.map((f) => [f.frameId, f.access])).toEqual([
      [1, 'read'],
      [2, 'read'],
      [undefined, 'skipped'],
    ]);
    expect(out.elements.map((e) => e.ref)).toEqual(['e1', 'f1:e1', 'f1:e2', 'f2:e1']);
    expect(out.truncated).toBe(1);

    const one = await reader(table, { limits: { maxFrames: 1 } }).reader.snapshot(1, async () => snap({ frames: [frame({ token: 't1' }), frame({ token: 't2' })] }), {}, allow);
    expect(one.frames.map((f) => f.access)).toEqual(['read', 'skipped', 'skipped']);
  });

  it('leaves a page without frames untouched', async () => {
    const top = snap();
    expect(await new FrameReader(new FakeContent(), undefined).snapshot(1, async () => top, {}, allow)).toBe(top);
  });

  it('intersects boxes', () => {
    expect(intersect({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 5, width: 10, height: 10 })).toEqual({ x: 5, y: 5, width: 5, height: 5 });
    expect(intersect({ x: 0, y: 0, width: 10, height: 10 }, { x: 10, y: 0, width: 5, height: 5 })).toBeUndefined();
  });
});

describe('frame policy', () => {
  const base: PolicyContext = { url: 'https://shop.test/', initiator: 'agent', mode: 'autonomous', domainPolicy: { mode: 'open', allow: [], block: ['ads.test'] } };
  it('applies domain rules and manual-only sites to the frame as well as the tab', () => {
    const click = { type: 'click' as const, target: { ref: 'f5:e1' } };
    expect(classifyAction(click, { ...base, frameUrl: 'https://pay.test/' }).level).toBe('low');
    expect(classifyAction(click, { ...base, frameUrl: 'https://x.ads.test/' })).toMatchObject({ level: 'blocked', reasons: [expect.stringMatching(/^Embedded frame: /)] });
    expect(classifyAction(click, { ...base, frameUrl: 'https://www.linkedin.com/embed' }).level).toBe('blocked');
    expect(classifyAction(click, { ...base, frameUrl: 'chrome://settings/' }).level).toBe('blocked');
  });
  it('decides which frames may be read', () => {
    const p = framePolicy(base.domainPolicy);
    expect(p('https://pay.test/')).toEqual({ allowed: true });
    expect(p('https://ads.test/')).toMatchObject({ allowed: false });
    expect(p('https://linkedin.com/x')).toMatchObject({ allowed: false, reason: expect.stringMatching(/Manual-only/) });
    expect(p('chrome-extension://abc/x.html')).toMatchObject({ allowed: false, restricted: true });
  });
});

describe('frames for the model and the panel', () => {
  it('describes each frame in one line, saying how to reach its elements', () => {
    const lines = frameLines([
      frame({ ref: 'f5', access: 'read', url: 'https://pay.test/form' }),
      frame({ ref: 'f6', access: 'no_permission', src: 'https://nope.test/' }),
      frame({ ref: 'f7', access: 'skipped', reason: 'Outside the visible part of the page.' }),
    ]);
    expect(lines).toEqual([
      'Embedded frames:',
      '- frame https://pay.test/form: its elements are listed above with refs starting with "f5:"',
      '- frame https://nope.test/: not readable: the user has not allowed its site (they can allow it in the side panel)',
      '- frame https://pay.test/form: not read (Outside the visible part of the page.)',
    ]);
    expect(frameLines([])).toEqual([]);
  });

  it('tracks frames that need access, per tab, and says when the list changed', () => {
    const t = new FrameAccessTracker();
    expect(t.update(1, [frame({ access: 'no_permission', src: 'https://a.test/x' }), frame({ access: 'no_permission', src: 'https://a.test/y' }), frame({ access: 'read' })])).toBe(true);
    expect(t.get(1)).toEqual(['https://a.test/*']);
    expect(t.update(1, [frame({ access: 'no_permission', src: 'https://a.test/z' })])).toBe(false);
    expect(t.update(1, [])).toBe(true);
    expect(t.get(1)).toEqual([]);
  });

  it('treats a page whose frames changed as a different view (screenshots retake)', () => {
    const a = snap({ frames: [frame({ access: 'read', ref: 'f5' })] });
    expect(sameView(a, snap({ frames: [frame({ access: 'read', ref: 'f5' })] }))).toBe(true);
    expect(sameView(a, snap({ frames: [frame({ access: 'unavailable', ref: 'f5' })] }))).toBe(false);
    expect(sameView(a, snap({ frames: [frame({ access: 'read', ref: 'f5', box: { x: 0, y: 0, width: 300, height: 150 } })] }))).toBe(false);
  });
});

describe('frame tokens (content side)', () => {
  it('lists frames with their content box and a stable token, and a child keeps only its parent\'s tokens', async () => {
    document.body.innerHTML = `<iframe id="a" style="border:2px solid;padding:3px"></iframe>`;
    const a = document.getElementById('a') as HTMLIFrameElement;
    a.getBoundingClientRect = () => ({ left: 10, top: 20, width: 110, height: 60, x: 10, y: 20, right: 120, bottom: 80, toJSON: () => ({}) }) as DOMRect;
    const child = new PageController(a.contentDocument!, { settleQuietMs: 5, settleMaxMs: 20 });
    const posted: unknown[] = [];
    a.contentWindow!.postMessage = ((m: unknown, o: string) => void posted.push([m, o])) as unknown as typeof window.postMessage;
    const inspector = new DOMInspector(new RefRegistry(), document);
    const s1 = inspector.snapshot();
    const token = s1.frames[0]!.token!;
    expect(s1.frames[0]).toMatchObject({ box: { x: 15, y: 25, width: 100, height: 50 }, token: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(inspector.snapshot().frames[0]!.token).toBe(token);
    expect(posted).toEqual([
      [{ __biaFrameToken: token }, '*'],
      [{ __biaFrameToken: token }, '*'],
    ]);
    // jsdom does not set event.source, so deliver the messages by hand: only the parent window's count.
    const w = a.contentWindow! as Window & { MessageEvent: typeof MessageEvent };
    const deliver = (data: unknown, source: Window | null) => w.dispatchEvent(new w.MessageEvent('message', { data, source }));
    deliver({ __biaFrameToken: token }, w.parent);
    deliver({ __biaFrameToken: 'f'.repeat(32) }, w);
    deliver({ __biaFrameToken: 'f'.repeat(32) }, null);
    deliver({ __biaFrameToken: 'not hex' }, w.parent);
    const tokens = (await child.handle({ channel: 'bia', type: 'frameTokens' } as ContentRequest)) as Envelope<string[]>;
    expect(tokens).toEqual({ ok: true, data: [token] });
  });
});
