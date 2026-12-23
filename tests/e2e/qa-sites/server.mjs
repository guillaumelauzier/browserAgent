// Isolated loopback server for the frontend benchmark sites (#340). Every response is generated from
// pages.mjs: it never reads a file, so no request can reach the answer key or anything else on disk.
// Run by hand: node tests/e2e/qa-sites/server.mjs [port]
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QA_LOCALES, QA_SITES } from './catalog.mjs';
import { PICTURE, STYLE, renderPage, stories } from './pages.mjs';

// Which revision of each site carries which problems. Deliberately not the same position for every
// site. The answer key states this separately and is never imported here; the spec compares the two.
const PLANTED = {
  'kiln/9e7': ['toolbar', 'canvas'],
  'lumen/2ab': ['slowPicture', 'artistLink'],
  'harbour/b38': ['race', 'cta'],
  'ledger/5d2': ['formError', 'dropSave'],
  'commons/38a': ['focus'],
};
const CLOCK_START = Date.UTC(2026, 2, 2, 9, 0);
const SLOW_PICTURE_MS = 1500;
/** The same in both revisions: the first of two quick section changes answers last. */
const SLOW_SECTION_MS = 300;

const freshState = () => ({ alert: { limit: '1800', start: '2026-03-01', end: '2026-03-31' }, votes: { yes: 41, no: 17 }, votedAt: null });
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v);

async function readJson(req) {
  let text = '';
  for await (const chunk of req) if ((text += chunk).length > 2000) return {};
  try { return JSON.parse(text) ?? {}; } catch { return {}; }
}

/** Starts one independent instance (own clock and data). Port 0 lets the OS choose. */
export async function startQaSites(port = 0) {
  let states = new Map();
  // Time moves only when something is stored: one minute per accepted change.
  let changes = 0;
  const now = () => new Date(CLOCK_START + changes * 60_000);

  async function handle(req, res) {
    const send = (status, type, body, headers = {}) => res.writeHead(status, {
      'content-type': type, 'cache-control': 'no-store', 'content-security-policy': "default-src 'self' 'unsafe-inline'; img-src 'self' data:", ...headers,
    }).end(body);
    const html = (body, status = 200) => send(status, 'text/html; charset=utf-8', body);
    const json = (body, status = 200) => send(status, 'application/json', JSON.stringify(body));
    const later = (ms, fn) => { const timer = setTimeout(fn, ms); res.on('close', () => clearTimeout(timer)); };
    const missing = () => html('<!DOCTYPE html><html lang="en"><title>Not found</title><h1>Page not found</h1></html>', 404);

    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/reset') {
      states = new Map(); changes = 0;
      return res.writeHead(204).end();
    }
    const [, siteId, revision, lang, page = '', ...rest] = url.pathname.split('/');
    const site = QA_SITES.find((s) => s.id === siteId);
    if (!site?.revisions.includes(revision) || rest.length) return missing();
    const base = `/${siteId}/${revision}`;
    const p = Object.fromEntries((PLANTED[base.slice(1)] ?? []).map((name) => [name, true]));

    if (lang === 'style.css') return send(200, 'text/css', STYLE);
    if (siteId === 'lumen' && lang === 'night-harbour.svg') return later(p.slowPicture ? SLOW_PICTURE_MS : 0, () => send(200, 'image/svg+xml', PICTURE));
    if (!QA_LOCALES.includes(lang)) return missing();

    if (!states.has(base)) states.set(base, freshState());
    const state = states.get(base);
    const role = /(?:^|; )role=member(?:;|$)/.test(req.headers.cookie ?? '') ? 'member' : 'anonymous';

    if (req.method === 'POST') {
      if (page === 'session') {
        let text = '';
        for await (const chunk of req) if ((text += chunk).length > 2000) break;
        const next = new URLSearchParams(text).get('role') === 'member' ? 'member' : 'anonymous';
        return send(303, 'text/plain', '', { location: `${base}/${lang}/`, 'set-cookie': `role=${next}; Path=${base}/; HttpOnly; SameSite=Strict` });
      }
      const body = await readJson(req);
      const action = `${siteId}/${page}`;
      if (action !== 'ledger/alert' && action !== 'commons/vote') return missing();
      if (role !== 'member') return json({ ok: false }, 403);
      if (action === 'ledger/alert') {
        const { limit, start, end } = body;
        if (!/^[1-9]\d{0,6}$/.test(limit) || !isDate(start) || !isDate(end) || end < start) return json({ ok: false }, 422);
        if (!p.dropSave) { state.alert = { limit, start, end }; changes++; }
      } else {
        if (!Object.hasOwn(state.votes, body.choice) || state.votedAt) return json({ ok: false }, 422);
        state.votes[body.choice]++; changes++;
        state.votedAt = now();
      }
      return json({ ok: true });
    }
    if (siteId === 'harbour' && page === 'stories') {
      const section = url.searchParams.get('section') ?? '';
      const items = stories(section, lang);
      return items ? later(section === 'science' ? SLOW_SECTION_MS : 0, () => json(items)) : json([], 404);
    }
    if (!site.pages.includes(page)) return missing();
    const date = (value, style) => new Intl.DateTimeFormat(lang, { ...style, timeZone: 'UTC' }).format(value);
    const votedAt = state.votedAt && date(state.votedAt, { dateStyle: 'long', timeStyle: 'short' });
    return html(renderPage({ site: siteId, base, lang, page, role, state: { ...state, votedAt }, today: date(now(), { dateStyle: 'full' }), p, t: (en, fr) => (lang === 'fr' ? fr : en) }));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
  });
  await new Promise((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { origin } = await startQaSites(Number(process.argv[2] ?? 4180));
  for (const s of QA_SITES) for (const r of s.revisions) console.log(`${s.kind}: ${origin}/${s.id}/${r}/en/`);
}
