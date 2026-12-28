/** Widths, languages and sites of the second set. */
export const QA_WIDTHS = [320, 390, 768, 1024, 1440];
export const QA_LOCALES = ['en', 'fr'];

/**
 * @typedef {{ id: string, name: string, kind: string, revisions: string[], pages: string[],
 *   role: 'anonymous' | 'member', journey: string, writes: string[] }} QaSite
 */

/** @type {QaSite[]} */
export const QA_SITES = [
  {
    id: 'vet', name: 'Willowmere Vets', kind: 'veterinary clinic', revisions: ['7k2', 'm4d'],
    pages: ['', 'services', 'booking', 'contact'], role: 'anonymous',
    journey: 'Look up a treatment and book an appointment for a pet.', writes: ['appointment', 'message'],
  },
  {
    id: 'tools', name: 'Nutbrook Tool Library', kind: 'tool lending library', revisions: ['q9x', '3fb'],
    pages: ['', 'catalogue', 'tool', 'loans'], role: 'member',
    journey: 'Find a tool in the catalogue, reserve it and see it under my loans.', writes: ['reserve', 'return'],
  },
  {
    id: 'recipes', name: 'Quince & Kettle', kind: 'recipe collection', revisions: ['h50', 'c8r'],
    pages: ['', 'recipe', 'planner', 'newsletter'], role: 'anonymous',
    journey: 'Find a recipe, adapt it to the number of guests and save a meal plan for the week.', writes: ['subscribe'],
  },
  {
    id: 'trains', name: 'Vallorne Valley Railway', kind: 'local railway with timetable and tickets', revisions: ['2wn', 'z6e'],
    pages: ['', 'timetable', 'tickets', 'status', 'conditions'], role: 'anonymous',
    journey: 'Find a train in the timetable and order tickets for it.', writes: ['order'],
  },
  {
    id: 'school', name: 'Lindenrow Evening School', kind: 'adult education school', revisions: ['v1t', '8pj'],
    pages: ['', 'courses', 'enrol', 'account'], role: 'member',
    journey: 'Find an evening course, enrol in it and see it in my courses.', writes: ['enrol', 'cancel'],
  },
];
