import { describe, expect, it, vi } from 'vitest';
import type { CanvasReading, CanvasSeen } from '../../src/qa/journeys/canvas';
import { describeJourneyCheck, evaluate } from '../../src/qa/journeys/checks';
import { JourneyRunner } from '../../src/qa/journeys/JourneyRunner';
import { validateJourney } from '../../src/qa/journeys/schema';
import { MemoryJourneyStore } from '../../src/qa/journeys/store';
import type { CanvasCheck } from '../../src/qa/journeys/types';

/** The canvas check of a journey (#352, #371). What Chromium lets the extension read is in tests/e2e/qa-journey-canvas.spec.ts. */
const check = (over: Partial<CanvasCheck> = {}): CanvasCheck => ({ kind: 'canvas', context: '2d', ...over });
const seen = (pixels: CanvasSeen['pixels'][], over: Partial<CanvasReading> = {}): CanvasReading => ({ hidden: false, frames: false, more: false, canvases: pixels.map((p, i) => ({ name: `Area ${i + 1}`, pixels: p })), ...over });
const verdict = (c: CanvasCheck, canvas?: CanvasReading) => evaluate([c], { ...(canvas && { canvas }) });

describe('canvas check', () => {
  it.each([
    ['drawn', '2d', 'met', 'unmet'],
    ['uniform', '2d', 'unmet', 'met'],
    ['empty', '2d', 'unmet', 'met'],
    ['unreadable', '2d', 'unknown', 'unknown'],
    ['drawn', 'webgl', 'met', 'unmet'],
    // Blank is what a WebGL canvas reads as when it shows something, so it settles nothing either way.
    ['uniform', 'webgl', 'unknown', 'unknown'],
  ] as const)('%s pixels, %s: %s for a drawing, %s for blank', (pixels, context, drawing, blank) => {
    expect(verdict(check({ context }), seen([pixels])).state).toBe(drawing);
    expect(verdict(check({ context, blank: true }), seen([pixels])).state).toBe(blank);
  });

  it('does not blame the site for what was not seen', () => {
    expect(verdict(check()).state).toBe('unknown');
    expect(verdict(check(), seen(['uniform'], { hidden: true })).state).toBe('unknown');
    expect(verdict(check(), seen(['uniform', 'drawn'])).state).toBe('unknown');
    expect(verdict(check(), seen([], { frames: true })).state).toBe('unknown');
    expect(verdict(check(), seen([])).state).toBe('unmet');
  });

  it('finds the canvas by name, and says what was expected and found', () => {
    const c = check({ name: 'area  2' });
    expect(describeJourneyCheck(c)).toBe('the canvas "area  2" shows a drawing');
    expect(verdict(c, seen(['drawn', 'uniform']))).toMatchObject({ state: 'unmet', actual: 'it is blank: every pixel has the same colour' });
    expect(verdict(check({ name: 'Other' }), seen(['drawn']))).toMatchObject({ state: 'unmet', actual: 'no such canvas is visible' });
  });

  const BASE = 'https://studio.example.test';
  const journey = (expectations: unknown[], over = {}) => ({
    schemaVersion: 1, id: 'draw', name: 'Draw', version: 1, start: '{{baseUrl}}/', data: { area: 'Scene' }, budgetMs: 30_000,
    steps: [{ id: 'open', action: { type: 'reload' }, expect: expectations, budgetMs: 1_000 }], goal: { description: 'A drawing.', checks: [{ kind: 'canvas', context: '2d', name: '{{area}}' }], budgetMs: 1_000 }, ...over,
  });
  const problems = (expectations: unknown[], over = {}) => {
    const r = validateJourney(journey(expectations, over));
    return r.ok ? [] : r.problems.map((p) => `${p.path}: ${p.message}`);
  };

  it('is validated: the way of drawing is required, and it cannot be a "never"', () => {
    expect(problems([check(), check({ blank: true, name: 'Scene' })])).toEqual([]);
    expect(problems([{ kind: 'canvas' }])[0]).toContain('steps[0].expect[0].context: Must be "2d" or "webgl"');
    expect(problems([{ ...check(), blank: false }])[0]).toContain('steps[0].expect[0].blank');
    expect(problems([{ ...check(), selector: '#a' }])[0]).toContain('steps[0].expect[0].selector: Unknown field.');
    expect(problems([check({ name: '{{nope}}' })])[0]).toContain('Unknown template variable "nope"');
    expect(problems([check()], { never: [check()] }).join()).toContain('Each entry is a text or an element.');
  });

  function setup(allowed: () => boolean) {
    let now = 1_000;
    const readCanvases = vi.fn(async (): Promise<CanvasReading | undefined> => ({ hidden: false, frames: false, more: false, canvases: [{ name: 'Scene', pixels: now > 1_500 ? 'drawn' : 'uniform' }] }));
    const runner = new JourneyRunner({
      scope: { check: async ({ action }) => (action !== 'observe' || allowed() ? { ok: true } : { ok: false, code: 'NOT_AUTHORIZED', reason: 'no reading' }) },
      executeAction: async (action) => ({ success: true, action, verification: { status: 'verified', evidence: [] }, timestamp: now, durationMs: 1 }),
      getTab: async () => ({ id: 7, windowId: 1, url: `${BASE}/`, title: 'Studio', active: true, status: 'complete', agentControlled: true }),
      store: new MemoryJourneyStore(), readCanvases, now: () => now, sleep: async (ms) => void (now += ms),
    });
    return { readCanvases, run: () => runner.run({ definition: journey([check({ name: 'Scene' })]), baseUrl: BASE, tabId: 7 }) };
  }

  it('waits for the drawing, within the time of the step', async () => {
    const { run, readCanvases } = setup(() => true);
    expect(await run()).toMatchObject({ outcome: 'pass' });
    expect(readCanvases.mock.calls.length).toBeGreaterThan(1);
    expect(readCanvases).toHaveBeenCalledWith(7, `${BASE}/`);
  });

  it('reads nothing when the scope says no', async () => {
    const { run, readCanvases } = setup(() => false);
    expect((await run()).outcome).toBe('untested');
    expect(readCanvases).not.toHaveBeenCalled();
  });
});
