/**
 * Addresses for site discovery (#348): which two are the same page, and which
 * pages are of one kind. Pure. What may be opened is decided elsewhere.
 */
import { scrubSecrets } from '../../security/credentials';
import { routeTemplate } from '../findings/text';

/** Say where a click came from, or whose session it is. They never choose the content. */
const TRACKING = /^(?:utm_.+|gclid|gbraid|wbraid|fbclid|dclid|msclkid|yclid|twclid|ttclid|igshid|mc_[ce]id|_hs(?:enc|mi)|_gl|_ga|phpsessid|jsessionid|sessionid)$/i;
const LANGUAGES = new Set('ar bg bn ca cs cy da de el en es et eu fa fi fr ga gl he hi hr hu id is it ja ko lt lv mk ms nb nl nn no pl pt ro ru sk sl sq sr sv sw th tr uk ur vi zh'.split(' '));
const LANGUAGE_PARAMS = new Set(['lang', 'language', 'locale', 'hl']);

export interface Address {
  /** Same for every way of writing one page. */
  id: string;
  /** What to open. */
  url: string;
  /** `/:locale/product/:id?page&sort`: the kind of page, without values. */
  template: string;
  locale?: string;
}

/** `en`, `pt-BR`, `zh_Hant`: a language, optionally with a region or script. */
const localeOf = (s: string | null | undefined): string | undefined => {
  const m = /^([a-z]{2})(?:[-_]([a-z]{2}|[a-z]{4}|\d{3}))?$/i.exec(s ?? '');
  if (!m || !LANGUAGES.has(m[1]!.toLowerCase())) return undefined;
  return m[1]!.toLowerCase() + (m[2] ? `-${m[2].length === 2 ? m[2].toUpperCase() : m[2]}` : '');
};

/** The route of a hash-routed application (`#/settings`), or nothing: other fragments are places on the page. */
const hashRoute = (hash: string) => (/^#!?\//.test(hash) ? hash : '');

/** Undefined for anything that is not an http(s) address. */
export function readAddress(raw: string, base?: string): Address | undefined {
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    return undefined;
  }
  if (!/^https?:$/.test(u.protocol)) return undefined;
  const params = [...u.searchParams].filter(([k]) => !TRACKING.test(k));
  // Untouched when nothing is removed, so that a server that is strict about the spelling still answers.
  if (params.length !== [...u.searchParams].length) u.search = new URLSearchParams(params).toString();
  u.hash = hashRoute(u.hash);

  const sorted = new URL(u);
  // The order of different names rarely matters; the order of repeated ones may.
  sorted.search = new URLSearchParams([...params].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))).toString();

  const segments = u.pathname.split('/');
  const inPath = localeOf(segments[1]);
  if (inPath) segments.splice(1, 1);
  const locale = inPath ?? localeOf(params.find(([k]) => LANGUAGE_PARAMS.has(k.toLowerCase()))?.[1]);
  const path = routeTemplate(segments.join('/') || '/');
  const names = [...new Set(params.map(([k]) => k))].filter((k) => !LANGUAGE_PARAMS.has(k.toLowerCase())).sort();
  const route = u.hash && `#${routeTemplate(u.hash.replace(/^#!?/, '').replace(/\?.*$/, ''))}`;
  return {
    id: sorted.href, url: u.href,
    template: `${inPath ? '/:locale' : ''}${inPath && path === '/' ? '' : path}${names.length ? `?${names.join('&')}` : ''}${route}`,
    ...(locale && { locale }),
  };
}

export const holdsSecret = (url: string): boolean => scrubSecrets(url) !== url;

const FILE = /\.(?:pdf|docx?|xlsx?|pptx?|od[tsp]|csv|zip|gz|tgz|rar|7z|dmg|exe|msi|apk|iso|png|jpe?g|gif|webp|avif|svg|ico|mp[34]|m4[av]|mov|webm|ogg|wav|woff2?|css|m?js|json|xml|rss|atom|ics|txt)$/i;
export const isFile = (url: string): boolean => FILE.test(new URL(url).pathname);

// Discovery opens many pages unattended, so it leaves out more than the project's own rule for sign-out and deletion links.
const ACTS = /^add[-_]to[-_]\w+$|^(?:up|down|un)?vote$|^(?:un)?(?:like|follow|star|watch|pin)$|^(?:approve|reject|accept|decline|confirm|verify|activate|cancel|reset|clear|restore|archive|trash|empty|publish|unpublish|impersonate|switch[-_]user|resend|send|pay|buy|purchase|checkout[-_]now)$/i;
/** `/cart/add`, `/add/cart`, `?wishlist_remove=4`. */
const BASKET = /(?:^|[/_-])(?:(?:cart|basket|bag|wishlist|favou?rites)[/_-](?:add|remove|update|clear|empty)|(?:add|remove)[/_-](?:cart|basket|bag|wishlist|favou?rites))(?:$|[/_-])/i;
const SAYS = /^(?:log ?-?(?:out|off)|sign ?-?(?:out|off)|delete\b.*|remove\b.*|unsubscribe\b.*|deactivate\b.*|cancel (?:my |the )?(?:account|order|plan|subscription)|add to (?:cart|basket|bag|wishlist)|buy now|pay now|(?:se )?d[ée]connexion|se d[ée]connecter|supprimer\b.*|retirer\b.*|se d[ée]sabonner|ajouter au panier|abmelden|l[öo]schen|cerrar sesi[óo]n|eliminar\b.*)$/i;

/** Whether the address, or the words of the link, say that following it does something. */
export function mayAct(url: string, linkText = ''): boolean {
  const u = new URL(url);
  const route = u.hash.replace(/^#!?/, '');
  if (BASKET.test(u.pathname) || BASKET.test(route.replace(/\?.*$/, ''))) return true;
  if ([...u.pathname.split('/'), ...route.replace(/\?.*$/, '').split('/')].some((s) => ACTS.test(s))) return true;
  const queries = [...u.searchParams, ...new URLSearchParams(/\?.*$/.exec(route)?.[0] ?? '')];
  return queries.some(([k, v]) => ACTS.test(k) || BASKET.test(k) || (/^(?:action|do|cmd|op|task)$/i.test(k) && ACTS.test(v))) || SAYS.test(linkText.trim());
}

/** `/a/b/a/b/a/b`: a relative link that goes one deeper each time. */
export function repeats(url: string): boolean {
  return /(\/[^/]+(?:\/[^/]+)?)\1\1(?:\/|$)/.test(new URL(url).pathname);
}

/** A route as the owner writes it: `/products/*`, `/pricing`, a full address or a template from the map. */
export function matchesRoute(a: Address, pattern: string): boolean {
  if (pattern === a.template || pattern === a.id || pattern === a.url) return true;
  if (/^https?:/i.test(pattern)) return readAddress(pattern)?.id === a.id;
  const u = new URL(a.url);
  const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return re.test(u.pathname) || re.test(u.pathname + u.search) || (u.hash !== '' && re.test(u.hash.replace(/^#!?/, '')));
}
