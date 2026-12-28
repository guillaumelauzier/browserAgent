import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { QA_LOCALES, QA_SITES } from './catalog.mjs';
import { SITES, renderContent, renderMissing, renderPage, variant } from './pages.mjs';

const POLICY = "default-src 'self' 'unsafe-inline'; img-src 'self' data:";
const HTML = 'text/html; charset=utf-8';

/** @param {import('node:http').IncomingMessage} req @returns {Promise<Record<string, any> | null>} */
async function readBody(req) {
  /** @type {Buffer[]} */ const parts = [];
  let size = 0;
  for await (const p of req) { size += p.length; if (size <= 65536) parts.push(p); }
  if (size > 65536) return null;
  const text = Buffer.concat(parts).toString('utf8');
  if ((req.headers['content-type'] ?? '').includes('json')) {
    try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : null; } catch { return null; }
  }
  /** @type {Record<string, any>} */ const out = {};
  for (const [k, v] of new URLSearchParams(text)) out[k] = k in out ? [].concat(out[k], /** @type {any} */ (v)) : v;
  return out;
}

/** @param {number} [port] @returns {Promise<{ origin: string, close: () => Promise<void> }>} */
export async function startQaSites(port = 0) {
  /** @type {Record<string, any>} */ let data = {};
  const reset = () => {
    data = {};
    for (const s of QA_SITES) for (const r of s.revisions) data[`${s.id}/${r}`] = SITES[s.id].init();
  };
  reset();

  const server = createServer(async (req, res) => {
    /** @param {number} status @param {string} type @param {string} body @param {Record<string,string>} [more] */
    const send = (status, type, body, more = {}) => {
      res.writeHead(status, { ...(type ? { 'content-type': type } : {}), 'cache-control': 'no-store', 'content-security-policy': POLICY, ...more });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const read = req.method === 'GET' || req.method === 'HEAD';
      if (url.pathname === '/reset' && req.method === 'POST') { reset(); return send(204, '', ''); }
      const [, id, rev, ...rest] = url.pathname.split('/');
      const site = QA_SITES.find((s) => s.id === id);
      if (!site || !site.revisions.includes(rev)) return send(404, 'text/plain; charset=utf-8', 'Not found');
      const base = `/${id}/${rev}`;
      const loc = QA_LOCALES.includes(rest[0]) ? rest[0] : 'en';
      const c = {
        site: id, rev, base, loc, on: variant(id, rev), page: rest[1] ?? '', q: url.searchParams, search: url.search, db: data[`${id}/${rev}`],
        member: site.role === 'member' && /(?:^|;\s*)member=1(?:;|$)/.test(req.headers.cookie ?? ''),
        L: (/** @type {any} */ en, /** @type {any} */ fr) => (loc === 'fr' ? fr : en),
      };
      if (!QA_LOCALES.includes(rest[0])) {
        const file = SITES[id].files[rest.join('/')];
        if (rest.join('/') === '' && read) return send(303, '', '', { location: `${base}/en/` });
        if (!file || !read) return send(404, 'text/plain; charset=utf-8', 'Not found');
        const f = file(c);
        if (f.delay) await new Promise((r) => setTimeout(r, f.delay));
        return send(200, f.type.includes('json') ? `${f.type}; charset=utf-8` : f.type, f.body);
      }
      if (rest.length === 1 && read) return send(303, '', '', { location: `${base}/${loc}/` });
      if (rest.length !== 2) return send(404, HTML, renderMissing(c));
      if (read) {
        if (site.writes.includes(c.page) && c.page === 'subscribe') return send(303, '', '', { location: `${base}/${loc}/newsletter` });
        const html = site.pages.includes(c.page) ? renderPage(c) : null;
        return html ? send(200, HTML, html) : send(404, HTML, renderMissing(c));
      }
      if (req.method !== 'POST') return send(405, 'text/plain; charset=utf-8', 'Method not allowed');
      const body = await readBody(req);
      if (!body) return send(400, 'application/json; charset=utf-8', '{"ok":false}');
      if (c.page === 'session' && site.role === 'member') {
        const on = body.role === 'member';
        return send(303, '', '', { location: `${base}/${loc}/`, 'set-cookie': `member=${on ? 1 : ''}; Path=${base}/; HttpOnly; SameSite=Lax${on ? '' : '; Max-Age=0'}` });
      }
      if (!site.writes.includes(c.page)) return send(404, HTML, renderMissing(c));
      const out = SITES[id].post[c.page](c, body);
      if (out.redirect) return send(303, '', '', { location: `${base}/${loc}/${out.redirect}` });
      if (out.page) return send(200, HTML, renderContent(c, out.page));
      return send(out.status, 'application/json; charset=utf-8', JSON.stringify(out.json));
    } catch {
      if (!res.headersSent) send(500, 'text/plain; charset=utf-8', 'Server error');
      else res.end();
    }
  });
  await new Promise((ok, no) => { server.once('error', no); server.listen(port, '127.0.0.1', () => ok(undefined)); });
  const at = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    origin: `http://127.0.0.1:${at.port}`,
    close: () => new Promise((ok) => { server.close(() => ok()); server.closeAllConnections(); }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { origin } = await startQaSites(Number(process.argv[2] ?? 0));
  for (const s of QA_SITES) for (const r of s.revisions) console.log(`${s.name}: ${origin}/${s.id}/${r}/en/`);
}
