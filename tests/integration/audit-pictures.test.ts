/** Pictures in the full UX audit (#350): opt-in, comparison, approval, and what is deleted. Synthetic pages and pictures. */
import { beforeEach, describe, expect, it } from 'vitest';
import { isQaPictureRequest, routeQaPicture } from '../../src/background/qaPictureRoutes';
import type { CapabilityRunView } from '../../src/capabilities/types';
import type { QaPictureRequest } from '../../src/shared/types/qaPictureMessages';
import { over, world, type World } from '../capabilityFixtures';
import { codeOf } from '../projectFixtures';

let w: World;
beforeEach(async () => {
  w = await world();
  await w.edit('alpha', { limits: { maxPages: 50, maxActions: 200, maxMinutes: 60, maxModelCalls: 0 } });
});
const done = (v: CapabilityRunView) => over(v) && v.endedAt !== undefined;
const audit = async (pictures: object | null = { version: 'one' }, paths = ['/']) => {
  const { ref } = await w.review(paths, 'alpha', { watchSeconds: 2, ...(pictures && { pictures }) }, w.runs, 'ux_audit');
  await w.runs.start(ref, 1);
  return w.until(ref.planId, done);
};
const approveAll = async () => {
  for (const p of (await w.pictures.list()).waiting) {
    const v = await w.pictures.show(p.id, p.digest);
    await w.pictures.approve(p.id, p.digest, v.replaces);
  }
};
const about = (v: CapabilityRunView) => [...v.defects, ...v.hypotheses, ...v.untested].filter((f) => /approved/.test(f.title)).map((f) => `${f.title} | ${f.actual}`);

describe('permission', () => {
  it('takes no picture and asks for no such right unless the owner turned it on', async () => {
    const off = await w.review(['/'], 'alpha', { watchSeconds: 2 }, w.runs, 'ux_audit');
    expect(off.preview.plan.actions).toEqual(['observe', 'navigate']);
    await audit(null);
    expect(w.shots()).toBe(0);
    const on = await w.review(['/'], 'alpha', { watchSeconds: 2, pictures: { version: 'one', hide: ['#customer'] } }, w.runs, 'ux_audit');
    expect(on.preview.plan.actions).toContain('capture');
    const steps = on.plan.steps.join(' ');
    expect(steps).toMatch(/Takes one picture.*version “one”.*Paints black.*#customer/);
    expect(steps).not.toMatch(/takes no picture/);
  });

  it('is refused where the environment does not allow pictures, in background tabs, and with bad settings', async () => {
    const bad = async (pictures: unknown, more = {}) => codeOf(w.review(['/'], 'alpha', { watchSeconds: 2, pictures, ...more }, w.runs, 'ux_audit'));
    expect(await bad({ version: 'one' }, { background: true })).toMatch(/INVALID/);
    for (const p of [{}, { version: ' ' }, { version: 'x'.repeat(61) }, { version: 'one', hide: 'body' }, { version: 'one', hide: [''] }, { version: 'one', extra: 1 }, { version: 'one', against: '' }, true]) expect(await bad(p)).toMatch(/INVALID/);
    expect(await codeOf(w.review(['/'], 'alpha', { watchSeconds: 2, pictures: { version: 'one' } }))).toMatch(/INVALID/);
    const profile = (await w.service.list()).projects.find((p) => p.id === w.ids.alpha)!;
    await w.edit('alpha', { environments: profile.config.environments.map((e) => ({ ...e, allow: ['observe', 'navigate'] })) });
    expect(await bad({ version: 'one' })).not.toBe('resolved');
    expect(w.shots()).toBe(0);
  });
});

describe('comparison and approval', () => {
  it('first run waits for a decision, an unchanged page passes, a change is a question, and nothing is approved by a run', async () => {
    const first = await audit();
    expect(about(first).join()).toMatch(/Not checked: The page can be compared.*waits for your approval on the QA page/);
    const { waiting, approved } = await w.pictures.list();
    expect(approved).toEqual([]);
    expect(waiting).toMatchObject([{ project: 'Synthetic alpha', environment: 'Production', page: w.site('alpha'), version: 'one', setting: expect.stringContaining('800 × 600 px') }]);
    expect((await w.pictures.show(waiting[0]!.id, waiting[0]!.digest)).reference).toBeUndefined();
    await approveAll();

    const same = await audit();
    expect(about(same)).toEqual([]);
    // An equal picture is no question.
    expect((await w.pictures.list()).waiting).toEqual([]);

    w.pages['/'] = { colour: [200, 30, 30] };
    const changed = await audit();
    expect(changed.hypotheses.map((f) => f.title)).toContain('To judge: The page looks like the approved picture');
    const list = await w.pictures.list();
    expect(list.waiting).toHaveLength(1);
    expect(list.approved[0]!.digest).toBe(waiting[0]!.digest);
    const v = await w.pictures.show(list.waiting[0]!.id, list.waiting[0]!.digest);
    expect(v).toMatchObject({ replaces: waiting[0]!.digest, reference: { version: 'one' } });
    expect(v.reference!.image).not.toBe(v.image);
    await approveAll();
    expect(about(await audit())).toEqual([]);
  }, 20_000);

  it('a new version is compared with the approved one that was named, and gets its own approval', async () => {
    await audit();
    await approveAll();
    w.pages['/'] = { colour: [0, 90, 0] };
    const next = await audit({ version: 'two', against: 'one' });
    expect(next.hypotheses.map((f) => f.title)).toContain('To judge: The page looks like the approved picture');
    const [p] = (await w.pictures.list()).waiting;
    const v = await w.pictures.show(p!.id, p!.digest);
    expect(v).toMatchObject({ picture: { version: 'two' }, replaces: null, reference: { version: 'one' } });
    await w.pictures.approve(p!.id, p!.digest, null);
    expect((await w.pictures.list()).approved.map((x) => x.version).sort()).toEqual(['one', 'two']);
  });

  it('approves only what was shown: another picture meanwhile, or another approved one, is refused', async () => {
    await audit();
    const [old] = (await w.pictures.list()).waiting;
    await approveAll();
    w.pages['/'] = { colour: [1, 2, 3] };
    await audit();
    const [p] = (await w.pictures.list()).waiting;
    expect(await codeOf(w.pictures.approve(p!.id, p!.digest, null))).toBe('APPROVAL_STALE');
    expect(await codeOf(w.pictures.approve(p!.id, 'f'.repeat(64), old!.digest))).toBe('NOT_FOUND');
    expect((await w.pictures.list()).approved[0]!.digest).toBe(old!.digest);
  });

  it('an area to paint black that is not on the page prevents the picture, and the audit goes on', async () => {
    w.pages['/'] = { layout: { maskProblems: ['The mask "#customer" matches nothing on this page.'] } };
    const v = await audit({ version: 'one', hide: ['#customer'] });
    expect(v.status).toBe('finished');
    expect(about(v).join()).toMatch(/#customer/);
    expect((await w.pictures.list()).waiting).toEqual([]);
    expect(w.shots()).toBe(0);
  });
});

describe('deleting', () => {
  const send = (r: QaPictureRequest) => routeQaPicture(r, w.pictures);
  it('discard keeps the approved picture; delete, delete all and a deleted project remove theirs', async () => {
    await audit({ version: 'one' }, ['/', '/a']);
    await approveAll();
    // Site maps and pictures coexist; pruning a project must delete both stores.
    const map = await w.review(['/'], 'alpha', {}, w.runs, 'site_map');
    await w.runs.start(map.ref, 1);
    await w.until(map.ref.planId, done);
    expect(w.area.data.has(`siteMap:${map.ref.planId}`)).toBe(true);
    w.pages['/'] = { colour: [9, 9, 9] };
    await audit();
    const [p] = (await w.pictures.list()).waiting;
    await send({ type: 'qaPictureDiscard', id: p!.id });
    expect(await w.pictures.list()).toMatchObject({ waiting: [], approved: [{}, {}] });
    await send({ type: 'qaPictureRemove', id: p!.id });
    expect((await w.pictures.list()).approved).toHaveLength(1);
    await w.service.remove(w.ids.alpha);
    await w.runs.overview();
    expect(await w.pictures.list()).toEqual({ waiting: [], approved: [] });
    expect(w.area.data.has(`siteMap:${map.ref.planId}`)).toBe(false);
  });

  it('checks what the panel sends', async () => {
    expect(isQaPictureRequest({ type: 'qaPictureList' })).toBe(true);
    for (const r of [{ type: 'qaPictureShow', id: '', digest: 'a' }, { type: 'qaPictureApprove', id: 'a', digest: 'b' }, { type: 'qaPictureNonsense' }]) expect(await codeOf(send(r as unknown as QaPictureRequest))).toMatch(/INVALID/);
    await audit();
    await send({ type: 'qaPictureClear' });
    expect(await send({ type: 'qaPictureList' })).toEqual({ waiting: [], approved: [] });
  });
});
