/** One opt-in CRM operation. No model tools, generic script, supplied selectors or existing tabs. */
import { normalizeProfileUrl } from '../crm/profileUrl';
import type { ProfileEvidence } from '../crm/selectedReview';
import type { TabsPort } from './tabs/TabManager';

// The disposable test build can only visit the local synthetic cards.
// Do not depend on interception of the first navigation of an extension-created tab.
const fixture = import.meta.env?.MODE === 'e2e';
const port = fixture ? import.meta.env.VITE_BIA_E2E_FIXTURE_PORT ?? '4173' : '4173';
if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('Invalid synthetic fixture port');
const E2E_ORIGIN = 'http://127.0.0.1:' + port;
export const PROFILE_ORIGIN = fixture ? 'http://127.0.0.1/*' : 'https://www.linkedin.com/*';

// Serialized by Chrome into the top frame's isolated world. Keep all helpers local.
export async function readContactDialog(slug: string, fixtureOrigin?: string): Promise<ProfileEvidence | null> {
  const matches = (href: string, overlay = false) => {
    try {
      const u = new URL(href);
      const path = u.pathname.match(/^\/in\/([^/]+)(\/overlay\/contact-info)?\/?$/);
      return u.origin === 'https://www.linkedin.com' && !u.username && !u.password && !!path &&
        !!path[2] === overlay && decodeURIComponent(path[1]!).normalize('NFC').toLowerCase() === slug;
    } catch { return false; }
  };
  const visible = (e: HTMLElement) => e.getClientRects().length > 0 && getComputedStyle(e).visibility === 'visible';
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
  let opened = false;
  let professional = '';
  let previous = '';
  for (let attempt = 0; attempt < 60; attempt++) {
    if (fixtureOrigin ? location.href !== fixtureOrigin + '/mock-crm/' + slug
      : !matches(location.href) && !matches(location.href, true)) return null;
    if (document.querySelector('iframe[src*="captcha"], form[action*="checkpoint"], input[type="password"]')) return null;
    if (!opened) {
      const links = [...document.querySelectorAll<HTMLAnchorElement>('main a[href]')].filter((a) =>
        matches(a.href, true) && visible(a) && /^contact info$/i.test(a.innerText.trim()));
      if (!links.length) { await pause(); continue; }
      if (links.length !== 1) return null;
      const link = links[0]!;
      const intro = link.closest('section');
      const sections = [...document.querySelectorAll<HTMLElement>('main section')].filter((s) =>
        visible(s) && /^(about|experience|featured|services|projects|skills|publications|licenses & certifications|education)$/i.test(s.querySelector('h2')?.innerText.trim() ?? ''));
      professional = [intro?.innerText.split(/\n/).map(x => x.trim()).filter(Boolean).slice(1, 5).join(' '),
        ...sections.map(s => s.innerText.slice(0, 6000))].join('\n').slice(0, 32000);
      if ((link.target && link.target !== '_self') || link.hasAttribute('download')) return null;
      link.click();
      opened = true;
    }
    const dialogs = [...document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"]')].filter(d =>
      visible(d) && /^contact info$/im.test(d.innerText));
    if (dialogs.length > 1) return null;
    const d = dialogs[0];
    if (d && !d.querySelector('[aria-busy="true"], [role="progressbar"]')) {
      const text = d.innerText.trim();
      const profiles = [...d.querySelectorAll<HTMLAnchorElement>('a[href*="/in/"]')].filter(visible);
      if (profiles.length && (profiles.length !== 1 || !matches(profiles[0]!.href))) return null;
      // Wait for the complete contact card, including its footer, before declaring absence.
      if (profiles.length && text === previous && /^connected since\n[^\n]+/im.test(text.replace(/\n+/g, '\n'))) {
        if (/something went wrong|temporarily unavailable|try again|limit reached|unable to load/i.test(text)) return null;
        const lines = text.split(/\n/).map(l => l.trim()).filter(Boolean);
        const field = (label: string) => {
          const indices = lines.flatMap((l,i) => l.toLowerCase() === label ? [i] : []);
          return !indices.length ? undefined : indices.length !== 1 ? '' : lines[indices[0]! + 1] ?? '';
        };
        const email = field('email');
        const phone = field('phone')?.replace(/\s*\((?:mobile|work|home|main|other)\)$/i, '');
        if (email === '' || phone === '' || d.querySelectorAll('a[href^="mailto:"]').length > 1 ||
            d.querySelectorAll('a[href^="tel:"]').length > 1 ||
            (!email && (text.includes('@') || d.querySelector('a[href^="mailto:"]'))) ||
            (!phone && (d.querySelector('a[href^="tel:"]') || /^(?:phone|mobile|telephone)/im.test(text)))) return null;
        return { url: profiles[0]!.href, email, phone, professional, complete: true };
      }
      previous = text;
    }
    await pause();
  }
  return null;
}

export async function readSelectedProfile(tabs: TabsPort, url: string, allowed: (url: string) => Promise<boolean>): Promise<ProfileEvidence | null> {
  const profile = normalizeProfileUrl(url);
  if (!profile.ok || profile.url !== url || !(await allowed(url)) ||
      !await chrome.permissions.contains({ origins: [PROFILE_ORIGIN] })) return null;
  if (fixture && !/^synthetic-review-\d{1,2}$/.test(profile.slug)) return null;
  const target = fixture ? E2E_ORIGIN + '/mock-crm/' + profile.slug : profile.url;
  const tab = await tabs.open(target, false, { makeWorking: false });
  const belongs = (current: string) => {
    if (fixture) return current === target;
    const p = normalizeProfileUrl(current);
    return p.ok && p.url === url && current.startsWith('https://www.linkedin.com/in/') &&
      /^\/in\/[^/]+(?:\/overlay\/contact-info)?\/?$/.test(new URL(current).pathname);
  };
  try {
    for (let i = 0; i < 80; i++) {
      const current = await tabs.get(tab.id);
      if (current.url && current.url !== 'about:blank' && !belongs(current.url)) return null;
      if (current.active) return null;
      if (current.status === 'complete' && belongs(current.url)) {
        if (!(await allowed(url))) return null;
        const [result] = await chrome.scripting.executeScript({
          target: { tabId: tab.id }, world: 'ISOLATED', func: readContactDialog, args: fixture ? [profile.slug, E2E_ORIGIN] : [profile.slug],
        });
        return result?.result ?? null;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
    }
    return null;
  } finally {
    const last = await tabs.get(tab.id).catch(() => null);
    if (last && !last.active && belongs(last.url)) await tabs.close(tab.id).catch(() => undefined);
  }
}
