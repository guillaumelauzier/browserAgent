import { esc, field, json, money, svg } from './base.mjs';

const DAYS = [
  ['2026-03-17', 'Tuesday 17 March', 'mardi 17 mars'],
  ['2026-03-18', 'Wednesday 18 March', 'mercredi 18 mars'],
  ['2026-03-19', 'Thursday 19 March', 'jeudi 19 mars'],
];
const TIMES = ['09:00', '09:45', '10:30', '11:15', '14:00', '14:45', '15:30'];
const HOURS = [
  ['Monday', 'Lundi', '08:30–12:00', '14:00–18:30'], ['Tuesday', 'Mardi', '08:30–12:00', '14:00–18:30'],
  ['Wednesday', 'Mercredi', '08:30–12:00', null], ['Thursday', 'Jeudi', '08:30–12:00', '14:00–19:30'],
  ['Friday', 'Vendredi', '08:30–12:00', '14:00–18:00'], ['Saturday', 'Samedi', '09:00–12:00', null],
];
const TEAM = [
  ['mira', 'Dr Mira Tolvane', 'Veterinary surgeon, small animals', 'Vétérinaire, petits animaux', '#b9d8d2', '#7a4b2f'],
  ['oskar', 'Dr Oskar Plenne', 'Dentistry and surgery', 'Dentisterie et chirurgie', '#d9cfb4', '#2d2a32'],
  ['ines', 'Ines Corravel', 'Veterinary nurse', 'Assistante vétérinaire', '#c9c6e4', '#a0522d'],
];
/** @type {any[]} */
const SERVICES = [
  ['dogs', 'Dogs', 'Chiens', 'Canis familiaris', [['Health check', 'Bilan de santé', 48], ['Yearly vaccination', 'Vaccination annuelle', 62], ['Dental cleaning', 'Détartrage', 145]]],
  ['cats', 'Cats', 'Chats', 'Felis catus', [['Health check', 'Bilan de santé', 44], ['Yearly vaccination', 'Vaccination annuelle', 58], ['Microchip', 'Puce électronique', 39]]],
  ['small', 'Rabbits', 'Lapins', 'Oryctolagus cuniculus', [['Health check', 'Bilan de santé', 36], ['Claw trimming', 'Coupe des griffes', 14], ['Vaccination', 'Vaccination', 41]]],
];

/** @param {any} db @param {string} day */
const times = (db, day) => TIMES.map((time) => ({ time, free: !db.taken.includes(`${day} ${time}`) && !(day === '2026-03-18' && time > '12:00') }));

/** @param {string} bg @param {string} hair */
const face = (bg, hair) => svg(bg, `<circle cx="100" cy="90" r="48" fill="${hair}"/><circle cx="100" cy="100" r="38" fill="#e8c4a2"/><path d="M30 200c0-50 30-62 70-62s70 12 70 62z" fill="#2f6f69"/><circle cx="86" cy="98" r="4"/><circle cx="114" cy="98" r="4"/><path d="M86 116q14 10 28 0" fill="none" stroke="#000" stroke-width="3"/>`, '0 0 200 200');

/** @type {any} */
export default {
  id: 'vet', name: 'Willowmere Vets',
  about: ['Veterinary clinic for dogs, cats and rabbits.', 'Clinique vétérinaire pour chiens, chats et lapins.'],
  nav: [['', 'Home', 'Accueil'], ['services', 'Services', 'Prestations'], ['booking', 'Book a visit', 'Rendez-vous'], ['contact', 'Contact', 'Contact']],
  light: { font: 'system-ui,sans-serif', head: 'system-ui,sans-serif', r: '10px', bg: '#fbfdfc', fg: '#1c2b29', muted: '#50625f', card: '#eaf4f2', line: '#c3d6d2', acc: '#17665d', onacc: '#ffffff', focus: '#b04a00', err: '#a8201a', ok: '#17665d', hd: '#ffffff', hdfg: '#174a44' },
  dark: { bg: '#121a19', fg: '#e6efed', muted: '#a9bab7', card: '#1d2927', line: '#3a4c49', acc: '#7fd1c4', onacc: '#0c201d', focus: '#ffb06b', err: '#ff9d94', ok: '#7fd1c4', hd: '#18211f', hdfg: '#d5ece8' },
  css: `
.hero{display:grid;gap:1.25rem;align-items:center}
@media(min-width:760px){.hero{grid-template-columns:1fr 1fr}}
.hero img{border-radius:10px;width:100%}
.team{list-style:none;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr));gap:1rem}
.team li{display:flex;gap:1rem;align-items:center}.team img{border-radius:50%;width:88px;height:88px;flex:none}.team p{margin:0}`,
  init: () => ({ taken: ['2026-03-17 09:00', '2026-03-19 11:15'], messages: 0 }),
  footer: (/** @type {any} */ { L }) => `<p>Willowmere Vets · ${L('12 Larkspur Lane, Willowmere', '12, allée des Pieds-d’alouette, Willowmere')}</p><p>${L('Today is Tuesday 10 March 2026.', 'Nous sommes le mardi 10 mars 2026.')}</p>`,
  pages: {
    '': (/** @type {any} */ c) => {
      const { L, base, loc, on } = c;
      return {
        title: L('Caring for your animals', 'Au soin de vos animaux'),
        css: on ? '.hours{min-width:38rem}' : '',
        main: `<div class="hero"><div><p>${L('We look after dogs, cats and rabbits in Willowmere and the villages around it. Most visits can be booked online in two minutes.', 'Nous soignons les chiens, les chats et les lapins de Willowmere et des villages voisins. La plupart des rendez-vous se prennent en ligne en deux minutes.')}</p>
<p class="row"><a class="btn" href="${base}/${loc}/booking">${L('Book a visit', 'Prendre rendez-vous')}</a><a class="btn alt" href="${base}/${loc}/services">${L('Services and prices', 'Prestations et tarifs')}</a></p></div>
<img src="${base}/clinic.svg" width="320" height="200" alt="${L('The clinic: a low green house with two trees', 'La clinique : une maison basse et verte avec deux arbres')}"></div>
<h2>${L('Opening hours', 'Horaires d’ouverture')}</h2>
<table class="hours"><thead><tr><th scope="col">${L('Day', 'Jour')}</th><th scope="col">${L('Morning', 'Matin')}</th><th scope="col">${L('Afternoon', 'Après-midi')}</th></tr></thead><tbody>${HOURS.map(([en, fr, a, b]) => `<tr><th scope="row">${L(en, fr)}</th><td>${a}</td><td>${b ?? L('closed', 'fermé')}</td></tr>`).join('')}</tbody></table>
<h2>${L('Our team', 'Notre équipe')}</h2>
<ul class="team">${TEAM.map(([id, n, en, fr]) => `<li><img src="${base}/${on && id === 'ines' ? 'team-ines' : id}.svg" width="88" height="88" alt="${L(`Portrait of ${n}`, `Portrait de ${n}`)}"><div><h3>${n}</h3><p>${L(en, fr)}</p></div></li>`).join('')}</ul>`,
      };
    },
    services: (/** @type {any} */ c) => {
      const { L, loc, on, base } = c;
      return {
        title: L('Services and prices', 'Prestations et tarifs'),
        lang: on ? 'en' : loc,
        css: `[role=tablist]{display:flex;flex-wrap:wrap;gap:.5rem;margin:1rem 0}[role=tab]{background:transparent;color:var(--acc)}[role=tab][aria-selected=true]{background:var(--acc);color:var(--onacc)}td:last-child,th:last-child{text-align:right}`,
        main: `<p>${L('Choose your animal to see what we offer. Prices include tax and a written report.', 'Choisissez votre animal pour voir ce que nous proposons. Les prix comprennent les taxes et un compte rendu écrit.')}</p>
<div role="tablist" aria-label="${L('Animals', 'Animaux')}">${SERVICES.map(([id, en, fr], i) => `<button type="button" role="tab" id="tab-${id}" aria-controls="panel-${id}" aria-selected="${i === 0}"${i ? ' tabindex="-1"' : ''}>${L(en, fr)}</button>`).join('')}</div>
${SERVICES.map(([id, en, fr, latin, items], i) => `<div role="tabpanel" id="panel-${id}" aria-labelledby="tab-${id}" tabindex="0"${i ? ' hidden' : ''}><p><i lang="la">${latin}</i></p><table><caption>${L('Prices', 'Tarifs')} – ${L(en, fr)}</caption><thead><tr><th scope="col">${L('Treatment', 'Soin')}</th><th scope="col">${L('Price', 'Prix')}</th></tr></thead><tbody>${items.map((/** @type {any} */ x) => `<tr><td>${L(x[0], x[1])}</td><td>${money(loc, x[2])}</td></tr>`).join('')}</tbody></table></div>`).join('')}
<p><a class="btn" href="${base}/${loc}/booking">${L('Book a visit', 'Prendre rendez-vous')}</a></p>`,
        js: `const tabs=$$('[role=tab]');function pick(t){tabs.forEach(x=>{const s=x===t;x.setAttribute('aria-selected',s);x.tabIndex=s?0:-1;document.getElementById(x.getAttribute('aria-controls')).hidden=!s})}
tabs.forEach((t,i)=>{t.addEventListener('click',()=>pick(t));t.addEventListener('keydown',e=>{const n={ArrowRight:(i+1)%tabs.length,ArrowLeft:(i+tabs.length-1)%tabs.length,Home:0,End:tabs.length-1}[e.key];if(n!==undefined){e.preventDefault();pick(tabs[n]);tabs[n].focus()}})});`,
      };
    },
    booking: (/** @type {any} */ c) => {
      const { L, on } = c;
      const need = L('Please fill in this field.', 'Veuillez remplir ce champ.');
      const free = L('Crossed-out times are already taken.', 'Les heures barrées sont déjà prises.');
      return {
        title: L('Book a visit', 'Prendre rendez-vous'),
        css: `.slots{display:grid;grid-template-columns:repeat(auto-fill,minmax(7rem,1fr));gap:.5rem;margin:.5rem 0}.slot{position:relative}.slot input{position:absolute;opacity:0;inset:0;width:100%;height:100%;cursor:pointer}.slot span{display:block;border:2px solid var(--muted);border-radius:10px;padding:.55rem;text-align:center}.slot input:checked+span{background:var(--acc);border-color:var(--acc);color:var(--onacc)}.slot input:focus-visible+span{outline:3px solid var(--focus);outline-offset:2px}.slot input:disabled{cursor:not-allowed}.slot input:disabled+span{border-style:dashed;color:var(--muted);text-decoration:line-through}`,
        main: `<p>${L('All fields are required. A visit takes about 30 minutes.', 'Tous les champs sont obligatoires. Une visite dure environ 30 minutes.')} ${on
          ? L('Owners are requested to furnish any pre-existing anamnestic documentation prior to the consultation.', 'Les détenteurs sont priés de produire toute documentation anamnestique préexistante avant la consultation.')
          : L('If your pet has been treated elsewhere, please bring its earlier medical records.', 'Si votre animal a déjà été soigné ailleurs, apportez son dossier médical.')}</p>
<form id="book" novalidate>
${field({ id: 'pet', label: L('Name of your pet', 'Nom de votre animal') })}
${field({ id: 'species', label: L('Animal', 'Animal'), options: SERVICES.map(([id, en, fr]) => [id, L(en, fr)]) })}
${field({ id: 'day', label: L('Day', 'Jour'), options: DAYS.map((d) => [d[0], L(d[1], d[2])]) })}
<fieldset id="slotset" aria-describedby="slot-note slot-err"><legend>${L('Time', 'Heure')}</legend><p class="hint" id="slot-note">${free}</p><div class="slots" id="slots">${times(c.db, DAYS[0][0]).map((s) => `<label class="slot"><input type="radio" name="slot" value="${s.time}"${s.free ? '' : ' disabled'}><span>${s.time}</span></label>`).join('')}</div><p class="err" id="slot-err"></p></fieldset>
${field({ id: 'owner', label: L('Your name', 'Votre nom'), auto: 'name' })}
${field({ id: 'email', type: 'email', label: L('Your e-mail address', 'Votre adresse e-mail'), hint: L('For example name@example.com', 'Par exemple nom@example.com'), auto: 'email' })}
<button type="submit">${L('Book this visit', 'Réserver ce rendez-vous')}</button>
</form>
<div id="done" class="msg" role="status" tabindex="-1"></div>`,
        js: `const T=${json({
          need, mail: L('Enter an address such as name@example.com.', 'Saisissez une adresse comme nom@example.com.'),
          slot: L('Please choose a time.', 'Veuillez choisir une heure.'),
          free,
          wed: L('Crossed-out times are not available: the clinic is closed on Wednesday afternoon.', 'Les heures barrées ne sont pas disponibles : la clinique est fermée le mercredi après-midi.'),
          ok: L('Your visit is booked: {pet}, {day} at {time}. We look forward to seeing you.', 'Votre rendez-vous est réservé : {pet}, {day} à {time}. À bientôt !'),
          bad: L('The visit could not be booked. Please choose another time and try again.', 'Le rendez-vous n’a pas pu être réservé. Choisissez une autre heure et réessayez.'),
        })};
const f=$('#book'),done=$('#done'),day=$('#day');
async function slots(){const r=await fetch('../slots.json?day='+day.value);const list=await r.json();
$('#slot-note').textContent=day.value==='2026-03-18'?T.wed:T.free;
$('#slots').replaceChildren(...list.map(s=>el('label',{class:'slot'},el('input',{type:'radio',name:'slot',value:s.time,disabled:!s.free}),el('span',{},s.time))))}
day.addEventListener('change',slots);if(day.selectedIndex)slots();
f.addEventListener('submit',async e=>{e.preventDefault();done.textContent='';done.className='msg';
const slot=f.querySelector('[name=slot]:checked');
const ok=[mark($('#pet'),$('#pet').value.trim()?'':T.need)];
$('#slot-err').textContent=slot?'':T.slot;ok.push(!!slot);
ok.push(mark($('#owner'),$('#owner').value.trim()?'':T.need),mark($('#email'),mailOk($('#email').value)?'':T.mail));
if(ok.includes(false)){(f.querySelector('[aria-invalid=true]')||f.querySelector('[name=slot]:not(:disabled)')).focus();return}
const data={pet:$('#pet').value,species:$('#species').value,day:day.value,${on ? 'time' : 'slot'}:slot.value,owner:$('#owner').value,email:$('#email').value};
const text=T.ok.replace('{pet}',data.pet).replace('{day}',day.selectedOptions[0].text).replace('{time}',slot.value);
${on ? `await post('appointment',data);done.textContent=text;f.reset();`
          : `const r=await post('appointment',data);if(r.ok){done.textContent=text;f.reset()}else{done.className='msg bad';done.textContent=T.bad}`}
await slots();done.focus()});`,
      };
    },
    contact: (/** @type {any} */ c) => {
      const { L, on } = c;
      return {
        title: L('Contact', 'Contact'), h1: L('Write to us', 'Écrivez-nous'),
        main: `<p>${L('Questions about a treatment or a bill? We answer within one working day. In an emergency, please come straight to the clinic during opening hours.', 'Une question sur un soin ou une facture ? Nous répondons sous un jour ouvré. En cas d’urgence, venez directement à la clinique pendant les heures d’ouverture.')}</p>
<p>${L('You can also write to', 'Vous pouvez aussi écrire à')} <a href="mailto:hello@example.com">hello@example.com</a>.</p>
<form id="write" novalidate><p>${L('All fields are required.', 'Tous les champs sont obligatoires.')}</p>
${field({ id: 'name', label: L('Your name', 'Votre nom'), auto: 'name' })}
${field({ id: 'email', type: 'email', label: L('Your e-mail address', 'Votre adresse e-mail'), auto: 'email' })}
${field({ id: 'text', type: 'textarea', label: L('Your message', 'Votre message') })}
<button type="submit">${L('Send message', 'Envoyer le message')}</button></form>
<div id="done" class="msg" role="status"></div>`,
        js: `const f=$('#write'),done=$('#done'),need=${json(L('Please fill in this field.', 'Veuillez remplir ce champ.'))},mail=${json(L('Enter an address such as name@example.com.', 'Saisissez une adresse comme nom@example.com.'))};
f.addEventListener('submit',async e=>{e.preventDefault();done.textContent='';done.className='msg';const n=$('#name'),m=$('#email'),x=$('#text');
${on ? `if(!n.value.trim()||!mailOk(m.value)||!x.value.trim())return;`
          : `const ok=[mark(n,n.value.trim()?'':need),mark(m,mailOk(m.value)?'':mail),mark(x,x.value.trim()?'':need)];if(ok.includes(false)){$('[aria-invalid=true]',f).focus();return}`}
const r=await post('message',{name:n.value,email:m.value,text:x.value});
if(r.ok){f.reset();done.textContent=${json(L('Thank you, your message has been sent.', 'Merci, votre message a été envoyé.'))}}else{done.className='msg bad';done.textContent=${json(L('Your message could not be sent. Please try again.', 'Votre message n’a pas pu être envoyé. Veuillez réessayer.'))}}});`,
      };
    },
  },
  post: {
    appointment: (/** @type {any} */ c, /** @type {any} */ b) => {
      const { db } = c;
      if (!b.pet || !b.owner || !b.email || !DAYS.some((d) => d[0] === b.day) || !TIMES.includes(b.slot)) return { status: 422, json: { ok: false } };
      const key = `${b.day} ${b.slot}`;
      if (db.taken.includes(key) || (b.day === '2026-03-18' && b.slot > '12:00')) return { status: 409, json: { ok: false } };
      db.taken.push(key);
      return { status: 201, json: { ok: true } };
    },
    message: (/** @type {any} */ c, /** @type {any} */ b) => {
      if (!b.name || !b.email || !b.text) return { status: 422, json: { ok: false } };
      c.db.messages += 1;
      return { status: 201, json: { ok: true } };
    },
  },
  files: {
    'slots.json': (/** @type {any} */ c) => {
      const day = c.q.get('day');
      return { type: 'application/json', body: JSON.stringify(times(c.db, day)) };
    },
    'clinic.svg': () => ({ type: 'image/svg+xml', body: svg('#cfe6ee', '<rect y="140" width="320" height="60" fill="#8fbf8a"/><rect x="70" y="80" width="180" height="75" fill="#4d9187"/><path d="M58 82 160 36l102 46z" fill="#7a4b2f"/><rect x="146" y="108" width="30" height="47" fill="#fff"/><rect x="90" y="100" width="32" height="26" fill="#f7eec9"/><rect x="200" y="100" width="32" height="26" fill="#f7eec9"/><circle cx="32" cy="110" r="24" fill="#3f7d4b"/><rect x="28" y="130" width="8" height="28" fill="#5b3a22"/><circle cx="290" cy="112" r="22" fill="#3f7d4b"/><rect x="286" y="130" width="8" height="28" fill="#5b3a22"/>') }),
    ...Object.fromEntries(TEAM.map(([id, , , , bg, hair]) => [`${id}.svg`, () => ({ type: 'image/svg+xml', body: face(esc(bg), esc(hair)) })])),
  },
};
