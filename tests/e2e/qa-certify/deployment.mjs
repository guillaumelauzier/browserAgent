// One benchmark site (#340) as its owner would run it (#371): an address that stays the same while the build behind it
// changes, and a build marker on every page. The pages are not touched otherwise. Every request is kept, so that a test
// can ask the server, not the extension, what was done. Loopback only.
import { createServer } from 'node:http';
import { QA_SITES, startQaSites } from './set.mjs';

/** What the build marker says. It names the revision and nothing else about it. */
export const buildOf = (revision) => `build-${revision}`;
/** Where the site lives: `{origin}/app/{locale}/{page}`. */
export const BASE = '/app';

export async function startDeployment(siteId, port = 0, suite = { sites: QA_SITES, startSites: startQaSites }) {
  const site = suite.sites.find((s) => s.id === siteId);
  if (!site) throw new Error(`No benchmark site ${siteId}`);
  const upstream = await suite.startSites();
  let revision = site.revisions[0];
  let build = buildOf(revision);
  /** @type {{ method: string, path: string, revision: string }[]} */
  const requests = [];

  const server = createServer(async (req, res) => {
    const path = req.url;
    requests.push({ method: req.method, path, revision });
    const page = (status, title) => res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      .end(`<!DOCTYPE html><html lang="en"><head><title>${title}</title><meta name="build" content="${build}"></head><body><h1>${title}</h1></body></html>`);
    try {
      if (path === '/reset') {
        await fetch(`${upstream.origin}/reset`, { method: 'POST' });
        return page(200, 'Test data cleared');
      }
      if (path !== BASE && !path.startsWith(`${BASE}/`)) return page(404, 'Page not found');
      const inside = `/${siteId}/${revision}`;
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const { 'content-type': type, cookie } = req.headers;
      const reply = await fetch(upstream.origin + inside + path.slice(BASE.length), {
        method: req.method, redirect: 'manual', headers: { ...(type && { 'content-type': type }), ...(cookie && { cookie }) },
        ...(body.length && { body: Buffer.concat(body) }),
      });
      const headers = {};
      for (const [name, value] of reply.headers) if (['content-type', 'cache-control', 'content-security-policy', 'location', 'set-cookie'].includes(name)) headers[name] = value.replaceAll(inside, BASE);
      const bytes = Buffer.from(await reply.arrayBuffer());
      const html = reply.headers.get('content-type')?.startsWith('text/html');
      res.writeHead(reply.status, headers).end(html ? bytes.toString('utf8').replaceAll(inside, BASE).replace('<meta charset="utf-8">', `$&\n<meta name="build" content="${build}">`) : bytes);
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done));
  return {
    site,
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    /** `says`: what the marker shows, when it is not the revision. */
    deploy: (next, says = buildOf(next)) => { revision = next; build = says; },
    reset: () => fetch(`${upstream.origin}/reset`, { method: 'POST' }),
    close: async () => {
      server.closeAllConnections();
      await new Promise((done) => { server.close(done); });
      await upstream.close();
    },
  };
}
