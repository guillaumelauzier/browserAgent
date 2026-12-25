/**
 * RUN-02 (#373) marketing cohort and expected plan. Synthetic data only.
 * The expected numbers were worked out by hand from the group sizes below and
 * the rules of #361 (groups under 10 are hidden; 30 judged contacts are needed).
 */
import type { ProjectTitle } from './crm';

/** Contacts per role, and how many of them are a strong fit for Atlas and for Beacon. */
export const COHORT = [
  { role: 'Designer', count: 20, strong: { Atlas: 18, Beacon: 2 } },
  { role: 'Engineer', count: 20, strong: { Atlas: 4, Beacon: 17 } },
  { role: 'Teacher', count: 10, strong: { Atlas: 0, Beacon: 0 } },
  { role: 'Librarian', count: 3, strong: { Atlas: 0, Beacon: 0 } },
  /** Someone typed an address where a role belongs. */
  { role: 'r02@example.test', count: 1, strong: { Atlas: 0, Beacon: 0 } },
] as const;
/** The other three projects have only this many reviewed contacts each. */
export const SPARSE = 8;

/**
 * Atlas: 22 of 54 are strong (41 %, shown as 40). Designers: 18 of 20 (90 %), at least 70 % by the 95 % Wilson interval.
 * Beacon: 19 of 54 (35 %). Engineers: 17 of 20 (85 %), at least 64 %.
 * Librarians are too few to show. Showing all other groups would give their
 * number away, so the smallest of those, teachers, is hidden as well: 13 hidden.
 */
export const EXPECTED_PLAN: Partial<Record<ProjectTitle, { sample: number; shown: number; hidden: number }>> = {
  Atlas: { sample: 54, shown: 2, hidden: 13 },
  Beacon: { sample: 54, shown: 2, hidden: 13 },
};
export const EXPECTED_TESTS = [
  { projectId: 'Atlas', role: 'Designer', sample: 20, strongShare: 90, overallShare: 40, lowerBound: 70 },
  { projectId: 'Beacon', role: 'Engineer', sample: 20, strongShare: 85, overallShare: 35, lowerBound: 64 },
] as const;
