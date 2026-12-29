/**
 * Runs the saved journey (#349) of a finding again on a new build (#357).
 *
 * The definition must be the very one the finding names. Each attempt is a
 * whole journey in a tab and a project run (#344) of its own: the start page is
 * checked before the first step, the data is cleared, and the build is read
 * again at the end. Only a journey that reached its goal counts as passed, and
 * only the same step counts as the same failure.
 */
import { decideScope, resolvePage } from '../../projects/scope';
import type { ProjectProfile } from '../../projects/types';
import { AgentError } from '../../shared/types/results';
import { routeTemplate } from '../findings/text';
import { journeyNeeds, startOf, type JourneyService } from '../journeys/JourneyService';
import { journeyUserState, stepName, stepOfDialog } from '../journeys/observations';
import type { JourneyReport } from '../journeys/types';
import { addressOf, declared, Halt, PageGate, problemOf, resultOf, type PageGateDeps, type SeenPage } from './pageGate';
import { journeyTestVersion, sameBuild } from './pins';
import type { RetestProject } from './project';
import type { Problem, ReplayAttempt, ReplayItem, ReplayRequest, ReplayResult, ReplayReview } from './runner';

export interface JourneyReplayDeps extends PageGateDeps {
  journeys: Pick<JourneyService, 'find' | 'replay'>;
}

/** The step this result is about, or why the journey gave no answer about it. */
export function journeyVerdict(r: JourneyReport, step: string): { passed: boolean } | { problem: Problem } {
  const opener = stepOfDialog(step);
  if (opener !== undefined && !r.steps.some((s) => stepName(s) === step)) {
    // The journey itself can pass or end elsewhere; only the dialog counts.
    const { dialog } = r.steps.find((s) => stepName(s) === opener) ?? {};
    if (dialog) return { passed: dialog.focused };
    if (r.outcome === 'pass') return { problem: 'not-run' };
  }
  if (r.outcome === 'pass') return { passed: true };
  if (r.outcome === 'uncertain') return { problem: 'uncertain' };
  const { failed } = r;
  if (r.outcome === 'fail') return failed && stepName({ phase: failed.phase, id: failed.stepId }) === step ? { passed: false } : { problem: 'other-step' };
  const reason = r.metrics.abandonedAt?.reason;
  if (reason === 'refused') return { problem: 'refused' };
  if (reason === 'cancelled' || reason === 'interrupted') return { problem: 'interrupted' };
  return { problem: failed?.phase === 'preconditions' ? 'precondition' : 'not-read' };
}

export class JourneyReplay {
  private readonly gate: PageGate;
  constructor(private readonly d: JourneyReplayDeps) {
    this.gate = new PageGate(d);
  }

  async review(p: RetestProject, items: readonly ReplayItem[], byOwner: boolean): Promise<Pick<ReplayReview, 'refused'> & Required<Pick<ReplayReview, 'cost' | 'changes'>>> {
    const profiles = await this.d.profiles();
    const seen = await Promise.all(items.map(async (item) => {
      const found = await this.saved(profiles, p.origin, item);
      if (typeof found === 'string') return { refused: found, cost: { pages: 1, actions: 1 } };
      const { definition: def } = found.stored;
      const needs = journeyNeeds(def, 1);
      const changes = needs.actions.includes('mutate');
      const no = needs.actions.filter((a) => !found.environment.allow.includes(a));
      const start = decideScope(profiles, { url: startOf(def, found.address), action: 'navigate' });
      const refused = def.start.includes('{{runId}}')
        ? 'The start address of the journey is another one in every run.'
        : !start.ok
        ? `The project scope refuses this page. ${start.reason}`
        : no.length
          ? `The project does not allow what the journey does in ${found.environment.label}: ${no.join(', ')}.`
          : changes && def.resettable !== true
            ? 'The journey may change data and does not say that its teardown restores the start ("resettable"), so it is not repeated.'
            : changes && !byOwner
              ? 'The journey may change data on the site, so only you can start it.'
              : undefined;
      return { refused, cost: { pages: needs.pages, actions: needs.actionCount }, ...(changes && { changes: `${def.name}, version ${def.version}` }) };
    }));
    return { refused: seen.map((s) => s.refused), cost: seen.map((s) => s.cost), changes: seen.map((s) => s.changes) };
  }

  /** The definition a finding names, or why it cannot be run. */
  private async saved(profiles: readonly ProjectProfile[], origin: string, item: ReplayItem) {
    const j = item.journey!;
    const address = addressOf(origin, item.route);
    if (!address) return 'The report keeps only a pattern of the site address, not the address itself.';
    const page = resolvePage(profiles, address);
    if (!page.ok) return `The project scope refuses this page. ${page.reason}`;
    const stored = await this.d.journeys.find(page.project.id, j);
    if (!stored) return `Version ${j.version} of the journey "${j.id}" is not saved in the project "${page.project.config.name}".`;
    if (stored.digest !== j.digest) return `Version ${j.version} of the journey "${j.id}" is saved with other content than the finding names.`;
    return { stored, address, environment: page.environment };
  }

  async replay(request: ReplayRequest, signal: AbortSignal): Promise<ReplayResult> {
    const { item, origin, pins } = request;
    const attempts: ReplayAttempt[] = [];
    const seen: SeenPage[] = [];
    const result = (problem?: Problem) => resultOf(seen, attempts, problem);
    try {
      const found = await this.saved(await this.d.profiles(), origin, item);
      if (typeof found === 'string') return result('refused');
      const { stored: { key, digest, definition: def }, address, environment } = found;
      const start = routeTemplate(startOf(def, address));
      for (let i = 1; i <= request.attempts; i++) {
        await this.gate.allow(address, origin, 'navigate', signal);
        let entry: SeenPage | undefined;
        let problem: Problem | undefined;
        let after: string | undefined;
        const r = await this.d.journeys.replay({
          key, digest, environmentId: environment.id, baseUrl: address, mayChange: request.mayChange, signal,
          started: async (tabId) => {
            try {
              const { url, facts, profiles } = await this.gate.read(tabId, request, signal, start);
              entry = { address: url, build: facts.build, ran: { ...declared(profiles, url, pins, item.audienceLabel), locale: facts.locale, viewport: `${facts.viewport.width}x${facts.viewport.height}`, userState: journeyUserState(def), testVersion: journeyTestVersion({ ...item.journey!, digest }) } };
              seen.push(entry);
              // Another build says nothing about this one, so no step is taken.
              return !!facts.build && sameBuild(facts.build, pins.build);
            } catch (e) {
              problem = e instanceof Halt ? e.problem : 'not-read';
              return false;
            }
          },
          ended: async (tabId) => {
            after = await this.gate.read(tabId, request, signal).then((x) => x.facts.build, () => undefined);
          },
        });
        if (problem) return result(problem);
        if (signal.aborted) return result('interrupted');
        if (entry && !(entry.build && sameBuild(entry.build, pins.build))) return result();
        // The site may have been replaced by another version of itself during the journey.
        if (entry && after !== entry.build) entry.build = undefined;
        const v = journeyVerdict(r, item.journey!.step);
        if ('problem' in v) return result(v.problem);
        const last = r.steps.filter((s) => s.outcome !== 'untested').at(-1);
        attempts.push({
          passed: v.passed,
          // The last step only counts with what was seen after it began.
          actedAt: last?.attempts.at(-1)?.startedAt ?? r.startedAt,
          evidence: (last?.evidence ?? []).filter((e) => e.kind === 'page_state').map((e) => ({ ref: `journey-${r.runId}`, observedAt: e.observedAt })),
        });
        // Left-over data could make the next run look right.
        if (r.teardown.state !== 'done' && r.teardown.state !== 'not_needed') return result('not-cleared');
      }
      return result();
    } catch (e) {
      return result(e instanceof Halt ? e.problem : signal.aborted ? 'interrupted' : problemOf(e instanceof AgentError ? e.code : undefined));
    }
  }
}
