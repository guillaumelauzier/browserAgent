import { frame } from './base.mjs';
import vet from './vet.mjs';
import tools from './tools.mjs';
import recipes from './recipes.mjs';
import trains from './trains.mjs';
import school from './school.mjs';

/** @type {Record<string, any>} */
export const SITES = { vet, tools, recipes, trains, school };
/** @type {Record<string, string>} */
const VARIANT = { vet: 'm4d', tools: 'q9x', recipes: 'h50', trains: 'z6e', school: '8pj' };
/** @param {string} site @param {string} rev */
export const variant = (site, rev) => VARIANT[site] === rev;

/** A page as HTML, or null if there is no such page. @param {any} c */
export function renderPage(c) {
  const site = SITES[c.site];
  const make = Object.hasOwn(site.pages, c.page) ? site.pages[c.page] : null;
  const p = make?.(c);
  return p ? frame(c, site, p) : null;
}

/** @param {any} c @param {any} p */
export const renderContent = (c, p) => frame(c, SITES[c.site], p);

/** @param {any} c */
export function renderMissing(c) {
  const { L, base, loc } = c;
  return frame(c, SITES[c.site], {
    self: '', title: L('Page not found', 'Page introuvable'),
    main: `<p>${L('There is nothing at this address.', 'Il n’y a rien à cette adresse.')} <a href="${base}/${loc}/">${L('Go to the home page', 'Aller à la page d’accueil')}</a></p>`,
  });
}
