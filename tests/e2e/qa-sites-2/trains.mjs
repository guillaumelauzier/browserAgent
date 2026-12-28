import { field, json, money } from './base.mjs';

const STOPS = ['Vallorne', 'Pontmeau', 'Hautlac'];
/** Minutes after 00:00 at the first stop; `skip` passes the middle stop. */
const RUNS = { week: [[372, 0], [432, 1], [492, 0], [612, 0], [732, 0], [852, 0], [972, 0], [1032, 1], [1092, 0], [1212, 0]], sat: [[492, 0], [672, 0], [852, 0], [1032, 0], [1212, 0], [1432, 0]], sun: [] };
const clock = (/** @type {number} */ m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
/** @param {string} day @param {string} dir */
function runs(day, dir) {
  const list = /** @type {any} */ (RUNS)[day] ?? [];
  return list.map((/** @type {number[]} */ [m, skip], /** @type {number} */ i) => {
    const s = m + (dir === 'down' ? 6 : 0);
    return { no: `V${(dir === 'down' ? 200 : 100) + i * 2 + 1}`, times: [clock(s), skip ? null : clock(s + 14), clock(s + (skip ? 25 : 31))] };
  });
}
const FARES = { adult: 6.4, child: 3.2 };
const DATES = [['2026-03-11', 'Wednesday 11 March', 'mercredi 11 mars'], ['2026-03-12', 'Thursday 12 March', 'jeudi 12 mars'], ['2026-03-14', 'Saturday 14 March', 'samedi 14 mars']];

/** @type {any} */
export default {
  id: 'trains', name: 'Vallorne Valley Railway',
  about: ['Timetable, tickets and service status of the valley railway.', 'Horaires, billets et état du trafic du train de la vallée.'],
  nav: [['', 'Home', 'Accueil'], ['timetable', 'Timetable', 'Horaires'], ['tickets', 'Tickets', 'Billets'], ['status', 'Service status', 'Info trafic']],
  light: { font: 'Verdana,Geneva,sans-serif', head: 'Verdana,Geneva,sans-serif', r: '4px', bg: '#ffffff', fg: '#17202e', muted: '#4f5b6d', card: '#eef2f8', line: '#c5cedb', acc: '#1c4587', onacc: '#ffffff', focus: '#c24100', err: '#a8201a', ok: '#1f6b3a', hd: '#16305c', hdfg: '#ffffff' },
  dark: { bg: '#10151d', fg: '#e5eaf2', muted: '#a8b4c6', card: '#1b2330', line: '#3b475a', acc: '#9dc1ff', onacc: '#0b1c38', focus: '#ffb27a', err: '#ffa198', ok: '#8fd6a6', hd: '#0f1f3b', hdfg: '#f1f5ff' },
  css: `body{font-size:.95rem}`,
  init: () => ({ orders: 0 }),
  footer: (/** @type {any} */ { L, base, loc }) => `<p>Vallorne Valley Railway · <a href="${base}/${loc}/conditions">${L('Travel rules', 'Règles de voyage')}</a></p><p>${L('Tuesday 10 March 2026, 09:00', 'Mardi 10 mars 2026, 09:00')}</p>`,
  pages: {
    '': (/** @type {any} */ c) => {
      const { L, base, loc, on } = c;
      const next = runs('week', 'up').filter((/** @type {any} */ r) => r.times[0] > '09:00').slice(0, 3);
      return {
        title: L('Through the valley by train', 'La vallée en train'),
        css: `.news{border-left:5px solid var(--focus);background:var(--card);padding:.75rem 1rem}.news h2{margin:0 0 .4rem;font-size:1.05rem}.news p{margin:.2rem 0}${on ? '' : '.news{min-height:12.5rem}@media(min-width:600px){.news{min-height:8.5rem}}'}.fares{list-style:none;padding:0}.fares li{padding:.3rem 0}`,
        main: `${on ? '<div id="news"></div>' : `<section class="news" id="news" aria-live="polite"><p>${L('Loading service news…', 'Chargement des informations…')}</p></section>`}
<p>${L('Three stops, thirty-one minutes, one lake at the end of the line.', 'Trois arrêts, trente et une minutes et un lac au bout de la ligne.')}</p>
<p class="row"><a class="btn" href="${base}/${loc}/tickets">${L('Buy tickets', 'Acheter des billets')}</a><a class="btn alt" href="${base}/${loc}/timetable">${L('See the timetable', 'Voir les horaires')}</a></p>
<h2>${L('Next trains from Vallorne', 'Prochains trains au départ de Vallorne')}</h2>
<table><thead><tr><th scope="col">${L('Train', 'Train')}</th><th scope="col">Vallorne</th><th scope="col">Hautlac</th></tr></thead><tbody>${next.map((/** @type {any} */ r) => `<tr><th scope="row">${r.no}</th><td>${r.times[0]}</td><td>${r.times[2]}</td></tr>`).join('')}</tbody></table>
<h2>${L('Fares', 'Tarifs')}</h2><p>${L('One price for the whole line, one way:', 'Un prix unique pour toute la ligne, aller simple :')}</p><ul class="fares"><li>${L('Adults:', 'Adultes :')} ${money(loc, FARES.adult)}</li><li>${L('Children from 6 to 15:', 'Enfants de 6 à 15 ans :')} ${money(loc, FARES.child)}</li><li>${L('Children under 6: free', 'Enfants de moins de 6 ans : gratuit')}</li></ul>`,
        js: `fetch('../news.json?lang=${loc}').then(r=>r.json()).then(n=>{const box=$('#news');${on ? `box.className='news';` : ''}box.replaceChildren(el('h2',{},n.title),el('p',{},n.text))});`,
      };
    },
    timetable: (/** @type {any} */ c) => {
      const { L, on } = c;
      const days = [['week', L('Monday to Friday', 'Du lundi au vendredi')], ['sat', L('Saturday', 'Samedi')], ['sun', L('Sunday', 'Dimanche')]];
      return {
        title: L('Timetable', 'Horaires'),
        css: `.pick{display:grid;gap:0 1rem}@media(min-width:760px){.pick{grid-template-columns:1fr 1fr}}#out{min-height:35rem}`,
        main: `<form id="pick" class="pick"><fieldset><legend>${L('Day', 'Jour')}</legend>${days.map(([v, t], i) => `<label class="choice"><input type="radio" name="day" value="${v}"${i ? '' : ' checked'}> ${t}</label>`).join('')}</fieldset>
<div class="field"><label for="dir">${L('Direction', 'Direction')}</label><select id="dir"><option value="up">Vallorne → Hautlac</option><option value="down">Hautlac → Vallorne</option></select></div></form>
<div id="out"><p id="wait" role="status"></p><div id="result"></div></div>`,
        js: `const T=${json({ wait: L('Loading trains…', 'Chargement des trains…'), none: L('No trains run on this day. The next train leaves on Monday morning.', 'Aucun train ne circule ce jour-là. Le prochain train part le lundi matin.'), cap: L('{n} trains, first departure at {t}', '{n} trains, premier départ à {t}'), train: L('Train', 'Train'), dash: L('A dash (–) means that the train does not stop there.', 'Un tiret (–) signifie que le train ne s’arrête pas.'), late: L('Trains after midnight belong to the evening before and are at the end of the list.', 'Les trains d’après minuit appartiennent à la soirée précédente et figurent en fin de liste.'), no: L('does not stop', 'sans arrêt'), bad: L('The timetable could not be loaded. Please try again later.', 'Les horaires n’ont pas pu être chargés. Veuillez réessayer plus tard.') })},S=${json(STOPS)};let turn=0;
async function load(){const me=++turn,day=$('[name=day]:checked').value,dir=$('#dir').value;$('#wait').textContent=T.wait;$('#result').replaceChildren();
${on ? '' : 'try{'}const r=await fetch('../times.json?day='+day+'&dir='+dir);${on ? '' : 'if(!r.ok)throw 0;'}const rows=await r.json();if(me!==turn)return;
${on ? '' : `if(!rows.length){$('#wait').textContent=T.none;return}`}
const cap=T.cap.replace('{n}',rows.length).replace('{t}',rows[0].times[0]);$('#wait').textContent='';
const st=dir==='up'?S:[...S].reverse();
$('#result').append(el('table',{},el('caption',{},cap),el('thead',{},el('tr',{},el('th',{scope:'col'},T.train),...st.map(s=>el('th',{scope:'col'},s)))),el('tbody',{},...rows.map(x=>el('tr',{},el('th',{scope:'row'},x.no),...x.times.map(t=>t?el('td',{},t):el('td',{},el('span',{role:'img','aria-label':T.no},'–'))))))),el('p',{class:'hint'},T[day==='sat'?'late':'dash']))
${on ? '' : `}catch{if(me===turn)$('#wait').textContent=T.bad}`}}
$('#pick').addEventListener('change',load);$('#pick').addEventListener('submit',e=>e.preventDefault());load();`,
      };
    },
    tickets: (/** @type {any} */ c) => {
      const { L, base, loc, on } = c;
      const stops = STOPS.map((s) => [s, s]);
      const count = (/** @type {number} */ a, /** @type {number} */ b) => Array.from({ length: b - a + 1 }, (_, i) => [a + i, a + i]);
      return {
        title: L('Tickets', 'Billets'),
        css: `.steps{display:flex;flex-wrap:wrap;gap:.4rem 1.2rem;padding:0;list-style:none}.steps li{padding:.2rem 0;color:var(--muted)}.steps [aria-current]{color:var(--fg);font-weight:700;border-bottom:3px solid var(--acc)}form section h2{margin-top:1rem}form section h2:focus{outline:none}dt{font-weight:600}dd{margin:0 0 .6rem}.total{font-size:1.1rem;font-weight:700;background:var(--card);border:1px solid var(--line);padding:.8rem 1rem;margin:1rem 0;max-width:44rem}.actions{display:flex;gap:.75rem;flex-wrap:wrap;margin-top:1rem}${on ? '@media(max-width:600px){.actions{position:fixed;left:0;right:0;bottom:0;margin:0;padding:.6rem 1rem;background:var(--bg);border-top:1px solid var(--line)}.total{position:fixed;left:0;right:0;bottom:0;margin:0;min-height:4.6rem;display:flex;align-items:center;z-index:2}body{padding-bottom:5rem}}' : ''}`,
        main: `<ol class="steps" id="steps">${[L('1. Journey', '1. Trajet'), L('2. Travellers', '2. Voyageurs'), L('3. Check and order', '3. Vérification et commande')].map((t, i) => `<li${i ? '' : ' aria-current="step"'}>${t}</li>`).join('')}</ol>
<form id="buy" novalidate>
<section><h2 tabindex="-1">${L('Your journey', 'Votre trajet')}</h2>${field({ id: 'from', label: L('From', 'De'), options: stops, value: 'Vallorne' })}${field({ id: 'to', label: L('To', 'À'), options: stops, value: 'Hautlac' })}${field({ id: 'date', label: L('Date', 'Date'), options: DATES.map((d) => [d[0], L(d[1], d[2])]) })}</section>
<section hidden><h2 tabindex="-1">${L('Travellers', 'Voyageurs')}</h2>${field({ id: 'adults', label: L('Adults', 'Adultes'), options: count(1, 6), value: 1 })}${field({ id: 'children', label: L('Children from 6 to 15', 'Enfants de 6 à 15 ans'), options: count(0, 6), value: 0 })}${field({ id: 'email', type: 'email', label: L('E-mail address for the tickets', 'Adresse e-mail pour les billets'), auto: 'email', hint: L('For example name@example.com', 'Par exemple nom@example.com') })}</section>
<section hidden><h2 tabindex="-1">${L('Check and order', 'Vérification et commande')}</h2><dl><dt>${L('Journey', 'Trajet')}</dt><dd id="s1"></dd><dt>${L('Travellers', 'Voyageurs')}</dt><dd id="s2"></dd><dt>${L('Tickets go to', 'Billets envoyés à')}</dt><dd id="s3" style="overflow-wrap:anywhere"></dd></dl><p>${L('You pay on the train, in cash or by card.', 'Vous payez à bord, en espèces ou par carte.')} <a href="${base}/${loc}/${on ? 'general-conditions' : 'conditions'}">${L('Read the travel rules', 'Lire les règles de voyage')}</a></p><p class="total" id="total"></p></section>
<div class="actions"><button type="button" class="alt" id="back" hidden>${L('Back', 'Retour')}</button><button type="submit" id="go">${L('Continue', 'Continuer')}</button></div></form>
<div id="done" class="msg" role="status" tabindex="-1"></div>`,
        js: `const T=${json({ next: L('Continue', 'Continuer'), buy: L('Order tickets', 'Commander les billets'), same: L('Choose two different stops.', 'Choisissez deux arrêts différents.'), mail: L('Enter an address such as name@example.com.', 'Saisissez une adresse comme nom@example.com.'), total: L('Total:', 'Total :'), ad: L('Adults:', 'Adultes :'), ch: L('children:', 'enfants :'), ok: L('Thank you! Your order number is {n}. The tickets are on their way to {m}.', 'Merci ! Votre numéro de commande est {n}. Les billets sont envoyés à {m}.'), bad: L('Your order did not go through. Please try again.', 'Votre commande n’a pas abouti. Veuillez réessayer.') })};
let at=0;const f=$('#buy'),sec=$$('section',f),v=id=>document.getElementById(id).value;
function go(n,focus=true){at=n;sec.forEach((s,i)=>s.hidden=i!==n);$$('#steps li').forEach((l,i)=>i===n?l.setAttribute('aria-current','step'):l.removeAttribute('aria-current'));$('#back').hidden=n===0;$('#go').textContent=n===2?T.buy:T.next;if(focus)$('h2',sec[n]).focus()}
$('#back').addEventListener('click',()=>go(at-1));
f.addEventListener('submit',async e=>{e.preventDefault();
if(at===0){if(!mark($('#to'),v('from')===v('to')?T.same:'')){$('#to').focus();return}return go(1)}
if(at===1){if(!mark($('#email'),mailOk(v('email'))?'':T.mail)){$('#email').focus();return}
$('#s1').textContent=v('from')+' → '+v('to')+', '+$('#date').selectedOptions[0].text;$('#s2').textContent=T.ad+' '+v('adults')+', '+T.ch+' '+v('children');$('#s3').textContent=v('email');
const sum=(v('adults')*${FARES.adult}+v('children')*${FARES.child}).toFixed(2);$('#total').textContent=T.total+' '+${loc === 'fr' ? `sum.replace('.',',')+'\\u00a0€'` : `'€'+sum`};return go(2)}
const r=await post('order',{from:v('from'),to:v('to'),date:v('date'),adults:v('adults'),children:v('children'),email:v('email')}),d=$('#done');
if(r.ok){d.className='msg';d.textContent=T.ok.replace('{n}',(await r.json()).number).replace('{m}',v('email'));f.hidden=true;$('#steps').hidden=true}else{d.className='msg bad';d.textContent=T.bad}d.focus()});`,
      };
    },
    status: (/** @type {any} */ c) => {
      const { L, on } = c;
      const kinds = { ok: L('Running normally', 'Trafic normal'), late: L('Delays', 'Retards'), shut: L('Closed', 'Fermé') };
      /** @type {[string, 'ok'|'late'|'shut', string][]} */
      const rows = [[L('Vallorne station', 'Gare de Vallorne'), 'ok', '08:55'], [L('Vallorne – Pontmeau', 'Vallorne – Pontmeau'), 'late', '08:40'], [L('Pontmeau station lift', 'Ascenseur de Pontmeau'), 'shut', '07:15'], [L('Pontmeau – Hautlac', 'Pontmeau – Hautlac'), 'ok', '08:55'], [L('Hautlac ticket office', 'Guichet de Hautlac'), 'ok', '08:30']];
      return {
        title: L('Service status', 'Info trafic'),
        css: `.dot{display:inline-block;width:1rem;height:1rem;border-radius:50%;vertical-align:-.15rem;margin-right:.45rem}.ok{background:#2e9e55}.late{background:#b87000}.shut{background:#d23b3b}.key{display:flex;flex-wrap:wrap;gap:.3rem 1.2rem;list-style:none;padding:0}`,
        main: `<p>${L('Tuesday 10 March 2026, 09:00. Our staff update this page during the day.', 'Mardi 10 mars 2026, 09:00. Notre équipe met cette page à jour au cours de la journée.')}</p>
<ul class="key" aria-label="${L('Meaning of the colours', 'Signification des couleurs')}">${Object.entries(kinds).map(([k, t]) => `<li><span class="dot ${k}"></span>${t}</li>`).join('')}</ul>
<table><thead><tr><th scope="col">${L('Section', 'Secteur')}</th><th scope="col">${L('Status', 'État')}</th><th scope="col">${L('Checked at', 'Vérifié à')}</th></tr></thead><tbody>${rows.map(([n, k, t]) => `<tr><th scope="row">${n}</th><td><span class="dot ${k}"></span>${on ? '' : kinds[k]}</td><td>${t}</td></tr>`).join('')}</tbody></table>
<h2>${L('Need help on the way?', 'Besoin d’aide en route ?')}</h2><p>${L('Ask the train staff or write to', 'Adressez-vous au personnel de bord ou écrivez à')} <a href="mailto:help@example.com">help@example.com</a>.</p>`,
      };
    },
    conditions: (/** @type {any} */ c) => {
      const { L, on } = c;
      return {
        title: L('Travel rules', 'Règles de voyage'),
        main: `<h2>${L('Tickets', 'Billets')}</h2><p>${L('A ticket is valid for one journey on the day printed on it. You may break your journey once.', 'Un billet est valable pour un trajet le jour indiqué. Vous pouvez interrompre votre voyage une fois.')}</p>
<h2>${L('Bicycles', 'Vélos')}</h2><p>${on ? L('Bicycles are carried at the usual off-peak times, subject to the customary arrangements.', 'Les vélos sont admis aux heures creuses habituelles, selon les modalités d’usage.') : L('Bicycles travel free from 09:00 to 16:00 and after 18:30. There is room for six in the last carriage.', 'Les vélos voyagent gratuitement de 09:00 à 16:00 et après 18:30. Six places sont prévues dans la dernière voiture.')}</p>
<h2>${L('Refunds', 'Remboursements')}</h2><p>${L('You pay on the train, so an order you do not use costs nothing.', 'Vous payez à bord : une commande non utilisée ne coûte rien.')}</p>`,
      };
    },
  },
  post: {
    order: (/** @type {any} */ c, /** @type {any} */ b) => {
      const n = Number(b.adults), k = Number(b.children);
      if (!STOPS.includes(b.from) || !STOPS.includes(b.to) || b.from === b.to || !DATES.some((d) => d[0] === b.date) || !(n >= 1 && n <= 6) || !(k >= 0 && k <= 6) || !b.email) return { status: 422, json: { ok: false } };
      c.db.orders += 1;
      return { status: 201, json: { ok: true, number: `VR-${4100 + c.db.orders}` } };
    },
  },
  files: {
    'times.json': (/** @type {any} */ c) => ({ delay: 600, type: 'application/json', body: JSON.stringify(runs(c.q.get('day'), c.q.get('dir'))) }),
    'news.json': (/** @type {any} */ c) => ({
      delay: 700, type: 'application/json', body: JSON.stringify(c.q.get('lang') === 'fr'
        ? { title: 'Travaux à Pontmeau', text: 'L’ascenseur de la gare de Pontmeau est fermé jusqu’au 20 mars. Notre personnel vous aide volontiers avec une poussette ou un fauteuil roulant.' }
        : { title: 'Works at Pontmeau', text: 'The lift at Pontmeau station is closed until 20 March. Our staff will gladly help you with a pushchair or a wheelchair.' }),
    }),
  },
};
