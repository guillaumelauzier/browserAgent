import type { CapabilityOverview, CapabilityReview, CapabilityRunView, GoalReading } from '../../capabilities/types';

/** Runs of a registered feature over an approved project run (#370). Settings are `unknown`: the background validates them. */
export type CapabilityRequest =
  | { type: 'capabilityOverview' }
  | { type: 'capabilityGoal'; text: string; projectId?: string }
  | { type: 'capabilityReview'; capability: string; projectId: string; environmentId: string; roleId?: string; startUrls: string[]; settings: unknown }
  /** Approves and starts exactly the plan with this digest. No tab for work on records. */
  | { type: 'capabilityStart'; planId: string; digest: string; tabId?: number }
  | { type: 'capabilityPause' | 'capabilityResume' | 'capabilityCancel'; planId: string };

export interface CapabilityResponseMap {
  capabilityOverview: CapabilityOverview;
  capabilityGoal: GoalReading;
  capabilityReview: CapabilityReview;
  capabilityStart: CapabilityRunView;
  capabilityPause: CapabilityRunView;
  capabilityResume: CapabilityRunView;
  capabilityCancel: CapabilityRunView;
}
