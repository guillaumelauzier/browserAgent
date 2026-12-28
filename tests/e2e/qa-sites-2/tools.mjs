import { esc, json, money, svg } from './base.mjs';

const CATS = [['garden', 'Garden', 'Jardin'], ['wood', 'Woodwork', 'Bois'], ['paint', 'Painting', 'Peinture'], ['measure', 'Measuring', 'Mesure']];
/** id, category, en, fr, deposit, on loan until, en text, fr text @type {any[]} */
const RAW = [
  ['orbital-sander', 'wood', 'Orbital sander', 'Ponceuse orbitale', 25, 0, 'For smoothing boards and table tops. Comes with ten sheets of sandpaper.', 'Pour lisser planches et plateaux. Livrée avec dix feuilles abrasives.'],
  ['paint-sprayer', 'paint', 'Paint sprayer', 'Pistolet à peinture', 40, 0, 'Covers a fence in an afternoon. Please rinse it with water after use.', 'Couvre une clôture en un après-midi. À rincer à l’eau après usage.'],
  ['hedge-trimmer', 'garden', 'Hedge trimmer', 'Taille-haie', 35, 0, 'Electric trimmer with a 50 cm blade and a blade cover.', 'Taille-haie électrique à lame de 50 cm, avec étui.'],
  ['jigsaw', 'wood', 'Jigsaw', 'Scie sauteuse', 30, 0, 'Cuts curves in wood up to 6 cm thick.', 'Coupe des courbes dans du bois jusqu’à 6 cm.'],
  ['laser-level', 'measure', 'Laser level', 'Niveau laser', 30, 0, 'Projects a level line across the room. Batteries included.', 'Projette une ligne horizontale dans la pièce. Piles fournies.'],
  ['mitre-saw', 'wood', 'Mitre saw', 'Scie à onglet', 50, 1, 'For straight and angled cuts in skirting boards.', 'Pour des coupes droites ou en biais dans les plinthes.'],
  ['bow-saw', 'garden', 'Bow saw', 'Scie à bûches', 0, 0, 'Hand saw for branches and logs.', 'Scie à main pour branches et bûches.'],
  ['pasting-table', 'paint', 'Pasting table', 'Table à tapisser', 10, 0, 'Folding table, three metres long.', 'Table pliante de trois mètres.'],
  ['wheelbarrow', 'garden', 'Wheelbarrow', 'Brouette', 15, 0, 'Holds 85 litres. Collect it from the yard.', 'Contenance de 85 litres. À retirer dans la cour.'],
  ['moisture-meter', 'measure', 'Moisture meter', 'Humidimètre', 20, 1, 'Shows how damp a wall or a board is.', 'Indique l’humidité d’un mur ou d’une planche.'],
  ['clamp-set', 'wood', 'Set of clamps', 'Lot de serre-joints', 10, 0, 'Eight clamps from 15 to 80 cm.', 'Huit serre-joints de 15 à 80 cm.'],
  ['seed-spreader', 'garden', 'Seed spreader', 'Épandeur', 12, 0, 'Spreads grass seed evenly.', 'Répartit les graines de gazon de façon régulière.'],
  ['long-ladder', 'paint', 'Extension ladder', 'Échelle coulissante', 45, 0, 'Reaches six metres. Two people are needed to carry it.', 'Atteint six mètres. Deux personnes sont nécessaires pour la porter.'],
  ['measuring-wheel', 'measure', 'Measuring wheel', 'Roue de mesure', 15, 0, 'Measures long distances on foot.', 'Mesure de longues distances à pied.'],
];
const TOOLS = RAW.map(([id, cat, en, fr, deposit, out, den, dfr], i) => ({ id, cat, en, fr, deposit, out: !!out, den, dfr, shelf: `A${String(i + 1).padStart(2, '0')}` }));
const byId = (/** @type {any} */ id) => TOOLS.find((t) => t.id === id);

/** @type {any} */
export default {
  id: 'tools', name: 'Nutbrook Tool Library', member: true, menu: true,
  about: ['Borrow tools for home and garden in Nutbrook.', 'Empruntez des outils pour la maison et le jardin à Nutbrook.'],
  nav: [['', 'Home', 'Accueil'], ['catalogue', 'Catalogue', 'Catalogue'], ['loans', 'My loans', 'Mes emprunts']],
  navExtra: (/** @type {any} */ c, /** @type {string} */ slug) => (slug === 'loans' && c.member ? ` <span id="count" class="count">${c.db.loans.length}</span>` : ''),
  light: { font: '"Trebuchet MS","Segoe UI",sans-serif', head: '"Trebuchet MS","Segoe UI",sans-serif', r: '3px', bg: '#fffdf9', fg: '#2b2118', muted: '#66574a', card: '#f6eee2', line: '#d9c9b3', acc: '#8f3d0a', onacc: '#ffffff', focus: '#0b57b0', err: '#a3151a', ok: '#2d6a2f', hd: '#3a2a1c', hdfg: '#fff4e4' },
  dark: { bg: '#1a1511', fg: '#f2e8dc', muted: '#c2b19e', card: '#282019', line: '#55463a', acc: '#ffb27a', onacc: '#2b1604', focus: '#8cc3ff', err: '#ffa39d', ok: '#9bd49c', hd: '#2a1f16', hdfg: '#fff0dc' },
  css: `.count{display:inline-block;min-width:1.6rem;padding:0 .35rem;border-radius:1rem;background:#fff4e4;color:#3a2a1c;text-align:center;font-weight:700}
#menu{display:none}
@media(max-width:699px){#menu{display:inline-block;margin-left:auto}.site-header nav{flex-basis:100%;order:5;display:none}.site-header nav.open{display:block}.site-header nav ul{flex-direction:column}}
.tool{display:flex;flex-direction:column;gap:.35rem}.tool p{margin:0}.tool .go{margin-top:auto;padding-top:.6rem}`,
  js: `$('#menu').addEventListener('click',e=>{const o=$('#nav').classList.toggle('open');e.currentTarget.setAttribute('aria-expanded',o)});`,
  init: () => ({ loans: [{ id: 'mitre-saw', state: 'out' }, { id: 'moisture-meter', state: 'out' }] }),
  footer: (/** @type {any} */ { L }) => `<p>${L('Open Wednesday and Saturday, 10:00–16:00 · The Old Dairy, Nutbrook', 'Ouvert le mercredi et le samedi, 10:00–16:00 · The Old Dairy, Nutbrook')}</p>`,
  pages: {
    '': (/** @type {any} */ c) => {
      const { L, base, loc } = c;
      return {
        title: L('Borrow it, don’t buy it', 'Emprunter plutôt qu’acheter'),
        main: `<p>${L('Fourteen well-kept tools for home and garden, shared by the people of Nutbrook. Borrowing is free; some tools need a deposit, which you get back.', 'Quatorze outils bien entretenus pour la maison et le jardin, partagés par les habitants de Nutbrook. L’emprunt est gratuit ; certains outils demandent une caution, qui vous est rendue.')}</p>
<p><a class="btn" href="${base}/${loc}/catalogue">${L('Open the catalogue', 'Ouvrir le catalogue')}</a></p>
<h2>${L('What do you need?', 'De quoi avez-vous besoin ?')}</h2>
<ul class="grid">${CATS.map(([id, en, fr]) => `<li class="card"><h3><a href="${base}/${loc}/catalogue?cat=${id}">${L(en, fr)}</a></h3><p>${TOOLS.filter((t) => t.cat === id).length} ${L('tools', 'outils')}</p></li>`).join('')}</ul>
<h2>${L('How it works', 'Comment ça marche')}</h2>
<ol><li>${L('Sign in and reserve a tool.', 'Connectez-vous et réservez un outil.')}</li><li>${L('Collect it on the next opening day.', 'Retirez-le au prochain jour d’ouverture.')}</li><li>${L('Bring it back clean within two weeks.', 'Rapportez-le propre dans les deux semaines.')}</li></ol>`,
      };
    },
    catalogue: (/** @type {any} */ c) => {
      const { L, loc, on, member } = c;
      const taken = new Set(c.db.loans.map((/** @type {any} */ x) => x.id));
      const data = TOOLS.map((t) => ({ id: t.id, cat: t.cat, name: L(t.en, t.fr), shelf: t.shelf, deposit: money(loc, t.deposit), out: t.out || taken.has(t.id) }));
      const cat = CATS.some((x) => x[0] === c.q.get('cat')) ? c.q.get('cat') : '';
      return {
        title: L('Catalogue', 'Catalogue'),
        main: `<div class="field"><label for="cat">${L('Category', 'Catégorie')}</label><select id="cat"><option value="">${L('All tools', 'Tous les outils')}</option>${CATS.map(([id, en, fr]) => `<option value="${id}"${id === cat ? ' selected' : ''}>${L(en, fr)}</option>`).join('')}</select></div>
<p class="hint">${L('Tools are listed by shelf number, as you find them in the library.', 'Les outils sont classés par numéro d’étagère, comme sur place.')}${member ? '' : ` ${L('Sign in to reserve a tool.', 'Connectez-vous pour réserver un outil.')}`}</p>
<p id="found" role="status"></p>
<div id="done" class="msg" role="status"></div>
<ul class="grid" id="list"></ul>
<nav class="row" id="pager" aria-label="${L('Catalogue pages', 'Pages du catalogue')}"></nav>`,
        js: `const all=${json(data)},member=${member},SIZE=6;let page=1;
const T=${json({ shelf: L('Shelf', 'Étagère'), dep: L('Deposit:', 'Caution :'), res: L('Reserve', 'Réserver'), out: L('Not available at the moment', 'Indisponible pour le moment'), found: L('tools', 'outils'), pg: L('Page', 'Page'), ok: L('Reserved: {t}. You will find it under My loans.', 'Réservé : {t}. Vous le trouverez dans Mes emprunts.'), bad: L('This tool could not be reserved.', 'Cet outil n’a pas pu être réservé.') })};
function shown(){const v=$('#cat').value;return all.filter(t=>!v||t.cat===v)}
function draw(){const list=shown(),pages=Math.max(1,Math.${on ? 'floor' : 'ceil'}(list.length/SIZE)),from=(page-1)*SIZE;
$('#found').textContent=list.length+' '+T.found;
$('#list').replaceChildren(...list.slice(from,from+SIZE).map((t,i)=>el('li',{class:'card tool'},el('h2',{style:'margin:0;font-size:1.1rem'},el('a',{href:'tool?id='+t.id},t.name)),el('p',{},T.shelf+' '+t.shelf),el('p',{},T.dep+' '+t.deposit),t.out?el('p',{class:'hint go'},T.out):member?el('p',{class:'go'},el('button',{type:'button','aria-label':T.res+' – '+t.name,on:()=>reserve(from+i,t.name)},T.res)):'')));
$('#pager').replaceChildren(...(pages<2?[]:Array.from({length:pages},(_,i)=>el('button',{type:'button',class:i+1===page?'':'alt','aria-label':T.pg+' '+(i+1),'aria-current':i+1===page?'page':null,on:()=>{page=i+1;draw();$('#pager').children[i].focus()}},String(i+1)))))}
async function reserve(i,name){const tool=${on ? 'all' : 'shown()'}[i];const r=await post('reserve',{tool:tool.id}),d=$('#done');d.className=r.ok?'msg':'msg bad';d.textContent=r.ok?T.ok.replace('{t}',name):T.bad;
if(r.ok){tool.out=true;$('#count').textContent=(await r.json()).count}draw();d.tabIndex=-1;d.focus()}
$('#cat').addEventListener('change',()=>{page=1;draw()});draw();`,
      };
    },
    tool: (/** @type {any} */ c) => {
      const { L, base, loc, on, member } = c;
      const t = byId(c.q.get('id') ?? TOOLS[0].id);
      if (!t) return null;
      const free = !t.out && !c.db.loans.some((/** @type {any} */ x) => x.id === t.id);
      const label = L('Collection and deposit', 'Retrait et caution');
      return {
        title: L(t.en, t.fr),
        css: `.two{display:grid;gap:1.25rem}@media(min-width:700px){.two{grid-template-columns:20rem 1fr}}.more{width:100%;max-width:44rem;display:flex;justify-content:space-between;align-items:center;text-align:left;font-weight:600;line-height:1.55;min-height:2.75rem;padding:.5rem 1rem;border:2px solid var(--acc);border-radius:3px;background:var(--card);color:var(--fg);cursor:pointer}.more::after{content:"+";font-size:1.3rem;line-height:1}.more.open::after{content:"–"}#info{padding:.25rem 1rem;border:1px solid var(--line);max-width:44rem}`,
        main: `<p><a href="${base}/${loc}/catalogue">${L('Back to the catalogue', 'Retour au catalogue')}</a></p>
<div class="two"><img src="${base}/toolbox.svg" width="320" height="200" alt=""><div>
<p>${L(t.den, t.dfr)}</p><p>${L('Shelf', 'Étagère')} ${t.shelf} · ${L('Deposit:', 'Caution :')} ${money(loc, t.deposit)}</p>
${free ? (member ? `<button type="button" id="res">${L('Reserve this tool', 'Réserver cet outil')}</button>` : `<p>${L('Sign in to reserve this tool.', 'Connectez-vous pour réserver cet outil.')}</p>`) : `<p>${L('Not available at the moment.', 'Indisponible pour le moment.')}</p>`}
<div id="done" class="msg" role="status" tabindex="-1"></div></div></div>
<h2>${L('Good to know', 'Bon à savoir')}</h2>
${on ? `<div class="more" id="more">${label}</div>` : `<button type="button" class="more" id="more" aria-expanded="false" aria-controls="info">${label}</button>`}
<div id="info" hidden><p>${L('Collect the tool at the counter in the Old Dairy and bring a photo ID.', 'Retirez l’outil au comptoir de l’Old Dairy, muni d’une pièce d’identité.')}</p><p>${t.deposit ? L('Pay the deposit in cash. You get it back when you return the tool.', 'Réglez la caution en espèces. Elle vous est rendue au retour de l’outil.') : L('The deposit is €0.00: this tool costs little to replace, so we ask for none.', 'La caution est de 0,00 € : cet outil coûte peu à remplacer, nous n’en demandons donc pas.')}</p></div>`,
        js: `$('#more').addEventListener('click',e=>{const i=$('#info');i.hidden=!i.hidden;e.currentTarget.classList.toggle('open',!i.hidden);${on ? '' : `e.currentTarget.setAttribute('aria-expanded',!i.hidden)`}});
$('#res')?.addEventListener('click',async e=>{const b=e.currentTarget;const r=await post('reserve',{tool:${json(t.id)}}),d=$('#done');d.className=r.ok?'msg':'msg bad';d.textContent=r.ok?${json(L(`Reserved: ${t.en}. You will find it under My loans.`, `Réservé : ${t.fr}. Vous le trouverez dans Mes emprunts.`))}:${json(L('This tool could not be reserved.', 'Cet outil n’a pas pu être réservé.'))};if(r.ok){$('#count').textContent=(await r.json()).count;b.remove()}d.focus()});`,
      };
    },
    loans: (/** @type {any} */ c) => {
      const { L, base, loc, on, member, db } = c;
      if (!member) {
        return {
          title: L('My loans', 'Mes emprunts'),
          main: `<p>${L('This page shows the tools you have borrowed. Please sign in with the button at the top of the page to see them.', 'Cette page présente les outils que vous avez empruntés. Connectez-vous avec le bouton en haut de la page pour les voir.')}</p><p><a href="${base}/${loc}/catalogue">${L('Go to the catalogue', 'Aller au catalogue')}</a></p>`,
        };
      }
      return {
        title: L('My loans', 'Mes emprunts'),
        main: `<div id="done" class="msg" role="status" tabindex="-1"></div>
<ul class="grid" id="loans">${db.loans.map((/** @type {any} */ x) => { const t = byId(x.id); if (!t) return ''; const n = L(t.en, t.fr); return `<li class="card tool" data-id="${t.id}"><h2 style="margin:0;font-size:1.1rem"><a href="${base}/${loc}/tool?id=${t.id}">${esc(n)}</a></h2><p>${x.state === 'out' ? L('Due back on 21 March 2026', 'À rendre le 21 mars 2026') : L('Reserved, ready on 11 March 2026', 'Réservé, disponible le 11 mars 2026')}</p><p class="go"><button type="button" class="alt" data-name="${esc(n)}" aria-label="${x.state === 'out' ? L('Return', 'Rendre') : L('Give up reservation', 'Annuler la réservation')} – ${esc(n)}">${x.state === 'out' ? L('Return', 'Rendre') : L('Give up reservation', 'Annuler la réservation')}</button></p></li>`; }).join('')}</ul>
<p id="none"${db.loans.length ? ' hidden' : ''}>${L('You have no loans at the moment.', 'Vous n’avez aucun emprunt en ce moment.')}</p>
<dialog id="ask" aria-labelledby="ask-h"><h2 id="ask-h">${L('Hand it back?', 'Le rendre ?')}</h2><p id="ask-t"></p><div class="row"><button type="button" id="yes">${L('Yes, hand it back', 'Oui, le rendre')}</button><button type="button" class="alt" id="no">${L('Keep it', 'Le garder')}</button></div></dialog>`,
        js: `let cur;const ask=$('#ask');$$('#loans button').forEach(b=>b.addEventListener('click',()=>{cur=b;$('#ask-t').textContent=b.dataset.name;ask.showModal()}));
$('#no').addEventListener('click',()=>ask.close());
$('#yes').addEventListener('click',async()=>{const li=cur.closest('li'),r=await post('return',{tool:li.dataset.id}),d=$('#done');ask.close();d.className=r.ok?'msg':'msg bad';
if(r.ok){li.remove();const n=$$('#loans li').length;$('#none').hidden=n>0;${on ? '' : `$('#count').textContent=n;`}d.textContent=${json(L('Handed back: ', 'Rendu : '))}+cur.dataset.name}else d.textContent=${json(L('That did not work. Please try again.', 'Cela n’a pas fonctionné. Veuillez réessayer.'))};d.focus()});`,
      };
    },
  },
  post: {
    reserve: (/** @type {any} */ c, /** @type {any} */ b) => {
      if (!c.member) return { status: 403, json: { ok: false } };
      const t = byId(b.tool);
      if (!t) return { status: 422, json: { ok: false } };
      if (t.out || c.db.loans.some((/** @type {any} */ x) => x.id === t.id)) return { status: 409, json: { ok: false } };
      c.db.loans.push({ id: t.id, state: 'reserved' });
      return { status: 201, json: { ok: true, count: c.db.loans.length } };
    },
    return: (/** @type {any} */ c, /** @type {any} */ b) => {
      if (!c.member) return { status: 403, json: { ok: false } };
      const n = c.db.loans.length;
      c.db.loans = c.db.loans.filter((/** @type {any} */ x) => x.id !== b.tool);
      return n === c.db.loans.length ? { status: 404, json: { ok: false } } : { status: 200, json: { ok: true } };
    },
  },
  files: {
    'toolbox.svg': () => ({ type: 'image/svg+xml', body: svg('#e9d8bf', '<rect x="60" y="80" width="200" height="90" rx="6" fill="#8f3d0a"/><rect x="60" y="80" width="200" height="22" fill="#5e2806"/><path d="M125 80V56h70v24" fill="none" stroke="#3a2a1c" stroke-width="10"/><rect x="148" y="94" width="24" height="18" fill="#f3c36b"/>') }),
  },
};
