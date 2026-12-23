/** One opt-in CRM operation. No model tools, generic script, supplied selectors or existing tabs. */
import { normalizeProfileUrl } from '../crm/profileUrl';
import type { FieldOutcome, FieldRead, ProfileInconclusive, ProfileRead, ReadReason } from '../crm/selectedReview';
import type { TabsPort } from './tabs/TabManager';

// The disposable test build can only visit the local synthetic cards.
// Do not depend on interception of the first navigation of an extension-created tab.
const fixture = import.meta.env?.MODE === 'e2e';
const port = fixture ? import.meta.env.VITE_BIA_E2E_FIXTURE_PORT ?? '4173' : '4173';
if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('Invalid synthetic fixture port');
const E2E_ORIGIN = 'http://127.0.0.1:' + port;
export const PROFILE_ORIGIN = fixture ? 'http://127.0.0.1/*' : 'https://www.linkedin.com/*';

/** Words of one interface language, normalized like `norm` below (NFC, straight apostrophes, lower case). */
export interface DialogLabels {
  /** Contact info link and dialog title. */
  title: string[];
  email: string[];
  phone: string[];
  /** Last section of a complete card. */
  footer: string[];
  /** Other sections that say nothing about email or phone. */
  other: string[];
  /** Word in the heading above the profile link. */
  profile: string;
  phoneTypes: string[];
  /** Beginnings of a line that suggest the field exists under a label this table does not know. */
  emailHints: string[];
  phoneHints: string[];
  restricted: string[];
  errors: string[];
  notFound: string[];
  /** Professional sections used for project rules. */
  sections: string[];
}

/**
 * The only supported interface languages: English, French, German. The words
 * come from synthetic fixtures and were not checked on the live site. A card
 * using anything else is inconclusive, never "no contact info".
 */
export const DIALOG_LABELS: DialogLabels[] = [
  {
    title: ['contact info'], email: ['email'], phone: ['phone'], footer: ['connected since'],
    other: ['website', 'websites', 'address', 'birthday', 'twitter', 'im'], profile: 'profile',
    phoneTypes: ['mobile', 'work', 'home', 'main', 'other'],
    emailHints: ['email', 'e-mail', 'mail'], phoneHints: ['phone', 'mobile', 'telephone', 'cell'],
    restricted: ['only visible to', 'not visible to you', 'not shared with you'],
    errors: ['something went wrong', 'temporarily unavailable', 'try again', 'limit reached', 'unable to load'],
    notFound: ['page not found', "this page doesn't exist", 'profile not found'],
    sections: ['about', 'experience', 'featured', 'services', 'projects', 'skills', 'publications', 'licenses & certifications', 'education'],
  },
  {
    title: ['coordonnées'], email: ['e-mail'], phone: ['téléphone'], footer: ['en relation depuis'],
    other: ['site web', 'sites web', 'adresse', 'anniversaire', 'twitter', 'messagerie instantanée'], profile: 'profil',
    phoneTypes: ['mobile', 'portable', 'travail', 'domicile', 'principal', 'autre'],
    emailHints: ['courriel', 'adresse e-mail'], phoneHints: ['téléphone', 'portable', 'tél'],
    restricted: ['visible uniquement par', 'non visible pour vous', 'non partagé avec vous'],
    errors: ["une erreur s'est produite", 'temporairement indisponible', 'réessayer', 'réessayez', 'limite atteinte', 'impossible de charger'],
    notFound: ['page introuvable', "cette page n'existe pas", 'profil introuvable'],
    sections: ['infos', 'expérience', 'sélection', 'services', 'projets', 'compétences', 'publications', 'licences et certifications', 'formation'],
  },
  {
    title: ['kontaktinfo'], email: ['e-mail'], phone: ['telefon'], footer: ['vernetzt seit'],
    other: ['website', 'websites', 'adresse', 'geburtstag', 'twitter', 'im'], profile: 'profil',
    phoneTypes: ['mobil', 'geschäftlich', 'privat', 'zentrale', 'sonstige'],
    emailHints: ['mailadresse'], phoneHints: ['telefon', 'handy', 'mobil', 'festnetz'],
    restricted: ['nur sichtbar für', 'für sie nicht sichtbar', 'nicht mit ihnen geteilt'],
    errors: ['etwas ist schiefgelaufen', 'vorübergehend nicht verfügbar', 'erneut versuchen', 'versuchen sie es erneut', 'limit erreicht', 'konnte nicht geladen werden'],
    notFound: ['seite nicht gefunden', 'diese seite existiert nicht', 'profil nicht gefunden'],
    sections: ['info', 'berufserfahrung', 'im fokus', 'services', 'projekte', 'kenntnisse', 'veröffentlichungen', 'bescheinigungen und zertifikate', 'ausbildung'],
  },
];

export interface DialogRequest {
  slug: string;
  labels: DialogLabels[];
  fixtureOrigin?: string;
}

// Serialized by Chrome into the top frame's isolated world. Keep all helpers local.
export async function readContactDialog({ slug, labels, fixtureOrigin }: DialogRequest): Promise<ProfileRead> {
  const DEADLINE_MS = 9_000;
  // A card counts as complete only after its content stayed the same for this long.
  const SETTLE_MS = 150;
  // Mutations wake the reader at once. The tick covers changes they do not report, such as a late stylesheet.
  const TICK_MS = 150;

  type Look = { now?: ProfileRead; settled?: ProfileRead; signature?: string; pending?: ProfileInconclusive };
  const stop = (reason: ReadReason, email?: FieldOutcome, phone?: FieldOutcome): ProfileInconclusive =>
    ({ status: 'inconclusive', reason, ...(email && { email }), ...(phone && { phone }) });
  const matches = (href: string, overlay = false) => {
    try {
      const u = new URL(href);
      const path = u.pathname.match(/^\/in\/([^/]+)(\/overlay\/contact-info)?\/?$/);
      return u.origin === 'https://www.linkedin.com' && !u.username && !u.password && !!path &&
        !!path[2] === overlay && decodeURIComponent(path[1]!).normalize('NFC').toLowerCase() === slug;
    } catch { return false; }
  };
  const visible = (e: HTMLElement) => e.getClientRects().length > 0 && getComputedStyle(e).visibility === 'visible';
  const norm = (s: string) => s.normalize('NFC').replace(/[\u2019\u02bc]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
  const all = (key: 'errors' | 'restricted' | 'notFound' | 'sections' | 'emailHints' | 'phoneHints') => labels.flatMap(l => l[key]);
  const mentions = (text: string, phrases: string[]) => phrases.some(p => text.includes(p));
  const headings = (root: ParentNode, selector: string) =>
    [...root.querySelectorAll<HTMLElement>(selector)].filter(visible).map(h => norm(h.innerText)).filter(Boolean);

  let language: DialogLabels | undefined;
  let intro: HTMLElement | null = null;
  let professional = '';
  const readProfessional = () => {
    const names = all('sections');
    const sections = [...document.querySelectorAll<HTMLElement>('main section')].filter(s =>
      visible(s) && names.includes(norm(s.querySelector('h2')?.innerText ?? '')));
    return [intro?.innerText.split(/\n/).map(x => x.trim()).filter(Boolean).slice(1, 5).join(' '),
      ...sections.map(s => s.innerText.slice(0, 6000))].join('\n').slice(0, 32000);
  };

  const readCard = (d: HTMLElement): Look => {
    const raw = d.innerText.split(/\n/).map(l => l.trim()).filter(Boolean);
    const lines = raw.map(norm);
    const text = lines.join('\n');
    const profiles = [...d.querySelectorAll<HTMLAnchorElement>('a[href*="/in/"]')].filter(visible);
    if (profiles.some(a => !matches(a.href))) return { now: stop('wrong_profile') };
    if (profiles.length > 1) return { now: stop('ambiguous_page') };
    const links = (scheme: string) => [...d.querySelectorAll<HTMLAnchorElement>('a[href^="' + scheme + '"]')].map(a => a.getAttribute('href')!.slice(scheme.length));
    const mail = links('mailto:');
    const tel = links('tel:');
    const signature = [text, ...profiles.map(a => a.href), ...mail, ...tel].join('\n');
    if (mentions(text, all('errors'))) return { signature, settled: stop('provider_error') };

    const own = language!;
    const words = (l: DialogLabels) => [...l.title, ...l.email, ...l.phone, ...l.footer, ...l.other];
    const known = words(own);
    const titles = headings(d, 'h1, h2, h3, h4, h5, h6, dt, [role="heading"]');
    const unknownLabel = !own.title.some(t => lines.includes(t)) ||
      lines.some(l => !known.includes(l) && labels.some(o => words(o).includes(l))) ||
      titles.slice(titles.findIndex(t => own.title.includes(t)) + 1).some(t => !known.includes(t) && !t.includes(own.profile));
    const footers = lines.flatMap((l, i) => own.footer.includes(l) ? [i] : []);
    const footerValue = (footers[0] ?? -1) + 1;
    const complete = profiles.length === 1 && footers.length > 0 && !!lines[footerValue] && !known.includes(lines[footerValue]!);

    const field = (kind: 'email' | 'phone'): FieldRead => {
      const hrefs = kind === 'email' ? mail : tel;
      const at = lines.flatMap((l, i) => own[kind].includes(l) ? [i] : []);
      const phoneLike = (l: string) => /^\+?[\d\s().\-/]{7,}(?:\([^()]*\))?$/.test(l) && l.replace(/\D/g, '').length >= 7;
      if (at.length > 1 || hrefs.length > 1) return { outcome: 'ambiguous' };
      if (!at.length) {
        const rest = lines.filter((_, i) => i !== footerValue);
        const hints = all(kind === 'email' ? 'emailHints' : 'phoneHints');
        if (hrefs.length || rest.some(l => hints.some(h => l.startsWith(h)) || (kind === 'email' ? l.includes('@') : phoneLike(l)))) return { outcome: 'ambiguous' };
        return { outcome: mentions(text, all('restricted')) ? 'inaccessible' : 'absent' };
      }
      const end = lines.findIndex((l, i) => i > at[0]! && known.includes(l));
      const values = raw.slice(at[0]! + 1, end < 0 ? undefined : end);
      if (!values.length) return { outcome: 'incomplete' };
      if (values.some(v => mentions(norm(v), all('restricted')) || /[*•]{2,}/.test(v))) return { outcome: 'inaccessible' };
      const isType = (v: string) => own.phoneTypes.some(t => norm(v) === '(' + t + ')');
      if (kind === 'phone' && values.length === 2 && isType(values[1]!)) values.pop();
      if (values.length > 1) return { outcome: 'ambiguous' };
      let value = values[0]!;
      const type = value.match(/\s*(\([^()]*\))$/);
      if (kind === 'phone' && type && isType(type[1]!)) value = value.slice(0, type.index).trim();
      let href = hrefs[0]?.split('?')[0];
      try { href = href && decodeURIComponent(href); } catch { return { outcome: 'ambiguous' }; }
      const digits = (v: string) => v.replace(/\D/g, '');
      const ok = kind === 'email'
        ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && (!href || norm(href) === norm(value))
        : digits(value).length >= 7 && !/[\p{L}@]/u.test(value) && (!href || digits(href).endsWith(digits(value)) || digits(value).endsWith(digits(href)));
      return ok ? { outcome: 'present', value } : { outcome: 'ambiguous' };
    };
    const email = field('email');
    const phone = field('phone');
    // Nothing is absent until the whole card is there.
    const partial = (f: FieldRead): FieldOutcome => f.outcome === 'absent' ? 'incomplete' : f.outcome;
    if (!complete) return { signature, pending: stop(unknownLabel ? 'unknown_labels' : 'timeout', partial(email), partial(phone)) };
    if (unknownLabel) return { signature, settled: stop('unknown_labels') };
    if (footers.length > 1) return { signature, settled: stop('ambiguous_page') };
    const verdict = stop('unclear_fields', email.outcome, phone.outcome);
    if (email.outcome === 'incomplete' || phone.outcome === 'incomplete') return { signature, pending: verdict };
    if ([email, phone].some(f => f.outcome !== 'present' && f.outcome !== 'absent')) return { signature, settled: verdict };
    // Sections can load after the link did: keep the fuller text.
    const later = intro?.isConnected ? readProfessional() : '';
    return { signature, settled: { status: 'complete', url: profiles[0]!.href, email, phone, professional: later.length > professional.length ? later : professional } };
  };

  const inspect = (): Look => {
    if (document.querySelector('iframe[src*="captcha"], form[action*="checkpoint"]')) return { now: stop('challenge') };
    if (document.querySelector('input[type="password"]')) return { now: stop('login_wall') };
    if (fixtureOrigin ? location.href !== fixtureOrigin + '/mock-crm/' + slug
      : !matches(location.href) && !matches(location.href, true)) return { now: stop('wrong_profile') };
    const dialogs = [...document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"]')].filter(visible);
    if (!language) {
      const candidates = [...document.querySelectorAll<HTMLAnchorElement>('main a[href*="overlay/contact-info"]')].filter(a => matches(a.href, true) && visible(a));
      const named = candidates.filter(a => labels.some(l => l.title.includes(norm(a.innerText))));
      if (!named.length) {
        if (candidates.length) return { pending: stop('unknown_labels') };
        const main = headings(document, 'main h1, main h2');
        if (!dialogs.length && main.length === 1 && all('notFound').includes(main[0]!.replace(/[.!]$/, '')))
          return { signature: 'not found: ' + main[0], settled: { status: 'not_found', url: 'https://www.linkedin.com/in/' + encodeURIComponent(slug) } };
        return { pending: stop(main.some(h => mentions(h, all('errors'))) ? 'provider_error' : 'timeout') };
      }
      const link = named[0]!;
      if (named.length !== 1 || (link.target && link.target !== '_self') || link.hasAttribute('download')) return { now: stop('ambiguous_page') };
      language = labels.find(l => l.title.includes(norm(link.innerText)))!;
      intro = link.closest('section');
      professional = readProfessional();
      link.click();
      return inspect();
    }
    const cards = dialogs.filter(d => {
      const lines = d.innerText.split(/\n/).map(norm);
      return labels.some(l => l.title.some(t => lines.includes(t)));
    });
    if (cards.length > 1) return { now: stop('ambiguous_page') };
    const card = cards[0];
    if (!card) {
      const other = dialogs.some(d => [...d.querySelectorAll<HTMLAnchorElement>('a[href*="/in/"]')].some(a => matches(a.href)));
      return { pending: stop(other ? 'unknown_labels' : 'timeout') };
    }
    if (card.querySelector('[aria-busy="true"], [role="progressbar"]')) return { pending: stop('timeout', 'incomplete', 'incomplete') };
    return readCard(card);
  };

  let wake = () => {};
  const observer = new MutationObserver(() => wake());
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  const change = (ms: number) => new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); wake = () => {}; resolve(); };
    const timer = setTimeout(done, ms);
    wake = done;
  });
  const started = performance.now();
  let signature: string | undefined;
  let since = started;
  try {
    for (;;) {
      const look = inspect();
      if (look.now) return look.now;
      const now = performance.now();
      if (look.signature !== signature) { signature = look.signature; since = now; }
      const settling = SETTLE_MS - (now - since);
      if (look.settled && settling <= 0) return look.settled;
      const left = DEADLINE_MS - (now - started);
      if (left <= 0) return look.pending ?? stop('timeout');
      await change(Math.max(1, Math.min(TICK_MS, left, look.settled ? settling : TICK_MS)));
    }
  } finally { observer.disconnect(); }
}

/** Why a tab that left the selected profile did so. Only the provider's own pages count as a login or challenge. */
function redirectReason(current: string): ReadReason {
  try {
    const u = new URL(current);
    if (u.origin === 'https://www.linkedin.com') {
      if (/^\/(?:login|authwall|uas\/login|signup)(?:\/|$)/.test(u.pathname)) return 'login_wall';
      if (/^\/checkpoint(?:\/|$)/.test(u.pathname)) return 'challenge';
    }
  } catch { /* Not a readable address. */ }
  return 'wrong_profile';
}

const LOAD_DEADLINE_MS = 12_000;

export async function readSelectedProfile(tabs: TabsPort, url: string, allowed: (url: string) => Promise<boolean>): Promise<ProfileRead> {
  const stop = (reason: ReadReason): ProfileInconclusive => ({ status: 'inconclusive', reason });
  const profile = normalizeProfileUrl(url);
  if (!profile.ok || profile.url !== url || !(await allowed(url)) ||
      !await chrome.permissions.contains({ origins: [PROFILE_ORIGIN] })) return stop('not_permitted');
  if (fixture && !/^synthetic-review-\d{1,2}$/.test(profile.slug)) return stop('not_permitted');
  const target = fixture ? E2E_ORIGIN + '/mock-crm/' + profile.slug : profile.url;
  // Tab updates end a wait early. The timer covers an update that was missed.
  let wake = () => {};
  const onUpdated = () => wake();
  chrome.tabs.onUpdated.addListener(onUpdated);
  let tab: Awaited<ReturnType<TabsPort['open']>> | undefined;
  const belongs = (current: string) => {
    if (fixture) return current === target;
    const p = normalizeProfileUrl(current);
    return p.ok && p.url === url && current.startsWith('https://www.linkedin.com/in/') &&
      /^\/in\/[^/]+(?:\/overlay\/contact-info)?\/?$/.test(new URL(current).pathname);
  };
  try {
    tab = await tabs.open(target, false, { makeWorking: false });
    const end = Date.now() + LOAD_DEADLINE_MS;
    while (Date.now() < end) {
      const updated = new Promise<void>((resolve) => { wake = resolve; });
      const current = await tabs.get(tab.id);
      if (current.url && current.url !== 'about:blank' && !belongs(current.url)) return stop(redirectReason(current.url));
      if (current.active) return stop('interrupted');
      if (current.status === 'complete' && belongs(current.url)) {
        if (!(await allowed(url))) return stop('not_permitted');
        const request: DialogRequest = { slug: profile.slug, labels: DIALOG_LABELS, ...(fixture && { fixtureOrigin: E2E_ORIGIN }) };
        const [result] = await chrome.scripting.executeScript({
          target: { tabId: tab.id }, world: 'ISOLATED', func: readContactDialog, args: [request],
        });
        return result?.result ?? stop('provider_error');
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([updated, new Promise<void>((resolve) => { timer = setTimeout(resolve, 150); })]);
      clearTimeout(timer);
    }
    return stop('timeout');
  } finally {
    chrome.tabs.onUpdated.removeListener(onUpdated);
    const last = tab && await tabs.get(tab.id).catch(() => null);
    if (tab && last && !last.active && belongs(last.url)) await tabs.close(tab.id).catch(() => undefined);
  }
}
