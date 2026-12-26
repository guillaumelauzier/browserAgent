import type { JourneyService } from '../qa/journeys/JourneyService';
import type { UiRequest } from '../shared/types/messages';
import type { QaJourneyRequest, QaJourneyResponseMap } from '../shared/types/qaJourneyMessages';
import { AgentError } from '../shared/types/results';

export const isQaJourneyRequest = (req: UiRequest): req is QaJourneyRequest => req.type.startsWith('qaJourney');

function text(v: unknown, name: string, max = 500): string {
  if (typeof v !== 'string' || !v || v.length > max) throw new AgentError('INVALID_ACTION', `${name} is missing or not valid.`, false);
  return v;
}

/** User journeys (#349). Checks shapes only; the rules live in JourneyService and ProjectService. */
export async function routeQaJourney(req: QaJourneyRequest, s: JourneyService): Promise<QaJourneyResponseMap[QaJourneyRequest['type']]> {
  switch (req.type) {
    case 'qaJourneyState':
      return s.state();
    case 'qaJourneySave':
      return s.save(text(req.projectId, 'projectId'), text(req.json, 'The journey', Infinity));
    case 'qaJourneyRemove':
      await s.remove(text(req.key, 'key'));
      return null;
    case 'qaJourneyReview':
      return s.review({ key: text(req.input?.key, 'key'), environmentId: text(req.input.environmentId, 'environmentId'), baseUrl: text(req.input.baseUrl, 'The address of the site', 2_000) });
    case 'qaJourneyStart':
      return s.start({ planId: text(req.planId, 'planId'), digest: text(req.digest, 'digest') }, req.confirmChanges === true);
    case 'qaJourneyCancel':
      return s.cancel();
  }
}
