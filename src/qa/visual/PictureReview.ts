/**
 * What the owner sees of the visual check pictures (#350): the new ones that
 * wait for a decision next to the approved one, and the approved ones. A run
 * only adds pictures; approving, discarding and deleting happen here, on a
 * click of the owner.
 */
import { AgentError } from '../../shared/types/results';
import { keyId, type Baseline, type PictureRepository, type StoredShot } from './baselines';
import type { BaselineKey } from './types';

/** A deployment of a project in a picture's key. The project is a random name, so a site moved to another project starts anew. */
export const pictureEnvironment = (projectKey: string, environmentId: string): string => `${projectKey}/${environmentId}`;
const projectOf = (environment: string): string => environment.split('/')[0]!;

export interface PictureFacts {
  id: string;
  digest: string;
  project: string;
  environment: string;
  page: string;
  version: string;
  state: string;
  /** Window size and the other settings the picture is tied to. */
  setting: string;
  at: number;
}

export interface PictureList {
  /** Newest per page and setting. One that equals the approved picture needs no decision and is left out. */
  waiting: PictureFacts[];
  approved: PictureFacts[];
}

export interface PictureView {
  picture: PictureFacts;
  image: string;
  /** Why areas are black. */
  hidden: string[];
  /** Digest an approval would replace. Null: this version has no approved picture for this setting. */
  replaces: string | null;
  /** The picture to compare with: the approved one of this version, else the latest approved one of another version. */
  reference?: { version: string; image: string; at: number };
}

export interface PictureReviewDeps {
  repo: PictureRepository;
  /** Names of the projects that exist, by their random key. */
  projects(): Promise<ReadonlyMap<string, { name: string; environments: ReadonlyMap<string, string> }>>;
  now?: () => number;
}

const notFound = () => new AgentError('NOT_FOUND', 'This picture is no longer stored. Run the check again.', false);
const settingOf = (k: BaselineKey) => [`${k.width} × ${k.height} px`, k.dpr !== 1 && `${k.dpr}× pixels`, `${k.colorScheme} colours`, k.reducedMotion && 'reduced motion', k.locale && `language ${k.locale}`, k.browser].filter(Boolean).join(', ');
/** The same page in the same setting, whatever the version. */
const apartFromVersion = (k: BaselineKey) => keyId({ ...k, revision: '' });

export class PictureReview {
  private readonly now: () => number;

  constructor(private readonly d: PictureReviewDeps) {
    this.now = d.now ?? Date.now;
  }

  async list(): Promise<PictureList> {
    await this.d.repo.prune(this.now());
    const [names, all] = await Promise.all([this.d.projects(), this.d.repo.all()]);
    const facts = (s: StoredShot, at: number): PictureFacts => {
      const project = names.get(projectOf(s.key.environment));
      const environmentId = s.key.environment.slice(projectOf(s.key.environment).length + 1);
      return { id: s.id, digest: s.digest, project: project?.name ?? 'Deleted project', environment: project?.environments.get(environmentId) ?? environmentId, page: s.key.page, version: s.key.revision, state: s.key.state, setting: settingOf(s.key), at };
    };
    const approved = new Map(all.baselines.map((b) => [b.id, b.digest]));
    const newest = new Map<string, StoredShot>();
    for (const c of [...all.candidates].sort((a, b) => a.capturedAt - b.capturedAt)) newest.set(c.id, c);
    return {
      waiting: [...newest.values()].filter((c) => approved.get(c.id) !== c.digest).sort((a, b) => b.capturedAt - a.capturedAt).map((c) => facts(c, c.capturedAt)),
      approved: [...all.baselines].sort((a, b) => b.approvedAt - a.approvedAt).map((b) => facts(b, b.approvedAt)),
    };
  }

  async show(id: string, digest: string): Promise<PictureView> {
    const [list, { baselines, candidates }] = await Promise.all([this.list(), this.d.repo.all()]);
    const same = (s: StoredShot) => s.id === id && s.digest === digest;
    const own = baselines.find((b) => b.id === id);
    const waiting = list.waiting.find((f) => f.id === id && f.digest === digest);
    const shot = waiting ? candidates.find(same) : own && same(own) ? own : undefined;
    const picture = waiting ?? list.approved.find((f) => f.id === id && f.digest === digest);
    if (!shot || !picture) throw notFound();
    const other = (): Baseline | undefined => baselines.filter((b) => apartFromVersion(b.key) === apartFromVersion(shot.key)).sort((a, b) => b.approvedAt - a.approvedAt)[0];
    const reference = waiting && (own ?? other());
    return {
      picture, image: shot.image, hidden: [...new Set(shot.masks.map((m) => m.reason))], replaces: own?.digest ?? null,
      ...(reference && { reference: { version: reference.key.revision, image: reference.image, at: reference.approvedAt } }),
    };
  }

  /** Approves exactly the picture that was shown, in place of exactly the one that was shown as replaced. Returns how many old ones had to go. */
  async approve(id: string, digest: string, replaces: string | null): Promise<{ removed: number }> {
    const shot = (await this.d.repo.all()).candidates.find((c) => c.id === id && c.digest === digest);
    if (!shot) throw notFound();
    const r = await this.d.repo.approve({ key: shot.key, oldDigest: replaces, newDigest: digest }, this.now());
    if (!r.ok) throw new AgentError(r.code === 'BASELINE_CHANGED' ? 'APPROVAL_STALE' : 'NOT_FOUND', r.reason, false);
    return { removed: r.evicted.length };
  }

  /** Deletes the picture that waits, and older ones of the same page and setting: they would come back otherwise. */
  discard(id: string): Promise<void> {
    return this.d.repo.discard(id);
  }

  /** Deletes an approved picture. */
  remove(id: string): Promise<void> {
    return this.d.repo.remove(id);
  }

  clear(): Promise<void> {
    return this.d.repo.clear();
  }

  /** Deletes the pictures of these projects. */
  async forget(projectKeys: readonly string[]): Promise<void> {
    await this.d.repo.forget((k) => projectKeys.includes(projectOf(k.environment)));
  }
}
