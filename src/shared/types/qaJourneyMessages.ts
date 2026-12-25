import type { JourneyReview, JourneyReviewInput, JourneySaved, JourneyState } from '../../qa/journeys/JourneyService';

/** Side-panel requests for user journeys (#349, #357). Only `qaJourneyStart` can open a page. */
export type QaJourneyRequest =
  | { type: 'qaJourneyState' }
  | { type: 'qaJourneySave'; projectId: string; json: string }
  | { type: 'qaJourneyRemove'; key: string }
  | { type: 'qaJourneyReview'; input: JourneyReviewInput }
  /** Approves and starts exactly the plan with this digest. */
  | { type: 'qaJourneyStart'; planId: string; digest: string; confirmChanges: boolean }
  | { type: 'qaJourneyCancel' };

export interface QaJourneyResponseMap {
  qaJourneyState: JourneyState;
  qaJourneySave: JourneySaved;
  qaJourneyRemove: null;
  qaJourneyReview: JourneyReview;
  qaJourneyStart: JourneyState;
  qaJourneyCancel: JourneyState;
}
