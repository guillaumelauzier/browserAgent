// Which set of sites is certified (#371): 1 is the first one (#340), 2 the one whose problems the developers had not seen.
// Chosen by CERTIFY_QA_SET. Names the key's folder only; nothing here opens it.
const SETS = {
  1: { sites: 'qa-sites', truth: 'qa-truth', journeys: 'journeys.json', settings: 'audit-settings.json' },
  2: { sites: 'qa-sites-2', truth: 'qa-truth-2', journeys: 'journeys-2.json', settings: 'audit-settings-2.json' },
  3: { sites: 'qa-sites-3', truth: 'qa-truth-3', journeys: 'journeys-3.json', settings: 'audit-settings-3.json' },
};
/** @type {{ sites: string, truth: string, journeys: string, settings: string } | undefined} */
const chosen = SETS[/** @type {1 | 2 | 3} */ (Number(process.env.CERTIFY_QA_SET ?? 1))];
if (!chosen) throw new Error(`CERTIFY_QA_SET must be ${Object.keys(SETS).join(' or ')}.`);
export const SET = chosen;

/**
 * `name`: what the site calls itself on every page. `writes`: the POST endpoints that change its data.
 * @typedef {{ id: string, name: string, kind: string, revisions: string[], pages: string[], role: string, journey: string, writes: string[] }} Site
 */
/** @type {{ QA_SITES: Site[], QA_LOCALES: string[] }} */
export const { QA_SITES, QA_LOCALES } = await import(`../${SET.sites}/catalog.mjs`);
/** @type {{ startQaSites: (port?: number) => Promise<{ origin: string, close: () => Promise<unknown> }> }} */
export const { startQaSites } = await import(`../${SET.sites}/server.mjs`);
