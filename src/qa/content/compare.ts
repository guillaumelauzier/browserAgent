/**
 * Two audiences on one page (#353): where their recommendations agree, where
 * they pull in different directions, and which goal or objection causes it.
 */
import type { AudienceProfile, ContentMap, Driver, Evaluation, Recommendation } from './contract';
import { askOf } from './english';
import { fitOf, outline } from './evaluate';
import { evaluationProblems, proposalText } from './guard';

export interface Reviewed {
  readonly audience: AudienceProfile;
  readonly evaluation: Evaluation;
}

export interface ConflictSide {
  readonly audienceId: string;
  /** Not set when this audience is served by the page as it is. */
  readonly recommendationId?: string;
  readonly wants: string;
  readonly drivers: readonly Driver[];
}

export interface Conflict {
  readonly about: string;
  readonly why: string;
  readonly sides: readonly [ConflictSide, ConflictSide];
  readonly cites: readonly string[];
}

export interface Comparison {
  /** Recommendations both audiences lead to: the ID for each. They are the same for page-wide issues. */
  readonly agree: readonly { readonly a: string; readonly b: string }[];
  readonly conflicts: readonly Conflict[];
  /** Needed by one audience and no obstacle to the other. */
  readonly onlyA: readonly string[];
  readonly onlyB: readonly string[];
}

const same = (a: Recommendation, b: Recommendation) => a.id === b.id || (a.code === b.code && a.topic === b.topic && a.existing.evidenceId === b.existing.evidenceId && proposalText(a.proposal) === proposalText(b.proposal));

const ABOUT: Record<string, string> = { opening: 'What the opening section answers first', 'main-action': 'What the main action asks for' };

export function compareAudiences(map: ContentMap, a: Reviewed, b: Reviewed): Comparison {
  for (const r of [a, b]) {
    if (r.evaluation.audience.id !== r.audience.id) throw new Error('This review was made for another audience.');
    const problems = evaluationProblems(map, r.evaluation);
    if (problems.length) throw new Error(`The review was refused. ${problems.join(' ')}`);
  }
  const main = outline(map).main;
  const conflicts: Conflict[] = [];
  const agree: { a: string; b: string }[] = [];
  const settled = new Set<string>();
  const side = (r: Recommendation, who: Reviewed): ConflictSide => ({ audienceId: who.audience.id, recommendationId: r.id, wants: proposalText(r.proposal), drivers: r.drivers });

  for (const ra of a.evaluation.recommendations) {
    const rb = b.evaluation.recommendations.find((r) => same(ra, r));
    if (rb) {
      agree.push({ a: ra.id, b: rb.id });
      settled.add(ra.id).add(rb.id);
      continue;
    }
    const rival = ra.slot && b.evaluation.recommendations.find((r) => r.slot === ra.slot);
    if (!rival) continue;
    settled.add(ra.id).add(rival.id);
    conflicts.push({ about: ABOUT[ra.slot!] ?? 'The same place on the page', why: 'Both changes need the same place, and the two audiences need different things there.', sides: [side(ra, a), side(rival, b)], cites: [...new Set([...ra.cites, ...rival.cites])] });
  }

  // One audience wants to change what already suits the other.
  const contested = (who: Reviewed, other: Reviewed, flip: boolean) => {
    for (const r of who.evaluation.recommendations) {
      if (settled.has(r.id)) continue;
      let keeps: ConflictSide | undefined;
      let about = '';
      if (r.slot === 'main-action' && main && fitOf(other.audience.stage, askOf(main.quote)) === 'fits') {
        about = ABOUT['main-action']!;
        keeps = { audienceId: other.audience.id, wants: 'Keep the present main action.', drivers: [{ kind: 'stage', text: other.audience.stage }] };
      } else if (r.code === 'unfamiliar-wording') {
        const word = r.drivers[0]!.text;
        const used = other.audience.vocabulary.uses.find((w) => w.toLowerCase() === word.toLowerCase());
        about = 'Which word to use';
        if (used) keeps = { audienceId: other.audience.id, wants: 'Keep the present word.', drivers: [{ kind: 'vocabulary', text: used }] };
      }
      if (!keeps) continue;
      settled.add(r.id);
      conflicts.push({ about, why: 'The change helps one audience and removes what already suits the other.', sides: flip ? [keeps, side(r, who)] : [side(r, who), keeps], cites: r.cites });
    }
  };
  contested(a, b, false);
  contested(b, a, true);
  const rest = (e: Evaluation) => e.recommendations.filter((r) => !settled.has(r.id)).map((r) => r.id);
  return { agree, conflicts, onlyA: rest(a.evaluation), onlyB: rest(b.evaluation) };
}
