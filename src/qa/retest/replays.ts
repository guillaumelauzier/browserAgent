/** Gives each check of a retest (#357) to what can repeat it: a saved journey, or the runtime checks. */
import type { JourneyReplay } from './journeyReplay';
import type { RetestProject } from './project';
import type { ReplayItem, ReplayRequest, ReplayResult, ReplayReview, ReplayRunner, ReplayTarget } from './runner';
import type { RuntimeReplay } from './runtimeReplay';

export class Replays implements ReplayRunner {
  constructor(private readonly runtime: RuntimeReplay, private readonly journeys: Pick<JourneyReplay, 'review' | 'replay'>) {}

  /** The runtime checks also know the limits of the project and whether the site can be read. */
  async review(p: RetestProject, items: readonly ReplayItem[], byOwner: boolean): Promise<ReplayReview> {
    const [own, r] = await Promise.all([this.journeys.review(p, items.filter((i) => i.journey), byOwner), this.runtime.review(p, items.filter((i) => !i.journey))]);
    let j = 0;
    let n = 0;
    const each = items.map((i) => (i.journey ? { refused: own.refused[j], cost: own.cost[j]!, changes: own.changes[j++] } : { refused: r.refused[n++], cost: { pages: 1, actions: 1 }, changes: undefined }));
    return { ...r, refused: each.map((e) => e.refused), cost: each.map((e) => e.cost), changes: each.map((e) => e.changes) };
  }
  busy(): string | undefined {
    return this.runtime.busy();
  }
  readBuild(target: ReplayTarget, signal: AbortSignal): Promise<string | undefined> {
    return this.runtime.readBuild(target, signal);
  }
  replay(request: ReplayRequest, signal: AbortSignal): Promise<ReplayResult> {
    return (request.item.journey ? this.journeys : this.runtime).replay(request, signal);
  }
}
