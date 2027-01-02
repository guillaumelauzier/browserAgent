import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { QA_LOCALES, QA_SITES } from './catalog.mjs';
import { applyAction, escapeHtml, SITE_PAGES } from './pages.mjs';

const controls = {
  'cedar-library': 'p4w7',
  'harbor-transit': 'j6c3',
  'kiln-workshop': 'f2k8',
  'lumen-repairs': 'q3b6',
  'meadow-market': 'm2x8',
};

const themes = {
  'cedar-library': ['#235842', '#ebf1df', '#f8faf2'],
  'harbor-transit': ['#154963', '#e4eff4', '#f2f8fb'],
  'kiln-workshop': ['#84361e', '#f7e9dd', '#fcf6ef'],
  'lumen-repairs': ['#514076', '#ece7f6', '#faf8fd'],
  'meadow-market': ['#535c23', '#eef0d7', '#fbfbed'],
};

const labels = {
  '': ['Home', 'Accueil'],
  rooms: ['Study rooms', 'Salles d’étude'],
  reservation: ['Your reservation', 'Votre réservation'],
  passes: ['Day passes', 'Titres journaliers'],
  wallet: ['Pass wallet', 'Portefeuille de titres'],
  workshops: ['Workshops', 'Ateliers'],
  enrollment: ['Your enrollment', 'Votre inscription'],
  estimate: ['Request an assessment', 'Demander une évaluation'],
  tickets: ['Repair tickets', 'Dossiers de réparation'],
  box: ['Produce boxes', 'Paniers de légumes'],
  pickup: ['Pickup', 'Collecte'],
};

function styles(site) {
  const [ink, surface, background] = themes[site.id];
  return `
    :root { color-scheme: light; --ink: ${ink}; --surface: ${surface}; --background: ${background}; }
    * { box-sizing: border-box; }
    body { margin: 0; color: #24292c; background: var(--background); font: 1rem/1.5 system-ui, sans-serif; }
    .wrap { width: min(1050px, calc(100% - 32px)); margin-inline: auto; }
    header { background: white; border-bottom: 1px solid #d5dad9; padding: 16px 0; }
    header .wrap { display: flex; flex-wrap: wrap; align-items: center; gap: .65rem 1.25rem; }
    nav, .account { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem 1rem; }
    .wordmark { font-weight: 750; color: var(--ink); margin-right: auto; text-decoration: none; }
    a { color: var(--ink); text-underline-offset: .2em; }
    nav [aria-current=page], [hreflang][aria-current=true] { font-weight: 700; }
    :focus-visible { outline: 3px solid #1d5bc8; outline-offset: 3px; }
    main { padding: clamp(24px, 5vw, 62px) 0; }
    h1 { font-size: clamp(2.1rem, 5vw, 3.2rem); color: var(--ink); line-height: 1.08; letter-spacing: -.045em; margin: 0 0 1.5rem; }
    h2 { font-size: 1.18rem; margin: 0 0 .4rem; }
    p { margin: 0 0 1rem; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 225px), 1fr)); gap: 1rem; }
    .card, .empty, dl { background: white; border-radius: 12px; padding: 1.1rem; border: 1px solid #d5dad9; }
    .card { margin-bottom: 1rem; }
    .card > :last-child { margin-bottom: 0; }
    .card p, small { color: #343c3e; }
    .stack { max-width: 520px; display: grid; gap: 1rem; margin-bottom: 1rem; }
    fieldset { margin: 0; border: 0; padding: 0; display: grid; gap: .55rem; }
    legend, label, .field-title { font-weight: 650; }
    legend { margin-bottom: .45rem; }
    .choice { display: flex; align-items: flex-start; gap: .65rem; background: white; padding: .8rem; border-radius: 8px; border: 1px solid #d5dad9; }
    .choice input { margin-top: .3rem; accent-color: var(--ink); }
    small, label[for], .field-title { display: block; }
    label[for], .field-title { margin-bottom: .3rem; }
    small { font-weight: 450; }
    select, button { max-width: 100%; font: inherit; color: inherit; }
    select { background: white; padding: .5rem; border: 1px solid #626b6d; border-radius: 6px; }
    button { border: 1px solid var(--ink); border-radius: 8px; padding: .48rem .7rem; color: var(--ink); background: white; cursor: pointer; }
    button.primary { color: white; background: var(--ink); justify-self: start; font-weight: 700; }
    dl { display: grid; grid-template-columns: minmax(110px, 145px) 1fr; gap: .7rem; max-width: 570px; }
    dt { font-weight: 650; }
    dd { margin: 0; }
    [role=status] { border-radius: 8px; background: var(--surface); padding: .75rem 1rem; }
    @media (max-width: 560px) {
      dl { display: block; }
      dt:not(:first-child) { margin-top: .7rem; }
      .panel-crop { max-height: 116px; overflow: hidden; }
      [data-compact=secondary] > .primary { display: none; }
    }`;
}

function html(ctx, view, message) {
  const { t, site, base, state, locale, page } = ctx;
  const account = site.role === 'member'
    ? `<form class="account" method="post" action="${base}/role">
      ${state.member ? `<span>${t('Member session', 'Session membre')}</span>` : ''}
      <button type="submit" name="role" value="${state.member ? 'anonymous' : 'member'}">${state.member
        ? t('Sign out', 'Se déconnecter')
        : t('Sign in as member', 'Se connecter comme membre')}</button></form>`
    : '';
  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(view.title)} · ${site.name}</title>
  <link rel="icon" href="data:,">
  <style>${styles(site)}</style>
</head>
<body>
  <header><div class="wrap">
    <a class="wordmark" href="${base}/">${site.name}</a>
    <nav aria-label="${t('Main navigation', 'Navigation principale')}">${site.pages.map((item) =>
      `<a href="${base}/${item}"${item === page ? ' aria-current="page"' : ''}>${t(...labels[item])}</a>`).join('')}</nav>
    <nav aria-label="${t('Language', 'Langue')}">${QA_LOCALES.map((language) =>
      `<a href="${ctx.revisionBase}/${language}/${page}" lang="${language}" hreflang="${language}"${language === locale ? ' aria-current="true"' : ''}>${language === 'en' ? 'English' : 'Français'}</a>`).join('')}</nav>
    ${account}
  </div></header>
  <main class="wrap">
    <h1>${escapeHtml(view.title)}</h1>
    ${message ? `<p role="status"${message.hideAnnouncement ? ' aria-hidden="true"' : ''}>${escapeHtml(message.text)}</p>` : ''}
    ${view.content}
  </main>
</body>
</html>`;
}

function requestPath(pathname, controlOnly) {
  const match = /^\/([a-z-]+)\/([a-z0-9]+)\/(en|fr)(?:\/([a-z-]*))?$/.exec(pathname);
  if (!match) return null;
  const [, id, revision, locale, leaf = ''] = match;
  const site = QA_SITES.find((entry) => entry.id === id);
  if (!site || !site.revisions.includes(revision)) return null;
  const seeded = revision !== controls[id];
  if (controlOnly && seeded) return null;
  return { site, revision, locale, leaf, seeded };
}

async function bodyFields(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4096) throw new RangeError('Body limit exceeded.');
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function redirect(response, location) {
  response.writeHead(303, { Location: location });
  response.end();
}

function fail(response, code) {
  response.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end(code === 404 ? 'Page not found.' : 'Invalid request.');
}

export async function startQaSites(port = 0, options = {}) {
  const visitors = new Map();
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const { pathname } = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'POST' && pathname === '/reset') {
        visitors.clear();
        response.writeHead(204);
        return response.end();
      }

      const route = requestPath(pathname, options.controlOnly === true);
      if (!route) return fail(response, 404);
      const { site, revision, locale, leaf, seeded } = route;
      const isPage = request.method === 'GET' && site.pages.includes(leaf);
      const isAction = request.method === 'POST' && site.writes.includes(leaf);
      if (!isPage && !isAction) return fail(response, 404);

      let visitorId = /(?:^|;\s*)qa_visitor=([a-f0-9-]+)(?:;|$)/.exec(request.headers.cookie ?? '')?.[1];
      if (!visitors.has(visitorId)) {
        visitorId = randomUUID();
        visitors.set(visitorId, new Map());
        response.setHeader('Set-Cookie', `qa_visitor=${visitorId}; Path=/; HttpOnly; SameSite=Lax`);
      }
      const visitor = visitors.get(visitorId);
      const stateKey = `${site.id}/${revision}`;
      if (!visitor.has(stateKey)) visitor.set(stateKey, { member: false });
      const state = visitor.get(stateKey);
      const revisionBase = `/${site.id}/${revision}`;
      const base = `${revisionBase}/${locale}`;
      const t = (en, fr) => locale === 'fr' ? fr : en;
      const ctx = { t, site, state, seeded, locale, page: leaf, base, revisionBase };

      if (isAction) {
        const fields = await bodyFields(request);
        if (leaf === 'role') {
          const role = fields.get('role');
          if (role !== 'member' && role !== 'anonymous') return fail(response, 400);
          state.member = role === 'member';
          delete state.message;
          return redirect(response, `${base}/`);
        }
        const message = applyAction(ctx, leaf, fields);
        state.message = { ...message, locale };
        return redirect(response, `${base}/${message.page}`);
      }

      let message;
      if (state.message?.page === leaf && state.message.locale === locale) {
        message = state.message;
        delete state.message;
      }
      const view = SITE_PAGES[site.id](ctx);
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Language': locale,
      });
      return response.end(html(ctx, view, message));
    } catch (error) {
      return fail(response, error instanceof RangeError ? 400 : 500);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    close: async () => {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

export function controlUrls(origin) {
  return QA_SITES.flatMap((site) => QA_LOCALES.map((locale) => `${origin}/${site.id}/${controls[site.id]}/${locale}/`));
}
