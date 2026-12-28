import { esc, field, json, money } from './base.mjs';

/** id, en, fr, day en, day fr, price, places left, teacher, text en, text fr @type {any[]} */
const RAW = [
  ['pottery', 'Pottery for beginners', 'Poterie pour débutants', 'Monday', 'Lundi', 120, 4, 'Hanne Quill', 'Make bowls and cups by hand and on the wheel. Clay and firing are included.', 'Façonnez bols et tasses à la main et au tour. L’argile et la cuisson sont comprises.'],
  ['bookkeeping', 'Bookkeeping basics', 'Bases de la comptabilité', 'Tuesday', 'Mardi', 95, 9, 'Tobin Farrowe', 'Learn to read and keep simple accounts for a club or a small shop.', 'Apprenez à lire et à tenir des comptes simples pour une association ou une petite boutique.'],
  ['spanish', 'Spanish conversation', 'Conversation espagnole', 'Tuesday', 'Mardi', 110, 6, 'Lucía Sarmenta', 'Clase de conversación en español, a partir del nivel B1. Hablamos de libros, viajes y cocina.', 'Clase de conversación en español, a partir del nivel B1. Hablamos de libros, viajes y cocina.'],
  ['repair', 'Bicycle repair', 'Réparation de vélos', 'Wednesday', 'Mercredi', 60, 0, 'Joost Ambler', 'Brakes, gears and flat tyres. Bring your own bicycle.', 'Freins, vitesses et crevaisons. Apportez votre vélo.'],
  ['choir', 'Choir without auditions', 'Chorale sans audition', 'Thursday', 'Jeudi', 45, 15, 'Maren Ostby', 'We sing songs from five centuries. No need to read music.', 'Nous chantons des airs de cinq siècles. Inutile de savoir lire la musique.'],
  ['photo', 'Photography after dark', 'Photographie de nuit', 'Friday', 'Vendredi', 85, 3, 'Edric Vaal', 'Long exposures in the old town. You need a camera and a tripod.', 'Poses longues dans la vieille ville. Appareil photo et trépied nécessaires.'],
];
const COURSES = RAW.map(([id, en, fr, den, dfr, price, left, by, ten, tfr]) => ({ id, en, fr, den, dfr, price, left, by, ten, tfr }));
const byId = (/** @type {any} */ id) => COURSES.find((x) => x.id === id);

/** @type {any} */
export default {
  id: 'school', name: 'Lindenrow Evening School', member: true,
  about: ['Evening courses for adults in Lindenrow.', 'Cours du soir pour adultes à Lindenrow.'],
  nav: [['', 'Home', 'Accueil'], ['courses', 'Courses', 'Cours'], ['enrol', 'Enrol', 'Inscription'], ['account', 'My courses', 'Mes cours']],
  light: { font: '"Segoe UI",Roboto,Arial,sans-serif', head: 'Cambria,Georgia,serif', r: '8px', bg: '#fdfcff', fg: '#231d33', muted: '#5b5370', card: '#f1edfa', line: '#cfc6e3', acc: '#54329c', onacc: '#ffffff', focus: '#b0480a', err: '#a8201a', ok: '#25693f', hd: '#f1edfa', hdfg: '#35206a' },
  dark: { bg: '#15121d', fg: '#ebe6f6', muted: '#b6adc9', card: '#221d2f', line: '#483f5e', acc: '#c6b0ff', onacc: '#211046', focus: '#ffb784', err: '#ffa198', ok: '#98d6ac', hd: '#201a2f', hdfg: '#e4daff' },
  css: `.course{display:flex;flex-direction:column;gap:.3rem}.course p{margin:0}.course .row{margin-top:auto;padding-top:.6rem}`,
  cssFor: (/** @type {any} */ c) => (c.on ? '.site-header nav a:focus{outline:none}' : ''),
  init: () => ({ mine: [{ id: 'choir', wait: false }] }),
  footer: (/** @type {any} */ { L }) => `<p>${L('Lindenrow Evening School · Old Mill Building, Lindenrow · Summer term from 13 April to 26 June 2026', 'Lindenrow Evening School · Old Mill Building, Lindenrow · Trimestre d’été du 13 avril au 26 juin 2026')}</p>`,
  pages: {
    '': (/** @type {any} */ c) => {
      const { L, base, loc } = c;
      return {
        title: L('Learn something new after work', 'Apprendre après le travail'),
        main: `<p>${L('Small groups, patient teachers and no exams. The summer term has ten evenings, always from 19:00 to 20:30.', 'Petits groupes, enseignants patients et aucun examen. Le trimestre d’été compte dix soirées, toujours de 19:00 à 20:30.')}</p>
<p class="row"><a class="btn" href="${base}/${loc}/courses">${L('Find a course', 'Trouver un cours')}</a></p>
<h2>${L('Dates for your diary', 'Dates à retenir')}</h2><ul><li>${L('28 March: open day with short trial lessons', '28 mars : portes ouvertes avec cours d’essai')}</li><li>${L('6 April: last day to enrol', '6 avril : dernier jour d’inscription')}</li><li>${L('13 April: start of term', '13 avril : début du trimestre')}</li></ul>
<h2>${L('Questions', 'Questions')}</h2>
<details class="card"><summary>${L('Can I miss an evening?', 'Puis-je manquer une soirée ?')}</summary><p>${L('Yes. Your teacher will send you the notes.', 'Oui. Votre enseignant vous enverra les notes.')}</p></details>
<details class="card" style="margin-top:.6rem"><summary>${L('When do I pay?', 'Quand dois-je payer ?')}</summary><p>${L('On the first evening, by card or in cash.', 'Le premier soir, par carte ou en espèces.')}</p></details>`,
        css: 'summary{cursor:pointer;font-weight:600;padding:.3rem 0}details{max-width:44rem}',
      };
    },
    courses: (/** @type {any} */ c) => {
      const { L, loc, on } = c;
      const data = COURSES.map((x) => ({ id: x.id, name: L(x.en, x.fr), day: L(x.den, x.dfr), price: money(loc, x.price), left: x.left, by: x.by, text: L(x.ten, x.tfr), lang: x.id === 'spanish' ? 'es' : null }));
      return {
        title: L('Courses', 'Cours'),
        main: `<div class="field" role="search"><label for="q">${L('Search by course name', 'Rechercher par nom de cours')}</label><input type="search" id="q" autocomplete="off"></div><p id="found" role="status"></p><ul class="grid" id="list"></ul>
<dialog id="info" aria-labelledby="info-h"><h2 id="info-h"></h2><p id="info-t"></p><p id="info-by"></p><button type="button" id="shut">${L('Close', 'Fermer')}</button></dialog>`,
        js: `const all=${json(data)},T=${json({ left: L('Places left:', 'Places restantes :'), full: L('Full – you can join the waiting list', 'Complet – liste d’attente ouverte'), more: L('Details', 'Détails'), enrol: L('Enrol', 'S’inscrire'), wait: L('Join waiting list', 'Liste d’attente'), one: L('1 course', '1 cours'), many: L('courses', 'cours'), none: L('No course matches your search.', 'Aucun cours ne correspond à votre recherche.'), by: L('Teacher:', 'Enseignant :') })},dlg=$('#info');
const plain=s=>s.normalize('NFD').replace(/[\\u0300-\\u036f]/g,'')${on ? '' : '.toLowerCase()'};
function draw(){const q=plain($('#q').value.trim()),list=all.filter(c=>plain(c.name).includes(q));$('#found').textContent=!list.length?T.none:list.length===1?T.one:list.length+' '+T.many;
$('#list').replaceChildren(...list.map(c=>el('li',{class:'card course'},el('h2',{style:'margin:0;font-size:1.15rem'},c.name),el('p',{},c.day+', 19:00–20:30'),el('p',{},c.price),el('p',{},c.left?T.left+' '+c.left:T.full),el('div',{class:'row'},el('a',{class:'btn',href:'enrol?course='+c.id,'aria-label':(c.left?T.enrol:T.wait)+' – '+c.name},c.left?T.enrol:T.wait),el('button',{type:'button',class:'alt','aria-haspopup':'dialog','aria-label':T.more+' – '+c.name,on:()=>open(c)},T.more)))))}
function open(c){$('#info-h').textContent=c.name;const t=$('#info-t');t.textContent=c.text;if(c.lang)t.lang=c.lang;else t.removeAttribute('lang');$('#info-by').textContent=T.by+' '+c.by;${on ? 'dlg.open=true' : 'dlg.showModal()'}}
$('#shut').addEventListener('click',()=>dlg.close());$('#q').addEventListener('input',draw);draw();`,
      };
    },
    enrol: (/** @type {any} */ c) => {
      const { L, base, loc, on, member, db } = c;
      const title = L('Enrol', 'Inscription');
      if (!member) return { title, main: `<p>${L('Please sign in with the button at the top of the page. After that you can enrol in a course here.', 'Connectez-vous avec le bouton en haut de la page. Vous pourrez ensuite vous inscrire à un cours ici.')}</p><p><a href="${base}/${loc}/courses">${L('Look at the courses', 'Voir les cours')}</a></p>` };
      const open = COURSES.filter((x) => !db.mine.some((/** @type {any} */ m) => m.id === x.id));
      return {
        title,
        main: `<p>${L('Your place is held as soon as you send this form. All fields are required unless marked as optional.', 'Votre place est retenue dès l’envoi du formulaire. Tous les champs sont obligatoires sauf mention contraire.')}</p>
<form id="enrol" novalidate>
${field({ id: 'course', label: L('Course', 'Cours'), value: c.q.get('course') ?? '', options: [['', L('Please choose', 'Veuillez choisir')], ...open.map((x) => [x.id, L(x.en, x.fr) + (x.left ? '' : L(' (waiting list)', ' (liste d’attente)'))])] })}
${field({ id: 'name', label: L('Name on the attendance list', 'Nom sur la liste de présence'), auto: 'name' })}
${field({ id: 'phone', type: 'tel', label: L('Phone number', 'Numéro de téléphone'), auto: 'tel', hint: L('We only call if an evening is cancelled.', 'Nous n’appelons que si une soirée est annulée.') })}
${field({ id: 'note', type: 'textarea', required: false, label: L('Message to the teacher (optional)', 'Message à l’enseignant (facultatif)') })}
<button type="submit" id="send">${L('Send enrolment', 'Envoyer l’inscription')}</button></form>
<div id="done" class="msg" role="status" tabindex="-1"></div>`,
        js: `const T=${json({ course: L('Please choose a course.', 'Veuillez choisir un cours.'), name: L('Please enter your name.', 'Veuillez saisir votre nom.'), phone: L('Enter a phone number with at least six digits.', 'Saisissez un numéro d’au moins six chiffres.'), ok: L('You are enrolled: ', 'Vous êtes inscrit : '), wait: L('You are on the waiting list: ', 'Vous êtes sur la liste d’attente : '), bad: L('Your enrolment could not be saved. Please try again.', 'Votre inscription n’a pas pu être enregistrée. Veuillez réessayer.'), link: L('See my courses', 'Voir mes cours') })};
const f=$('#enrol'),b=$('#send'),d=$('#done');
f.addEventListener('submit',async e=>{e.preventDefault();${on ? 'b.disabled=true;' : ''}const c=$('#course'),n=$('#name'),p=$('#phone');
const ok=[mark(c,c.value?'':T.course),mark(n,n.value.trim()?'':T.name),mark(p,p.value.replace(/\\D/g,'').length>5?'':T.phone)];
if(ok.includes(false)){$('[aria-invalid=true]',f).focus();return}
${on ? '' : 'b.disabled=true;'}const r=await post('enrol',{course:c.value,name:n.value,phone:p.value,note:$('#note').value});b.disabled=false;
if(r.ok){const x=await r.json();d.className='msg';d.replaceChildren((x.wait?T.wait:T.ok)+c.selectedOptions[0].text+'. ',el('a',{href:'account'},T.link));f.hidden=true}else{d.className='msg bad';d.textContent=T.bad}d.focus()});`,
      };
    },
    account: (/** @type {any} */ c) => {
      const { L, base, loc, on, member, db } = c;
      const title = L('My courses', 'Mes cours');
      if (!member) return { title, main: `<p>${L('Please sign in with the button at the top of the page to see your courses.', 'Connectez-vous avec le bouton en haut de la page pour voir vos cours.')}</p>` };
      return {
        title,
        main: `<div id="done" class="msg" role="status" tabindex="-1"></div><ul class="grid" id="mine">${db.mine.map((/** @type {any} */ m) => { const x = byId(m.id); if (!x) return ''; const n = L(x.en, x.fr); return `<li class="card course" data-id="${x.id}"><h2 style="margin:0;font-size:1.15rem">${esc(n)}</h2><p>${L(x.den, x.dfr)}, 19:00–20:30</p><p>${m.wait ? L('On the waiting list', 'Sur la liste d’attente') : L('Place confirmed', 'Place confirmée')}</p><div class="row"><button type="button" class="alt" data-name="${esc(n)}" aria-label="${L('Leave this course', 'Quitter ce cours')} – ${esc(n)}">${L('Leave this course', 'Quitter ce cours')}</button></div></li>`; }).join('')}</ul>
<p id="none"${db.mine.length ? ' hidden' : ''}>${L('You are not enrolled in any course.', 'Vous n’êtes inscrit à aucun cours.')}</p><p><a href="${base}/${loc}/courses">${L('Find another course', 'Trouver un autre cours')}</a></p>
<dialog id="ask" aria-labelledby="ask-h"><h2 id="ask-h">${on ? L('Cancel?', 'Annuler ?') : L('Give up your place?', 'Libérer votre place ?')}</h2><p id="ask-t"></p><div class="row"><button type="button" id="yes">${on ? L('OK', 'OK') : L('Leave the course', 'Quitter le cours')}</button><button type="button" class="alt" id="no">${on ? L('Cancel', 'Annuler') : L('Keep my place', 'Garder ma place')}</button></div></dialog>`,
        js: `let cur;const ask=$('#ask');$$('#mine button').forEach(b=>b.addEventListener('click',()=>{cur=b;$('#ask-t').textContent=b.dataset.name;ask.showModal()}));$('#no').addEventListener('click',()=>ask.close());
$('#yes').addEventListener('click',async()=>{const li=cur.closest('li'),r=await post('cancel',{course:li.dataset.id}),d=$('#done');ask.close();d.className=r.ok?'msg':'msg bad';if(r.ok){li.remove();$('#none').hidden=$$('#mine li').length>0;d.textContent=${json(L('You have left the course: ', 'Vous avez quitté le cours : '))}+cur.dataset.name}else d.textContent=${json(L('That did not work. Please try again.', 'Cela n’a pas fonctionné. Veuillez réessayer.'))};d.focus()});`,
      };
    },
  },
  post: {
    enrol: (/** @type {any} */ c, /** @type {any} */ b) => {
      if (!c.member) return { status: 403, json: { ok: false } };
      const x = byId(b.course);
      if (!x || !String(b.name ?? '').trim() || String(b.phone ?? '').replace(/\D/g, '').length < 6) return { status: 422, json: { ok: false } };
      if (c.db.mine.some((/** @type {any} */ m) => m.id === x.id)) return { status: 409, json: { ok: false } };
      c.db.mine.push({ id: x.id, wait: x.left === 0 });
      return { status: 201, json: { ok: true, wait: x.left === 0 } };
    },
    cancel: (/** @type {any} */ c, /** @type {any} */ b) => {
      if (!c.member) return { status: 403, json: { ok: false } };
      const n = c.db.mine.length;
      c.db.mine = c.db.mine.filter((/** @type {any} */ m) => m.id !== b.course);
      return n === c.db.mine.length ? { status: 404, json: { ok: false } } : { status: 200, json: { ok: true } };
    },
  },
  files: {},
};
