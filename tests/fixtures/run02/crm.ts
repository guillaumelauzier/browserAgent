/**
 * RUN-02 (#373) CRM inputs and expected results. Synthetic data only.
 *
 * `CONTACTS` is what goes in. `EXPECTED_SOURCE` and `EXPECTED_PROJECTS` were
 * written by hand from the acceptance text of #359, #360 and #373. They are
 * typed out in full on purpose: never derive them from `CONTACTS` or from
 * `src/crm`, or a wrong implementation would agree with itself.
 */

/** A confirmed missing value: the cell stays empty and turns grey. */
export const GREY = 'GREY' as const;
type Expected = string | typeof GREY;

export interface SyntheticContact {
  /** Row in the source worksheet. */
  row: number;
  professional: string;
  email?: string;
  phone?: string;
}

export const profileUrl = (row: number) => `https://www.linkedin.com/in/run02-example-${row}`;

export const CONTACTS: readonly SyntheticContact[] = [
  { row: 2, professional: 'Product designer', email: 'r02@example.test', phone: '+1 202 555 0102' },
  { row: 3, professional: 'Platform engineer', email: 'r03@example.test' },
  { row: 4, professional: 'Seed investor', phone: '+1 202 555 0104' },
  { row: 5, professional: 'Technical recruiter' },
  { row: 6, professional: 'Head of marketing', email: 'r06@example.test', phone: '+1 202 555 0106' },
  { row: 7, professional: 'Designer and engineer', email: 'r07@example.test' },
  { row: 8, professional: 'Designer turned investor', phone: '+1 202 555 0108' },
  { row: 9, professional: 'Retired teacher', email: 'r09@example.test', phone: '+1 202 555 0109' },
  { row: 10, professional: 'Marketing engineer' },
  { row: 11, professional: 'Recruiter for investor teams', email: 'r11@example.test', phone: '+1 202 555 0111' },
  { row: 12, professional: 'Lead designer', email: 'r12@example.test' },
  { row: 13, professional: 'Librarian', phone: '+1 202 555 0113' },
  { row: 14, professional: '', email: 'r14@example.test' },
  { row: 15, professional: 'Staff engineer', email: 'r15@example.test', phone: '+1 202 555 0115' },
  { row: 16, professional: 'Investor and marketing advisor' },
  { row: 17, professional: 'Senior recruiter', email: 'r17@example.test' },
  { row: 18, professional: 'Designer, engineer, investor, recruiter, marketing lead', phone: '+1 202 555 0118' },
];

/** Five fictional projects and the one keyword that qualifies a contact for each. */
export const PROJECTS = [
  { title: 'Atlas', keyword: 'designer' },
  { title: 'Beacon', keyword: 'engineer' },
  { title: 'Cedar', keyword: 'investor' },
  { title: 'Delta', keyword: 'recruiter' },
  { title: 'Ember', keyword: 'marketing' },
] as const;
export type ProjectTitle = (typeof PROJECTS)[number]['title'];

/** Assessments the owner recorded earlier. They win over the keyword, both ways. */
export const RECORDED: readonly { project: ProjectTitle; row: number; fit: string }[] = [
  { project: 'Atlas', row: 12, fit: 'Review' },
  { project: 'Beacon', row: 13, fit: 'Strong candidate' },
];

/** Source worksheet after the run: row, email cell, phone cell. */
export const EXPECTED_SOURCE: readonly (readonly [number, Expected, Expected])[] = [
  [2, 'r02@example.test', '+1 202 555 0102'],
  [3, 'r03@example.test', GREY],
  [4, GREY, '+1 202 555 0104'],
  [5, GREY, GREY],
  [6, 'r06@example.test', '+1 202 555 0106'],
  [7, 'r07@example.test', GREY],
  [8, GREY, '+1 202 555 0108'],
  [9, 'r09@example.test', '+1 202 555 0109'],
  [10, GREY, GREY],
  [11, 'r11@example.test', '+1 202 555 0111'],
  [12, 'r12@example.test', GREY],
  [13, GREY, '+1 202 555 0113'],
  [14, 'r14@example.test', GREY],
  [15, 'r15@example.test', '+1 202 555 0115'],
  [16, GREY, GREY],
  [17, 'r17@example.test', GREY],
  [18, GREY, '+1 202 555 0118'],
];

/** Rows whose profile page says it does not exist. The owner has recorded only row 9 as unavailable. */
export const MISSING_PROFILES = { confirmed: 9, unconfirmed: 14 } as const;

/** Rows that end differently when those two profiles are missing: row, email cell, phone cell, status cell, status colour. */
export const EXPECTED_MISSING: readonly (readonly [number, string, string, string, 'RED' | ''])[] = [
  [9, '', '', 'Profile unavailable (confirmed)', 'RED'],
  [14, '', '', '', ''],
];

/**
 * Each project worksheet after the run, in row order below its header:
 * source row, ICP fit, email cell, phone cell. An empty string is an
 * untouched cell. Rows 9 and 14 belong to no project; row 12 is on hold.
 */
export const EXPECTED_PROJECTS: Record<ProjectTitle, readonly (readonly [number, string, Expected, Expected])[]> = {
  Atlas: [
    [12, 'Review', '', ''],
    [2, 'Strong candidate', 'r02@example.test', '+1 202 555 0102'],
    [7, 'Strong candidate', 'r07@example.test', GREY],
    [8, 'Strong candidate', GREY, '+1 202 555 0108'],
    [18, 'Strong candidate', GREY, '+1 202 555 0118'],
  ],
  Beacon: [
    [13, 'Strong candidate', GREY, '+1 202 555 0113'],
    [3, 'Strong candidate', 'r03@example.test', GREY],
    [7, 'Strong candidate', 'r07@example.test', GREY],
    [10, 'Strong candidate', GREY, GREY],
    [15, 'Strong candidate', 'r15@example.test', '+1 202 555 0115'],
    [18, 'Strong candidate', GREY, '+1 202 555 0118'],
  ],
  Cedar: [
    [4, 'Strong candidate', GREY, '+1 202 555 0104'],
    [8, 'Strong candidate', GREY, '+1 202 555 0108'],
    [11, 'Strong candidate', 'r11@example.test', '+1 202 555 0111'],
    [16, 'Strong candidate', GREY, GREY],
    [18, 'Strong candidate', GREY, '+1 202 555 0118'],
  ],
  Delta: [
    [5, 'Strong candidate', GREY, GREY],
    [11, 'Strong candidate', 'r11@example.test', '+1 202 555 0111'],
    [17, 'Strong candidate', 'r17@example.test', GREY],
    [18, 'Strong candidate', GREY, '+1 202 555 0118'],
  ],
  Ember: [
    [6, 'Strong candidate', 'r06@example.test', '+1 202 555 0106'],
    [10, 'Strong candidate', GREY, GREY],
    [16, 'Strong candidate', GREY, GREY],
    [18, 'Strong candidate', GREY, '+1 202 555 0118'],
  ],
};

/** Personal values found in `text`. An audience report or audit trail must give an empty list. */
export function personalDataIn(text: string): string[] {
  const values = CONTACTS.flatMap((c) => [c.email, c.phone, `run02-example-${c.row}`]).filter((v): v is string => !!v);
  return values.filter((v) => new RegExp(`${v.replace(/[+.]/g, '\\$&')}(?!\\d)`).test(text));
}
