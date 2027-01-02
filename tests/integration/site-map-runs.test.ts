import { describe, expect, it } from 'vitest';
import { AgentError } from '../../src/shared/types/results';
import { over, world } from '../capabilityFixtures';

/** The site map (#348) over the real project guard, item runs and reports; the pages are fakes. */
const start = async (w: Awaited<ReturnType<typeof world>>, settings: unknown = {}, paths = ['/'], on = w.runs) => {
  const r = await w.review(paths, 'alpha', settings, on, 'site_map');
  await on.start(r.ref, 1);
  return r.ref.planId;
};
/** More than the 3 pages the synthetic project allows. */
const roomy = async () => {
  const w = await world();
  await w.edit('alpha', { limits: { maxPages: 20, maxActions: 50, maxMinutes: 30, maxModelCalls: 0 } });
  return w;
};
/** A page that does not finish. `reached`: the run is reading it, so nothing it does can slip past. */
const hold = () => {
  let release!: () => void;
  let reached = false;
  const gate = new Promise<void>((r) => (release = r));
  return { page: { get gate() { reached = true; return gate; } }, reached: () => reached, release };
};
const paths = (w: Awaited<ReturnType<typeof world>>) => w.visits.map((v) => new URL(v).pathname);

describe('site map runs', () => {
  it('refuses settings it does not know and says in the plan what it will do', async () => {
    const w = await world();
    for (const bad of [{ maxPages: 0 }, { maxPages: 1.5 }, { depth: 3 }, { critical: ['pricing'] }, { critical: ['//other.example.test/'] }, { changed: 'x' }]) {
      await expect(w.review(['/'], 'alpha', bad, w.runs, 'site_map')).rejects.toThrow();
    }
    const r = await w.review(['/'], 'alpha', { critical: ['/pricing'] }, w.runs, 'site_map');
    expect(r.plan.externalWrites).toEqual([]);
    expect(r.plan.steps.join(' ')).toContain('Critical routes first: /pricing.');
  });

  it('opens only pages of the project, as one item, and saves the coverage as a report', async () => {
    const w = await roomy();
    w.pages['/'] = { links: ['/a', '/gone', '/logout', 'https://beta.example.test/x', 'https://elsewhere.example.test/'] };
    w.pages['/gone'] = { status: 404 };
    const v = await w.until(await start(w), (r) => over(r) && r.report !== undefined);
    expect(v).toMatchObject({ status: 'finished', items: [{ id: 'site-1', state: 'completed' }], report: { saved: true } });
    expect(paths(w)).toEqual(['/', '/a', '/gone']);
    expect(v.map!.totals).toEqual({ covered: 2, sampled: 0, excluded: 1, inaccessible: 1, untested: 0 });
    expect(v.map!.external.map((e) => e.site).sort()).toEqual(['https://beta.example.test', 'https://elsewhere.example.test']);
    expect(v.defects.map((d) => d.routes)).toEqual([['/gone']]);
    expect(w.reports[0]!.facts.coverage.filter((c) => c.area === 'route').map((c) => [c.name, c.outcome])).toEqual([['/', 'tested'], ['/a', 'tested'], ['/gone', 'blocked'], ['/logout', 'blocked']]);
  });

  it('counts every load against the limits of the project and ends in order', async () => {
    const w = await world();
    await w.edit('alpha', { limits: { maxPages: 2, maxActions: 50, maxMinutes: 30, maxModelCalls: 0 } });
    w.pages['/'] = { links: ['/a', '/b', '/c'] };
    const v = await w.until(await start(w), over);
    expect(paths(w)).toEqual(['/', '/a']);
    expect(v.status).toBe('finished');
    expect(v.map).toMatchObject({ stopped: expect.stringContaining('limit of 2 pages') as string, totals: { covered: 2, untested: 2 } });
  });

  it('goes on in a new worker with the saved map', async () => {
    const w = await roomy();
    const held = hold();
    w.pages['/'] = { links: ['/a', '/b'] };
    w.pages['/a'] = held.page;
    const planId = await start(w);
    await w.until(planId, () => held.reached());
    delete w.pages['/a'];
    const second = w.create();
    await second.wake();
    const v = await w.until(planId, over, second);
    expect(v.map!.totals.covered).toBe(3);
    expect(paths(w)).toEqual(['/', '/a', '/a', '/b']);
    held.release();
  });

  it('is stopped by the person and keeps what it found', async () => {
    const w = await world();
    const held = hold();
    w.pages['/'] = { links: ['/a', '/b'] };
    w.pages['/a'] = held.page;
    const planId = await start(w);
    await w.until(planId, () => held.reached());
    const cancel = w.runs.cancel(planId);
    held.release();
    expect((await cancel).status).toBe('stopped');
    expect(paths(w)).toEqual(['/', '/a']);
    expect((await w.get(planId)).map).toMatchObject({ done: false });
  });

  it('reruns changed routes on the last map of the same role, and says when there is none', async () => {
    const w = await roomy();
    const none = await w.until(await start(w, { changed: ['/a'] }), over);
    expect(none.items[0]!.message).toContain('no finished map');
    w.pages['/'] = { links: ['/a', '/b'] };
    w.pages['/a'] = { status: 500 };
    const first = await w.until(await start(w), over);
    expect(first.defects).toHaveLength(1);
    w.visits.length = 0;
    delete w.pages['/a'];
    const v = await w.until(await start(w, { changed: ['/a'] }), over);
    expect(paths(w)).toEqual(['/a']);
    expect(v.map!.totals.covered).toBe(3);
    expect(v.changes).toMatchObject({ gone: ['A link or redirect does not reach a page'], added: [] });
  });

  it('ends when the tab is closed', async () => {
    const w = await world();
    w.pages['/'] = { errors: [new AgentError('TAB_NOT_FOUND', 'No such tab.')] };
    expect(await w.until(await start(w), over)).toMatchObject({ status: 'stopped', message: 'The tab of this run was closed.' });
  });

  it('forgets the maps of a deleted project', async () => {
    const w = await world();
    const planId = await start(w);
    expect(await w.until(planId, over)).toMatchObject({ status: 'finished', endedAt: expect.any(Number) });
    expect((await w.service.plans(w.ids.alpha)).find((p) => p.id === planId)).toMatchObject({ status: 'finished', tabIds: [] });
    expect(w.area.data.has(`siteMap:${planId}`)).toBe(true);
    await w.service.remove(w.ids.alpha);
    await w.runs.overview();
    expect(w.area.data.has(`siteMap:${planId}`)).toBe(false);
  });
});
