/**
 * One finished test run (#355): the findings snapshot and the facts of the
 * run. It never changes. Every report format is rendered from this object.
 */
import type { FindingSnapshot } from '../findings/group';
import { isRedacted, type RedactionResult } from '../findings/redact';
import { redactText, routeTemplate, valueMask } from '../findings/text';
import { AREAS, OUTCOMES, type CoverageItem, type RawRunFacts } from './contract';
import { attempt, isRunId, isSealed, oneOf, refuse, required, seal, time } from './guard';

export type RunFacts = Readonly<Omit<RawRunFacts, 'privateValues'>>;

export interface QaRun {
  readonly facts: RunFacts;
  readonly snapshot: FindingSnapshot;
  /** Records lost when the run was read back, because they no longer passed the redaction check. */
  readonly leftOut: number;
}

const MAX_COVERAGE = 2000;

export function createRun(raw: RawRunFacts, snapshot: FindingSnapshot, leftOut = 0): RedactionResult<QaRun> {
  return attempt(() => {
    if (!isRedacted(snapshot)) refuse('The findings did not come from the redaction step.');
    if (!isRunId(raw.id)) refuse('The run ID is not a plain identifier.');
    if (raw.coverage.length > MAX_COVERAGE) refuse(`The plan has more than ${MAX_COVERAGE} items.`);
    const mask = valueMask(raw.privateValues ?? [], true);
    const status = oneOf(raw.status, ['completed', 'partial'] as const, 'run status');
    const startedAt = time(raw.startedAt, 'start time');
    const endedAt = raw.endedAt === undefined ? undefined : time(raw.endedAt, 'end time');
    if (endedAt === undefined && status === 'completed') refuse('A completed run needs an end time.');
    if (endedAt !== undefined && endedAt < startedAt) refuse('The run ends before it starts.');
    const facts: RunFacts = {
      id: raw.id,
      startedAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
      status,
      coverage: raw.coverage.map((c): CoverageItem => {
        const area = oneOf(c.area, AREAS, 'planned area');
        const outcome = oneOf(c.outcome, OUTCOMES, 'planned item outcome');
        const reason = c.reason === undefined ? '' : redactText(c.reason, 1000, mask);
        if (outcome === 'blocked' || outcome === 'unsupported') required(reason, `reason for a ${outcome} item`);
        return { area, name: required(area === 'route' ? routeTemplate(c.name, mask) : redactText(c.name, 200, mask), 'name of a planned item'), outcome, ...(reason ? { reason } : {}) };
      }),
    };
    if (!Number.isSafeInteger(leftOut) || leftOut < 0) refuse('The number of left out records is not a whole number.');
    return seal({ facts, snapshot, leftOut });
  });
}

export const isRun = (run: QaRun): boolean => isSealed(run);
