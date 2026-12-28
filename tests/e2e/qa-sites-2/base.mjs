// Shared page frame and small helpers.

/** @param {unknown} s */
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** @param {unknown} v */
export const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
/** @param {string} loc @param {number} n */
export const money = (loc, n) => (loc === 'fr' ? `${n.toFixed(2).replace('.', ',')}\u00a0€` : `€${n.toFixed(2)}`);

const CSS = `
*{box-sizing:border-box}
body{margin:0;font:1rem/1.55 var(--font);background:var(--bg);color:var(--fg);display:flex;flex-direction:column;min-height:100vh}
main{flex:1;padding:1.5rem 0 3rem}
main:focus{outline:none}
.wrap{width:100%;max-width:68rem;margin:0 auto;padding:0 1rem}
h1,h2,h3{line-height:1.2;font-family:var(--head);overflow-wrap:break-word}
h1{font-size:clamp(1.6rem,1.2rem + 2vw,2.4rem);margin:.5rem 0 1rem}
h2{font-size:1.35rem;margin:2rem 0 .75rem}
h3{font-size:1.1rem;margin:0 0 .4rem}
p{max-width:44rem}
a{color:var(--acc)}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.skip{position:absolute;left:1rem;top:-6rem;background:var(--bg);color:var(--fg);padding:.6rem 1rem;z-index:9}
.skip:focus{top:.5rem}
.site-header{background:var(--hd);color:var(--hdfg);border-bottom:1px solid var(--line)}
.site-header :focus-visible{outline-color:currentColor}
.site-header .wrap{display:flex;flex-wrap:wrap;align-items:center;gap:.25rem 1.25rem;padding-top:.5rem;padding-bottom:.5rem}
.site-header a{color:inherit}
.brand{font:700 1.2rem/1.2 var(--head);text-decoration:none;padding:.65rem 0}
.site-header nav{flex:1 1 auto}
.site-header nav ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:0 .35rem}
.site-header nav a{display:block;padding:.6rem .55rem;text-decoration:none;border-bottom:3px solid transparent}
.site-header nav a:hover{text-decoration:underline}
.site-header nav a[aria-current]{border-color:currentColor;font-weight:700}
.lang{padding:.6rem .3rem}
.session{display:flex;align-items:center;gap:.6rem;margin:0}
.site-footer{border-top:1px solid var(--line);padding:1rem 0;color:var(--muted)}
.site-footer p{margin:.3rem 0}
button,.btn{font:inherit;font-weight:600;min-height:2.75rem;padding:.5rem 1rem;border:2px solid var(--acc);border-radius:var(--r);background:var(--acc);color:var(--onacc);cursor:pointer;display:inline-block;text-decoration:none}
button.alt,.btn.alt{background:transparent;color:var(--acc)}
.site-header button{background:transparent;color:inherit;border-color:currentColor}
button:disabled{background:var(--card);color:var(--muted);border-color:var(--line);cursor:not-allowed}
[hidden]{display:none!important}
input,select,textarea{font:inherit;color:var(--fg);background:var(--bg);border:1px solid var(--muted);border-radius:var(--r);padding:.5rem .6rem;min-height:2.75rem;width:100%;max-width:26rem}
input[type=checkbox],input[type=radio]{width:1.5rem;height:1.5rem;min-height:0;margin:0;flex:none;accent-color:var(--acc)}
.field{margin:0 0 1.1rem}
.field>label{display:block;font-weight:600;margin-bottom:.25rem}
.choice{display:flex;gap:.6rem;align-items:center;min-height:2.5rem}
fieldset{border:1px solid var(--line);border-radius:var(--r);margin:0 0 1.1rem;padding:.5rem 1rem;min-width:0}
legend{font-weight:600;padding:0 .3rem}
.hint{color:var(--muted);margin:.2rem 0}
.err{color:var(--err);font-weight:600;margin:.25rem 0 0}
.err:empty{display:none}
[aria-invalid=true]{border:2px solid var(--err)}
.msg{margin:1rem 0;border-left:4px solid var(--ok);background:var(--card);padding:.75rem 1rem;max-width:44rem}
.msg.bad{border-color:var(--err)}
.msg:empty{display:none}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:1rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,16rem),1fr));gap:1rem;list-style:none;padding:0;margin:1rem 0}
.grid :is(h2,h3) a{display:inline-block;padding:.35rem 0}
.row{display:flex;flex-wrap:wrap;gap:.75rem;align-items:center}
table{border-collapse:collapse;width:100%}
caption{text-align:left;font-weight:600;padding:.4rem 0}
th,td{text-align:left;padding:.5rem .4rem;border-bottom:1px solid var(--line)}
img{max-width:100%;height:auto;display:block}
dialog{position:fixed;inset:0;margin:auto;height:fit-content;max-height:90vh;overflow:auto;width:min(32rem,calc(100% - 2rem));background:var(--bg);color:var(--fg);border:1px solid var(--muted);border-radius:var(--r);padding:1.25rem;box-shadow:0 0 0 100vmax rgba(0,0,0,.55)}
dialog::backdrop{background:none}
dialog h2{margin-top:0}
@media (prefers-reduced-motion:no-preference){.btn,button{transition:filter .15s}}
button:not(:disabled):hover,.btn:hover{filter:brightness(1.08)}
`;

const JS = `
const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];
function el(tag,attrs,...kids){const n=document.createElement(tag);for(const [k,v] of Object.entries(attrs||{})){if(k==='on')n.addEventListener('click',v);else if(v===true)n.setAttribute(k,'');else if(v!==false&&v!=null)n.setAttribute(k,v)}n.append(...kids);return n}
function mark(input,text){const e=document.getElementById(input.id+'-err');e.textContent=text||'';if(text)input.setAttribute('aria-invalid','true');else input.removeAttribute('aria-invalid');return !text}
const mailOk=v=>/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(v.trim());
async function post(name,data){return fetch(name,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)})}
`;

/** One labelled field with room for a hint and an error. @param {any} o */
export function field(o) {
  const type = o.type || 'text';
  const about = [o.hint && `${o.id}-hint`, `${o.id}-err`].filter(Boolean).join(' ');
  const attrs = `id="${o.id}" name="${o.id}" aria-describedby="${about}"${o.required === false ? '' : ' aria-required="true"'}${o.error ? ' aria-invalid="true"' : ''}${o.auto ? ` autocomplete="${o.auto}"` : ''}`;
  let control;
  if (o.options) {
    control = `<select ${attrs}>${o.options.map((/** @type {any} */ [v, t]) => `<option value="${esc(v)}"${String(o.value ?? '') === String(v) ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  } else if (type === 'textarea') {
    control = `<textarea ${attrs} rows="5">${esc(o.value ?? '')}</textarea>`;
  } else {
    control = `<input type="${type}" ${attrs} value="${esc(o.value ?? '')}">`;
  }
  return `<div class="field"><label for="${o.id}">${o.label}</label>${o.hint ? `<p class="hint" id="${o.id}-hint">${o.hint}</p>` : ''}${control}<p class="err" id="${o.id}-err">${o.error ? esc(o.error) : ''}</p></div>`;
}

/** @param {Record<string,string>} v */
const vars = (v) => Object.entries(v).map(([k, x]) => `--${k}:${x}`).join(';');

/** Whole document. @param {any} c request context @param {any} site @param {any} p page content */
export function frame(c, site, p) {
  const { L, base, loc } = c;
  const other = loc === 'en' ? 'fr' : 'en';
  const here = p.self ?? c.page;
  const nav = site.nav.map((/** @type {any} */ [slug, en, fr]) =>
    `<li><a href="${base}/${loc}/${slug}"${slug === here ? ' aria-current="page"' : ''}>${L(en, fr)}${site.navExtra?.(c, slug) ?? ''}</a></li>`).join('');
  const session = site.member
    ? `<form class="session" method="post" action="${base}/${loc}/session"><span>${c.member ? 'Demo Member' : L('Not signed in', 'Non connecté')}</span>${c.member
      ? `<button name="role" value="anonymous">${L('Sign out', 'Se déconnecter')}</button>`
      : `<button name="role" value="member">${L('Sign in', 'Se connecter')}</button>`}</form>` : '';
  const icon = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Ccircle cx='8' cy='8' r='7' fill='%23${site.light.acc.slice(1)}'/%3E%3C/svg%3E`;
  return `<!DOCTYPE html>
<html lang="${p.lang ?? loc}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(p.title)} – ${esc(site.name)}</title>
<meta name="description" content="${esc(L(...site.about))}">
<link rel="icon" href="${icon}">
<style>:root{color-scheme:light dark;${vars(site.light)}}
@media (prefers-color-scheme:dark){:root{${vars(site.dark)}}}${CSS}${site.css ?? ''}${site.cssFor?.(c) ?? ''}${p.css ?? ''}</style>
</head>
<body>
<a class="skip" href="#main">${L('Skip to content', 'Aller au contenu')}</a>
<header class="site-header"><div class="wrap">
<a class="brand" href="${base}/${loc}/">${esc(site.name)}</a>
${site.menu ? `<button type="button" id="menu" aria-expanded="false" aria-controls="nav">${L('Menu', 'Menu')}</button>` : ''}
<nav id="nav" aria-label="${L('Main', 'Principale')}"><ul>${nav}</ul></nav>
<a class="lang" href="${base}/${other}/${here}${esc(p.self === undefined ? c.search : '')}" lang="${other}" hreflang="${other}">${L('Français', 'English')}</a>
${session}
</div></header>
<main id="main" tabindex="-1"><div class="wrap">
<h1>${esc(p.h1 ?? p.title)}</h1>
${p.main}
</div></main>
<footer class="site-footer"><div class="wrap">${site.footer(c)}</div></footer>
<script>${JS}${site.js ?? ''}${p.js ?? ''}</script>
</body>
</html>`;
}

/** Simple portrait or picture. @param {string} bg @param {string} inner @param {string} box */
export const svg = (bg, inner, box = '0 0 320 200') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" width="${box.split(' ')[2]}" height="${box.split(' ')[3]}"><rect width="100%" height="100%" fill="${bg}"/>${inner}</svg>`;
