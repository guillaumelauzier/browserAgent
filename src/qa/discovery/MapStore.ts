/**
 * The maps of site runs (#348), in the extension's local storage. One entry
 * per run, so that saving after each page does not rewrite the others.
 */
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import type { SiteWalk } from './walk';

export interface MapArea extends KeyValueArea {
  remove(key: string): Promise<void>;
}
/** Whose site, seen as whom. */
export interface MapOwner {
  projectId: string;
  environmentId: string;
  roleId?: string;
}
interface Entry extends MapOwner {
  planId: string;
  at: number;
  /** Finished maps are the base of a rerun. */
  done: boolean;
}

const INDEX = 'siteMaps';
const keyOf = (planId: string) => `siteMap:${planId}`;
/** Maps kept for one project, environment and role: the one a rerun starts from, and the one before. */
const KEEP = 2;
/** Together they must fit in the extension's storage. */
const KEEP_ALL = 12;
const sameSite = (a: MapOwner, b: MapOwner) => a.projectId === b.projectId && a.environmentId === b.environmentId;

export class MapStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly area: MapArea) {}

  private async index(): Promise<Entry[]> {
    const v = (await this.area.get(INDEX))[INDEX];
    return Array.isArray(v) ? (v as Entry[]) : [];
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async load(planId: string): Promise<SiteWalk | undefined> {
    const v = (await this.area.get(keyOf(planId)))[keyOf(planId)];
    return typeof v === 'object' && v !== null ? (v as SiteWalk) : undefined;
  }

  save(planId: string, owner: MapOwner, walk: SiteWalk, now: number): Promise<void> {
    return this.exclusive(async () => {
      const list = await this.index();
      const known = list.find((e) => e.planId === planId);
      if (!known || known.done !== (walk.done === true)) {
        const entry: Entry = { planId, projectId: owner.projectId, environmentId: owner.environmentId, ...(owner.roleId !== undefined && { roleId: owner.roleId }), at: now, done: walk.done === true };
        const all = [entry, ...list.filter((e) => e.planId !== planId)].sort((a, b) => b.at - a.at);
        const kept = all.filter((e, i) => e === entry || (i < KEEP_ALL && all.filter((x, j) => j < i && sameSite(x, e) && x.roleId === e.roleId && x.done === e.done).length < KEEP));
        // Listed first: an entry without a map is harmless, a map without an entry would stay for ever.
        await this.area.set({ [INDEX]: all });
        await this.area.set({ [keyOf(planId)]: walk });
        for (const e of all) if (!kept.includes(e)) await this.area.remove(keyOf(e.planId));
        await this.area.set({ [INDEX]: kept });
        return;
      }
      await this.area.set({ [keyOf(planId)]: walk });
    });
  }

  /** The newest finished map of each role on this site, this run's own left out. */
  async latest(owner: MapOwner, except: string): Promise<{ roleId?: string; walk: SiteWalk }[]> {
    const out: { roleId?: string; walk: SiteWalk }[] = [];
    const seen = new Set<string | undefined>();
    for (const e of (await this.index()).sort((a, b) => b.at - a.at)) {
      if (!e.done || e.planId === except || !sameSite(e, owner) || seen.has(e.roleId)) continue;
      const walk = await this.load(e.planId);
      if (!walk) continue;
      seen.add(e.roleId);
      out.push({ ...(e.roleId !== undefined && { roleId: e.roleId }), walk });
    }
    return out;
  }

  forget(planId: string): Promise<void> {
    return this.exclusive(async () => {
      await this.area.remove(keyOf(planId));
      await this.area.set({ [INDEX]: (await this.index()).filter((e) => e.planId !== planId) });
    });
  }
}
