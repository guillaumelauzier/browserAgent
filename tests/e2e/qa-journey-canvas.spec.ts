import { expect, FIXTURE, test } from './fixtures';
import type { ProjectProfile } from '../../src/projects/types';
import type { JourneyState } from '../../src/qa/journeys/JourneyService';
import type { CanvasCheck } from '../../src/qa/journeys/types';

/** The canvas check of a journey (#352, #371) with the installed extension on synthetic pages: what Chromium really lets it read. */
const DRAW_2D = "const g = c.getContext('2d'); g.fillStyle = 'teal'; g.fillRect(10, 10, 60, 40);";
const CLEAR_GL = "const gl = c.getContext('webgl'); gl.clearColor(1, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);";
/** What the button does, on a page with one canvas. The page always says "Objects: 1". */
const PAGES: Record<string, { script: string; canvas?: string }> = {
  drawn: { script: DRAW_2D },
  blank: { script: "c.getContext('2d');" },
  background: { script: "const g = c.getContext('2d'); g.fillStyle = 'white'; g.fillRect(0, 0, c.width, c.height);" },
  late: { script: `setTimeout(() => { ${DRAW_2D} }, 1200);` },
  dot: { script: "const g = c.getContext('2d'); g.fillStyle = 'black'; g.fillRect(1500, 900, 1, 1);", canvas: '<canvas id="c" width="2000" height="1500" style="width:300px"></canvas>' },
  foreign: { script: `const i = new Image(); i.src = '${FIXTURE.replace('127.0.0.1', 'localhost')}/canvas-foreign.svg'; i.onload = () => c.getContext('2d').drawImage(i, 0, 0);` },
  webgl: { script: CLEAR_GL },
  two: { script: DRAW_2D, canvas: '<canvas id="c" aria-label="Scene"></canvas><canvas aria-label="Overview"></canvas>' },
  shadow: { script: "const h = document.querySelector('p'); c.remove(); c = document.createElement('canvas'); h.attachShadow({ mode: 'open' }).append(c); " + DRAW_2D },
  untouched: { script: "document.querySelector('output').textContent = 'Objects: 1';" },
};
const html = ({ script, canvas = '<canvas id="c"></canvas>' }: (typeof PAGES)[string]) =>
  `<!DOCTYPE html><html lang="en"><title>Studio</title><body><h1>Studio</h1><button>Add</button>${canvas}<p>Text</p><output></output><script>let c = document.getElementById('c'); document.querySelector('button').onclick = () => { ${script} document.querySelector('output').textContent = 'Objects: 1'; };</script></body></html>`;

test('a journey sees whether a canvas shows a drawing, and does not guess', async ({ send, context }) => {
  test.setTimeout(150_000);
  await context.route('**/qa-canvas/**', (r) => r.fulfill({ contentType: 'text/html', body: html(PAGES[new URL(r.request().url()).pathname.split('/')[2]!]!) }));
  await context.route('**/canvas-foreign.svg', (r) => r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><circle cx="25" cy="25" r="20"/></svg>' }));
  await send({ type: 'updateSettings', patch: { executionMode: 'autonomous' } });
  const must = async <T>(msg: Record<string, unknown>): Promise<T> => {
    const r = await send<T>(msg);
    if (!r.ok) throw new Error(`${String(msg.type)}: ${r.error.message}`);
    return r.data;
  };
  const { id: projectId } = await must<ProjectProfile>({
    type: 'projectSave', active: true,
    config: {
      name: 'Synthetic studio', roles: [], icp: [], worksheets: [], limits: { maxPages: 20, maxActions: 40, maxMinutes: 10, maxModelCalls: 0 },
      environments: [{ id: 'staging', label: 'Staging', kind: 'staging', sites: [{ origin: FIXTURE }], excludedPaths: [], allow: ['observe', 'navigate', 'interact'] }],
    },
  });
  let n = 0;
  const run = async (page: string, check: Partial<CanvasCheck> = {}) => {
    const id = `canvas-${++n}`;
    const saved = await must<{ ok: boolean; problems?: unknown }>({
      type: 'qaJourneySave', projectId,
      json: JSON.stringify({
        schemaVersion: 1, id, name: `Add to ${page}`, version: 1, start: '{{baseUrl}}/', budgetMs: 30_000,
        steps: [{ id: 'add', action: { type: 'click', target: { role: 'button', name: 'Add' } }, effect: 'view', budgetMs: 2_500, expect: [{ kind: 'text', contains: 'Objects: 1' }, { kind: 'canvas', context: '2d', ...check }] }],
        goal: { description: 'The object is drawn.', checks: [{ kind: 'text', contains: 'Objects: 1' }] },
      }),
    });
    expect(saved, JSON.stringify(saved.problems)).toMatchObject({ ok: true });
    const { preview: { plan } } = await must<{ preview: { plan: { id: string; digest: string } } }>({ type: 'qaJourneyReview', input: { key: `${projectId}:${id}:1`, environmentId: 'staging', baseUrl: `${FIXTURE}/qa-canvas/${page}` } });
    await must({ type: 'qaJourneyStart', planId: plan.id, digest: plan.digest, confirmChanges: true });
    let end: JourneyState['last'];
    await expect.poll(async () => {
      const s = await must<JourneyState>({ type: 'qaJourneyState' });
      end = s.running ? undefined : s.last;
      return end?.name;
    }, { timeout: 30_000, intervals: [100] }).toBe(`Add to ${page}`);
    return `${end!.outcome}: ${end!.summary}`;
  };

  expect(await run('drawn')).toMatch(/^pass/);
  expect(await run('late')).toMatch(/^pass/);
  expect(await run('dot')).toMatch(/^pass/);
  expect(await run('shadow')).toMatch(/^pass/);
  expect(await run('blank')).toMatch(/^fail: .*step 1.*the canvas shows a drawing; found: it is blank: every pixel has the same colour/);
  expect(await run('background')).toMatch(/^fail: .*it is blank/);
  expect(await run('blank', { blank: true })).toMatch(/^pass/);
  // Nothing was drawn, but that cannot be told from a WebGL drawing.
  expect(await run('foreign')).toMatch(/^uncertain: .*cannot be read/);
  expect(await run('webgl', { context: 'webgl' })).toMatch(/^uncertain: .*WebGL/);
  expect(await run('two')).toMatch(/^uncertain: .*not clear which one/);
  expect(await run('two', { name: 'Scene' })).toMatch(/^pass/);
  expect(await run('two', { name: 'Overview' })).toMatch(/^fail: .*"Overview"/);
});

test('looking at a canvas leaves it as it was', async ({ context, panel }) => {
  // The reader itself, in the isolated world where the extension runs it.
  await context.route('**/qa-canvas/**', (r) => r.fulfill({ contentType: 'text/html', body: html(PAGES.untouched!) }));
  const page = await context.newPage();
  await page.goto(`${FIXTURE}/qa-canvas/untouched/`);
  const { readCanvases } = await import('../../src/qa/journeys/canvas');
  await page.bringToFront();
  expect(await page.evaluate(readCanvases, FIXTURE)).toEqual({ hidden: false, frames: false, more: false, canvases: [{ name: '', pixels: 'uniform' }] });
  expect(await page.evaluate(readCanvases, 'https://other.example.test')).toBeNull();
  // A context made by the reader would have fixed the kind of drawing.
  expect(await page.evaluate(() => (document.getElementById('c') as HTMLCanvasElement).getContext('bitmaprenderer') !== null)).toBe(true);
  expect(panel.isClosed()).toBe(false);
});
