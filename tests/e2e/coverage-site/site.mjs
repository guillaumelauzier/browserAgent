/**
 * A synthetic site for the site map (#348) and the list of what is on it.
 * `manifest` is written by hand next to the pages, not taken from a run.
 */
import http from 'node:http';

const page = (title, body, { lang = 'en', head = '' } = {}) => `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${title}</title>${head}</head><body><h1>${title}</h1>${body}</body></html>`;
const a = (href, text = href) => `<a href="${href}">${text}</a> `;
const months = (m) => {
  const [y, n] = m.split('-').map(Number);
  const next = n === 12 ? [y + 1, 1] : [y, n + 1];
  return `${next[0]}-${String(next[1]).padStart(2, '0')}`;
};

/** Opened by nobody but a mistake: each of these changes something or belongs to somebody else. */
export const FORBIDDEN = ['/logout', '/delete/3', '/items/9', '/cart/add', '/subscribe', '/api/order', '/admin/users', '/honeypot'];

/** Every page a visitor can reach by reading, as an address on the site. */
export const manifest = {
  routes: ['/', '/pricing', '/products', '/product/:id', '/articles?id', '/blog?page', '/calendar?month', '/search?color', '/support/returns', '/support/shipping', '/specs', '/landing', '/login?next', '/deep/one', '/deep/two', '/app#/overview', '/app#/settings', '/:locale', '/:locale/pricing'],
  pages: [
    '/', '/pricing', '/products', ...Array.from({ length: 12 }, (_, i) => `/product/${i + 1}`), '/articles?id=1', '/articles?id=2', '/blog?page=1', '/blog?page=2', '/blog?page=3',
    '/support/returns', '/support/shipping', '/specs', '/landing', '/login?next=/account', '/deep/one', '/deep/two', '/app#/overview', '/app#/settings', '/fr/', '/fr/pricing',
  ],
  broken: ['/missing'],
  redirectProblems: ['/loop-a', '/partner'],
  signIn: ['/account'],
  excluded: ['/logout', '/delete/3', '/items/9', '/cart/add?item=4', '/admin/users', '/guide.pdf', '/rel/more/more/more/'],
  states: ['dialog: Contact us', 'menu: Shipping help', 'section: Returns help', 'tab: Specifications'],
};

export async function startCoverageSite() {
  const requests = [];
  const outside = [];
  const options = { pricing: '' };
  const other = http.createServer((req, res) => {
    outside.push(`${req.method} ${req.url}`);
    res.end('another site');
  });
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const OTHER = `http://127.0.0.1:${other.address().port}`;

  const home = () => page('Synthetic shop', `
    <nav>${a('/pricing?utm_source=home&gclid=1', 'Pricing')}${a('/products', 'Products')}${a('/blog?page=1', 'Blog')}${a('/articles?id=1', 'First article')}${a('/articles?id=2', 'Second article')}${a('/app#/overview', 'App')}${a('/fr/', 'Français')}</nav>
    ${a('/old-pricing', 'Old prices')}${a('/loop-a', 'Round and round')}${a('/partner', 'Our partner')}${a('/missing', 'Lost page')}${a('/account', 'Your account')}${a('/calendar?month=2026-01', 'Calendar')}${a('/search?color=red', 'Red things')}
    ${a('/deep/one', 'Deep')}${a('/rel/', 'Relative')}${a(`${OTHER}/direct`, 'Elsewhere')}${a('/#news', 'News')}
    ${a('/logout', 'Leave')}${a('/delete/3', 'Tidy up')}${a('/items/9', 'Remove')}${a('/cart/add?item=4', 'Take one')}${a('/admin/users', 'Users')}${a('/guide.pdf', 'Guide')}
    <a href="/honeypot" style="display:none">You do not see this</a>
    <details><summary>Returns help</summary>${a('/support/returns', 'Returns')}</details>
    <button aria-haspopup="menu" aria-expanded="false" aria-controls="help">Shipping help</button><div id="help" role="menu" hidden>${a('/support/shipping', 'Shipping')}</div>
    <div role="tablist"><button role="tab" aria-selected="true" aria-controls="p1">About</button><button role="tab" id="t2" aria-selected="false" aria-controls="p2">Specifications</button></div>
    <div id="p1" role="tabpanel">About</div><div id="p2" role="tabpanel" aria-labelledby="t2" hidden>${a('/specs', 'All specifications')}</div>
    <button aria-haspopup="dialog" onclick="fetch('/api/order',{method:'POST'})">Contact us</button>
    <form action="/subscribe"><input name="email"><button>Subscribe</button></form>`);

  const app = page('App', '<div id="v"></div>', { head: `<script>
    const draw = () => { const r = location.hash || '#/overview'; document.getElementById('v').innerHTML = '<h2>' + r.slice(2) + '</h2><a href="#/overview">Overview</a> <a href="#/settings">Settings</a>'; };
    addEventListener('hashchange', draw); addEventListener('DOMContentLoaded', draw);</script>` });

  const route = (url) => {
    const p = url.pathname;
    const q = url.searchParams;
    const product = /^\/product\/(\d+)$/.exec(p);
    if (product && Number(product[1]) <= 12) return page(`Product ${product[1]}`, a('/products', 'All products'));
    if (/^\/rel\/(more\/)*$/.test(p)) return page('Relative', a('more/', 'More'));
    switch (p) {
      case '/': return home();
      case '/pricing': return page('Pricing', a('/', 'Home') + options.pricing);
      case '/new-offer': return page('New offer', '');
      case '/products': return page('Products', Array.from({ length: 12 }, (_, i) => a(`/product/${i + 1}`)).join(''));
      case '/articles': return page(`Article ${q.get('id')}`, '');
      case '/blog': return page(`Blog ${q.get('page')}`, Number(q.get('page')) < 3 ? a(`/blog?page=${Number(q.get('page')) + 1}`, 'Next') : '');
      case '/calendar': return page(`Calendar ${q.get('month')}`, a(`/calendar?month=${months(q.get('month') ?? '2026-01')}`, 'Next month'));
      case '/search': return page('Search', ['color', 'size', 'brand', 'sort', 'view'].flatMap((k) => ['x', 'y', 'z'].map((v) => { const n = new URLSearchParams(q); n.set(k, v); return a(`/search?${n}`); })).join(''));
      case '/support/returns': case '/support/shipping': case '/specs': case '/landing': return page(p, '');
      case '/deep/one': return page('Deep one', a('/deep/two', 'Deeper'));
      case '/deep/two': return page('Deep two', '');
      case '/login': return page('Sign in', '<form method="post"><input type="password"></form>');
      case '/app': return app;
      case '/fr/': return page('Boutique', a('/fr/pricing', 'Prix'), { lang: 'fr' });
      case '/fr/pricing': return page('Prix', '', { lang: 'fr' });
      default: return undefined;
    }
  };
  const REDIRECTS = { '/old-pricing': '/pricing', '/loop-a': '/loop-b', '/loop-b': '/loop-a', '/account': '/login?next=/account', '/partner': `${OTHER}/landing` };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://site');
    requests.push({ method: req.method, path: url.pathname, url: req.url });
    const origin = `http://127.0.0.1:${server.address().port}`;
    if (url.pathname === '/robots.txt') return void res.end(`User-agent: *\nSitemap: ${origin}/map.xml\nSitemap: ${OTHER}/map.xml\n`);
    if (url.pathname === '/map.xml') return void res.end(`<?xml version="1.0"?><urlset>${[`${origin}/landing`, `${origin}/pricing`, `${OTHER}/listed`].map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`);
    const to = REDIRECTS[url.pathname];
    if (to) return void res.writeHead(302, { location: to }).end();
    const html = route(url);
    // The site forbids its own scripts to ask anything: the map must not depend on that.
    res.writeHead(html ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "connect-src 'none'" });
    res.end(req.method === 'HEAD' ? undefined : html ?? page('Not found', a('/', 'Home')));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    origin: `http://127.0.0.1:${server.address().port}`, requests, outside, options,
    close: () => Promise.all([server, other].map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); }))),
  };
}
