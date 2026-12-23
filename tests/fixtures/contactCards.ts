/**
 * Synthetic profile pages with a Contact info dialog (#359). Fictional people,
 * example.test addresses. The markup and labels are made up for these tests
 * and were not copied from, or checked against, a live site.
 */
import type { ProfileRead } from '../../src/crm/selectedReview';

export type CardLanguage = 'en' | 'fr' | 'de';

const WORDS = {
  en: { title: 'Contact info', about: 'About', profile: 'Your Profile', email: 'Email', phone: 'Phone', type: 'Mobile', site: 'Website', footer: 'Connected since', date: 'Jan 1, 2020', missing: 'This page doesn’t exist' },
  fr: { title: 'Coordonnées', about: 'Infos', profile: 'Votre profil', email: 'E-mail', phone: 'Téléphone', type: 'Portable', site: 'Site web', footer: 'En relation depuis', date: '1 janv. 2020', missing: 'Cette page n’existe pas' },
  de: { title: 'Kontaktinfo', about: 'Info', profile: 'Ihr Profil', email: 'E-Mail', phone: 'Telefon', type: 'Mobil', site: 'Website', footer: 'Vernetzt seit', date: '1. Jan. 2020', missing: 'Diese Seite existiert nicht' },
};

export interface CardOptions {
  language?: CardLanguage;
  email?: string;
  phone?: string;
  /** Profile the dialog links to (default: the page's own). */
  dialogUrl?: string;
  /** Replaces the sections between the profile link and the footer. */
  sections?: string;
  footer?: string;
  title?: string;
  /** The Contact info link appears this long after the page. */
  linkAfterMs?: number;
  /** The dialog opens busy and is filled this long after the click. */
  fillAfterMs?: number;
}

export function cardPage(url: string, o: CardOptions = {}): string {
  const w = WORDS[o.language ?? 'en'];
  const title = o.title ?? w.title;
  const card = `<h3>${w.profile}</h3><a href="${o.dialogUrl ?? url}/">example.test</a>${o.sections ?? `
    ${o.email ? `<h3>${w.email}</h3><p><a href="mailto:${o.email}">${o.email}</a></p>` : ''}
    ${o.phone ? `<h3>${w.phone}</h3><p>${o.phone} (${w.type})</p>` : ''}
    <h3>${w.site}</h3><p>portfolio.example.test</p>`}${o.footer ?? `<h3>${w.footer}</h3><p>${w.date}</p>`}`;
  const open = `event.preventDefault(); const d = document.querySelector('dialog'); d.setAttribute('open', '');` +
    (o.fillAfterMs ? `setTimeout(() => { d.querySelector('div').innerHTML = document.querySelector('template').innerHTML; }, ${o.fillAfterMs});` : '');
  const link = `<a href="${url}/overlay/contact-info/" onclick="${open}">${title}</a>`;
  return `<!doctype html><main><section><h1>Example</h1><p>Designer</p><span id="slot">${o.linkAfterMs ? '' : link}</span></section>
    <section><h2>${w.about}</h2><p>Stage designer</p></section></main>
    <dialog><h2>${title}</h2><div>${o.fillAfterMs ? '<p aria-busy="true">…</p>' : card}</div></dialog><template>${card}</template>
    ${o.linkAfterMs ? `<template id="late">${link}</template><script>setTimeout(() => { document.querySelector('#slot').innerHTML = document.querySelector('#late').innerHTML; }, ${o.linkAfterMs});</script>` : ''}`;
}

export const missingPage = (language: CardLanguage = 'en') => `<!doctype html><main><h1>${WORDS[language].missing}</h1><p>example.test</p></main>`;
export const challengePage = () => '<!doctype html><main><form action="/checkpoint/verify"><button>Continue</button></form></main>';
export const loginPage = () => '<!doctype html><main><form><input name="user"><input type="password"></form></main>';

export const matrixUrl = (i: number) => 'https://www.linkedin.com/in/matrix-example-' + i;
const phone = (i: number) => '+1 202 555 01' + String(i).padStart(2, '0');
const mail = (i: number) => 'm' + i + '@example.test';

/** The 17 profiles of #359, by index. What each must lead to is written out separately in the tests. */
export const MATRIX_PAGES: string[] = [
  cardPage(matrixUrl(0), { email: mail(0), phone: phone(0) }),
  cardPage(matrixUrl(1), { email: mail(1) }),
  cardPage(matrixUrl(2), { phone: phone(2) }),
  cardPage(matrixUrl(3)),
  cardPage(matrixUrl(4), { language: 'fr', email: mail(4), phone: phone(4), linkAfterMs: 400 }),
  cardPage(matrixUrl(5), { language: 'fr', email: mail(5) }),
  cardPage(matrixUrl(6), { language: 'fr' }),
  cardPage(matrixUrl(7), { language: 'de', email: mail(7), phone: phone(7) }),
  cardPage(matrixUrl(8), { language: 'de', phone: phone(8) }),
  cardPage(matrixUrl(9), { language: 'de', fillAfterMs: 400 }),
  cardPage(matrixUrl(10)),
  cardPage(matrixUrl(11), { language: 'de' }),
  missingPage('en'),
  missingPage('fr'),
  cardPage(matrixUrl(14), { email: mail(14), dialogUrl: matrixUrl(0) }),
  challengePage(),
  loginPage(),
];

/** Reader result per matrix profile, written by hand: status or reason, email, phone. */
export const MATRIX_READS: [string, string?, string?][] = [
  ['complete', 'm0@example.test', '+1 202 555 0100'],
  ['complete', 'm1@example.test', 'absent'],
  ['complete', 'absent', '+1 202 555 0102'],
  ['complete', 'absent', 'absent'],
  ['complete', 'm4@example.test', '+1 202 555 0104'],
  ['complete', 'm5@example.test', 'absent'],
  ['complete', 'absent', 'absent'],
  ['complete', 'm7@example.test', '+1 202 555 0107'],
  ['complete', 'absent', '+1 202 555 0108'],
  ['complete', 'absent', 'absent'],
  ['complete', 'absent', 'absent'],
  ['complete', 'absent', 'absent'],
  ['not_found'],
  ['not_found'],
  ['wrong_profile'],
  ['challenge'],
  ['login_wall'],
];

/** One line per read, in the shape of `MATRIX_READS`. */
export function summary(r: ProfileRead): string[] {
  if (r.status === 'inconclusive') return [r.reason];
  if (r.status === 'not_found') return ['not_found'];
  return ['complete', ...[r.email, r.phone].map(f => f.value ?? f.outcome)];
}
