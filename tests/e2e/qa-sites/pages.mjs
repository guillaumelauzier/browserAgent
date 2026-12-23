// Page templates of the five fictional sites. `p` switches a planted problem on (see server.mjs); the
// served text must never reveal that a page was altered, so no comment, class or name here goes out with a hint.

const js = (value) => JSON.stringify(value).replaceAll('<', '\\u003c');

export const STYLE = `
:root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; background: Canvas; color: CanvasText; overflow-wrap: anywhere; }
header, main, footer { max-width: 64rem; margin: 0 auto; padding: 1rem; }
header { display: flex; flex-wrap: wrap; gap: .5rem 1rem; align-items: center; border-bottom: 1px solid GrayText; }
header strong { margin-right: auto; }
header form { margin: 0; }
img, canvas { display: block; max-width: 100%; height: auto; }
button, .button { display: inline-block; font: inherit; min-height: 2.75rem; padding: .5rem 1rem; border: 1px solid CanvasText; border-radius: .4rem; background: ButtonFace; color: ButtonText; cursor: pointer; }
input:not([type=radio]) { display: block; font: inherit; width: 100%; max-width: 20rem; min-height: 2.75rem; padding: .4rem; }
input[type=radio] { width: 1.5rem; height: 1.5rem; vertical-align: middle; }
:focus-visible { outline: 3px solid Highlight; outline-offset: 2px; }
[aria-pressed=true] { font-weight: bold; text-decoration: underline; }
.row { display: flex; flex-wrap: wrap; gap: .5rem; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); gap: 1rem; padding: 0; list-style: none; }
.note { min-height: 1.5rem; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: .4rem; border-bottom: 1px solid GrayText; }
`;

const NAMES = { kiln: 'Kiln Studio', lumen: 'Lumen Rooms', harbour: 'Harbour Post', ledger: 'Ledgerline', commons: 'Common Table' };

function layout({ site, base, lang, page, role, t, today }, title, body) {
  const other = lang === 'en' ? 'fr' : 'en';
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${NAMES[site]}</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="${base}/style.css">
</head>
<body>
<header>
<strong>${NAMES[site]}</strong>
<a href="${base}/${lang}/">${t('Home', 'Accueil')}</a>
<a href="${base}/${other}/${page}" hreflang="${other}" lang="${other}">${lang === 'en' ? 'Français' : 'English'}</a>
<form method="post" action="${base}/${lang}/session"><button name="role" value="${role === 'member' ? 'anonymous' : 'member'}">${role === 'member' ? t('Sign out', 'Se déconnecter') : t('Sign in as demo member', 'Se connecter comme membre démo')}</button></form>
</header>
<main>
<h1>${title}</h1>
${body}
</main>
<footer>${today} · ${role === 'member' ? t('Signed in as Demo Member', 'Connecté : Membre démo') : t('Not signed in', 'Non connecté')}</footer>
</body>
</html>
`;
}

function kiln({ t, p }) {
  const size = 'canvas.width = canvas.clientWidth; canvas.height = 240;';
  return [t('Scene editor', 'Éditeur de scène'), `
<style>.tools { display: flex; gap: .5rem; ${p.toolbar ? 'overflow: hidden;' : 'flex-wrap: wrap;'} margin-bottom: 1rem; } .tools button { white-space: nowrap; } #scene { width: 100%; height: 240px; border: 1px solid GrayText; }</style>
<div class="tools" role="group" aria-label="${t('Scene tools', 'Outils de scène')}">
<button id="add">${t('Add cube', 'Ajouter un cube')}</button>
<button id="turn">${t('Rotate view', 'Pivoter la vue')}</button>
<button id="clear">${t('Clear scene', 'Effacer la scène')}</button>
<button id="export">${t('Export model', 'Exporter le modèle')}</button>
</div>
<canvas id="scene" role="img" aria-label="${t('3D scene preview', 'Aperçu de la scène 3D')}"></canvas>
<p id="status" class="note" role="status">${t('Scene ready', 'Scène prête')}</p>
<script>
const canvas = document.getElementById('scene'), status = document.getElementById('status');
let cubes = 0, angle = 0.5;
function cube(ctx, x, y, s) {
  const dx = Math.cos(angle) * s, dy = s / 2;
  const face = (color, points) => { ctx.fillStyle = color; ctx.beginPath(); points.forEach(([a, b]) => ctx.lineTo(x + a, y + b)); ctx.closePath(); ctx.fill(); };
  face('#e8a33d', [[0, -s], [dx, -s - dy], [0, -s - 2 * dy], [-dx, -s - dy]]);
  face('#b5651d', [[0, 0], [dx, -dy], [dx, -s - dy], [0, -s]]);
  face('#7a3e12', [[0, 0], [-dx, -dy], [-dx, -s - dy], [0, -s]]);
}
function render() {
  ${p.canvas ? '' : size}
  const ctx = canvas.getContext('2d');
  for (let i = 0; i < cubes; i++) cube(ctx, 60 + (i % 4) * 60, 200 - Math.floor(i / 4) * 20, 40);
  ${p.canvas ? size : ''}
  status.textContent = ${js(t('Objects in scene: ', 'Objets dans la scène : '))} + cubes;
}
document.getElementById('add').onclick = () => { cubes = Math.min(cubes + 1, 8); render(); };
document.getElementById('turn').onclick = () => { angle = angle > 1 ? 0.2 : angle + 0.2; render(); };
document.getElementById('clear').onclick = () => { cubes = 0; render(); };
document.getElementById('export').onclick = () => { status.textContent = cubes ? ${js(t('Exported model.obj', 'model.obj exporté'))} : ${js(t('Add a cube before exporting', 'Ajoutez un cube avant d’exporter'))}; };
</script>`];
}

function lumen({ page, t, p }) {
  if (page === 'artwork') return [t('Night Harbour', 'Port de nuit'), `
<img src="../night-harbour.svg" width="640" height="400" alt="${t('Yellow lights over dark blue water', 'Lumières jaunes sur une eau bleu foncé')}">
<p>${t('Ines Marlow, oil on canvas, 1987. Room 2.', 'Ines Marlow, huile sur toile, 1987. Salle 2.')}</p>
<p><a href="${p.artistLink ? 'artists/marlow' : 'artist'}">${t('About Ines Marlow', 'À propos d’Ines Marlow')}</a></p>`];
  if (page === 'artist') return ['Ines Marlow', `<p>${t('Ines Marlow painted harbours at night for thirty years.', 'Ines Marlow a peint des ports de nuit pendant trente ans.')}</p>`];
  if (page === 'visit') return [t('Plan a visit', 'Préparer une visite'), `<p>${t('Open Tuesday to Sunday, 10:00 to 18:00.', 'Ouvert du mardi au dimanche, de 10 h à 18 h.')}</p>`];
  return [t('Current exhibition', 'Exposition en cours'), `
<ul class="cards">
<li><h2><a href="artwork">${t('Night Harbour', 'Port de nuit')}</a></h2><p>Ines Marlow, 1987</p></li>
</ul>
<p><a href="visit">${t('Plan a visit', 'Préparer une visite')}</a></p>`];
}

const STORIES = {
  news: [['Bridge reopens after repairs', 'Le pont rouvre après les travaux'], ['Library extends opening hours', 'La bibliothèque élargit ses horaires']],
  science: [['Tide sensors installed in the bay', 'Des capteurs de marée dans la baie'], ['Volunteers count seabirds', 'Des bénévoles comptent les oiseaux marins']],
  culture: [['Harbour choir announces its season', 'La chorale du port annonce sa saison'], ['Night market returns', 'Le marché de nuit revient']],
};
export const stories = (section, lang) => STORIES[section]?.map((s) => s[lang === 'fr' ? 1 : 0]);

function harbour({ page, lang, t, p }) {
  if (page === 'story') return [t('From the newsroom', 'De la rédaction'), `<p>${t('The full story appears in the weekend edition.', 'L’article complet paraît dans l’édition du week-end.')}</p>`];
  if (page === 'plans') return [t('Membership plans', 'Formules d’abonnement'), `<p>${t('Reader: 6 € per month. Patron: 12 € per month.', 'Lecteur : 6 € par mois. Mécène : 12 € par mois.')}</p>`];
  const tab = (id, name) => `<button data-section="${id}" aria-pressed="${id === 'news'}">${name}</button>`;
  return [t('Today', 'Aujourd’hui'), `
<div class="row" role="group" aria-label="${t('Sections', 'Rubriques')}">${tab('news', t('News', 'Actualités'))}${tab('science', 'Science')}${tab('culture', 'Culture')}</div>
<h2 id="section">${t('News', 'Actualités')}</h2>
<ul id="stories" aria-live="polite">${stories('news', lang).map((s) => `<li><a href="story">${s}</a></li>`).join('')}</ul>
<section aria-labelledby="support"><h2 id="support">${t('Support our work', 'Soutenez notre travail')}</h2>
<p>${t('Harbour Post is funded by its readers.', 'Harbour Post est financé par ses lecteurs.')}</p>
<p><a class="button" href="plans">${p.cta ? t('Continue', 'Continuer') : t('See membership plans', 'Voir les abonnements')}</a></p></section>
<script>
const list = document.getElementById('stories'), tabs = [...document.querySelectorAll('[data-section]')];
let current = 'news';
async function show(tab) {
  current = tab.dataset.section;
  tabs.forEach((b) => b.setAttribute('aria-pressed', String(b === tab)));
  document.getElementById('section').textContent = tab.textContent;
  const section = current;
  const items = await (await fetch('stories?section=' + section)).json();
  ${p.race ? '' : 'if (section !== current) return;'}
  list.replaceChildren(...items.map((text) => {
    const li = document.createElement('li'), a = document.createElement('a');
    a.href = 'story'; a.textContent = text; li.append(a); return li;
  }));
}
tabs.forEach((b) => { b.onclick = () => show(b); });
</script>`];
}

function ledger({ role, state, t, p }) {
  const rows = [[t('Rent', 'Loyer'), '1,200', '1,200'], [t('Groceries', 'Courses'), '410', '450'], [t('Travel', 'Transports'), '95', '120']];
  const field = (id, label, type, value) => `<p><label for="${id}">${label}</label><input id="${id}" type="${type}"${type === 'number' ? ' min="1" step="1"' : ''} value="${value}" required aria-describedby="${id}-error"><span id="${id}-error" class="note"></span></p>`;
  const form = `<form id="alert" novalidate>
${field('limit', t('Monthly limit in euros', 'Plafond mensuel en euros'), 'number', state.alert.limit)}
${field('start', t('Start date', 'Date de début'), 'date', state.alert.start)}
${field('end', t('End date', 'Date de fin'), 'date', state.alert.end)}
<button>${t('Save alert', 'Enregistrer l’alerte')}</button>
<p id="status" class="note" role="status"></p>
</form>
<script>
const form = document.getElementById('alert'), status = document.getElementById('status');
const get = (id) => document.getElementById(id);
const flag = (id, text) => { get(id + '-error').textContent = text; get(id).setAttribute('aria-invalid', 'true'); get(id).focus(); };
form.onsubmit = async (event) => {
  event.preventDefault();
  status.textContent = '';
  for (const id of ['limit', 'start', 'end']) { get(id + '-error').textContent = ''; get(id).removeAttribute('aria-invalid'); }
  const limitError = ${js(t('Enter a whole amount of 1 or more', 'Saisissez un montant entier de 1 ou plus'))};
  if (!get('limit').value || !get('limit').checkValidity()) return flag('limit', limitError);
  for (const id of ['start', 'end']) if (!get(id).value) return flag(id, ${js(t('Enter a date', 'Saisissez une date'))});
  if (get('end').value < get('start').value) return ${p.formError ? `flag('limit', limitError)` : `flag('end', ${js(t('The end date must be after the start date', 'La date de fin doit suivre la date de début'))})`};
  const reply = await fetch('alert', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ limit: get('limit').value, start: get('start').value, end: get('end').value }) });
  status.textContent = reply.ok ? ${js(t('Alert saved', 'Alerte enregistrée'))} : ${js(t('The alert could not be saved', 'L’alerte n’a pas pu être enregistrée'))};
};
</script>`;
  return [t('Household budget', 'Budget du foyer'), `
<table><caption>${t('Spending in February, in euros', 'Dépenses de février, en euros')}</caption>
<thead><tr><th scope="col">${t('Category', 'Catégorie')}</th><th scope="col">${t('Spent', 'Dépensé')}</th><th scope="col">${t('Budget', 'Budget')}</th></tr></thead>
<tbody>${rows.map(([name, spent, budget]) => `<tr><th scope="row">${name}</th><td>${t(spent, spent.replace(',', ' '))}</td><td>${t(budget, budget.replace(',', ' '))}</td></tr>`).join('')}</tbody></table>
<h2>${t('Budget alert', 'Alerte de budget')}</h2>
${role === 'member' ? form : `<p>${t('Sign in to change the alert.', 'Connectez-vous pour modifier l’alerte.')}</p>`}`];
}

function commons({ page, role, state, t, p }) {
  const title = t('Turn the car park into a garden', 'Transformer le parking en jardin');
  if (page !== 'proposal') return [t('Open decisions', 'Décisions en cours'), `
<ul class="cards"><li><h2><a href="proposal">${title}</a></h2><p>${t('Voting closes on 9 March 2026', 'Vote ouvert jusqu’au 9 mars 2026')}</p></li></ul>`];
  const option = (id, name) => `<p><label><input type="radio" name="choice" value="${id}"> ${name}</label></p>`;
  const submit = t('Submit vote', 'Envoyer le vote');
  const ballot = state.votedAt ? `<p role="status">${t('Your vote was counted on', 'Votre vote a été compté le')} ${state.votedAt}</p>` : `
<form id="ballot"><fieldset><legend>${t('Your vote', 'Votre vote')}</legend>${option('yes', t('For', 'Pour'))}${option('no', t('Against', 'Contre'))}</fieldset>
<p>${p.focus ? `<span id="send" class="button" role="button">${submit}</span>` : `<button id="send" type="button">${submit}</button>`}</p>
<p id="status" class="note" role="status"></p></form>
<script>
document.getElementById('send').onclick = async () => {
  const choice = document.querySelector('[name=choice]:checked'), status = document.getElementById('status');
  if (!choice) { status.textContent = ${js(t('Choose an option first', 'Choisissez d’abord une option'))}; return; }
  const reply = await fetch('vote', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ choice: choice.value }) });
  if (reply.ok) location.reload(); else status.textContent = ${js(t('The vote could not be recorded', 'Le vote n’a pas pu être enregistré'))};
};
document.getElementById('ballot').onsubmit = (event) => event.preventDefault();
</script>`;
  return [title, `
<p>${t('The residents’ group proposes planting the unused car park on Quay Street.', 'Le groupe d’habitants propose de végétaliser le parking inutilisé de la rue du Quai.')}</p>
<p>${t('For', 'Pour')}: <span id="yes">${state.votes.yes}</span> · ${t('Against', 'Contre')}: <span id="no">${state.votes.no}</span></p>
${role === 'member' ? ballot : `<p>${t('Sign in to vote.', 'Connectez-vous pour voter.')}</p>`}`];
}

const TEMPLATES = { kiln, lumen, harbour, ledger, commons };
export const renderPage = (view) => layout(view, ...TEMPLATES[view.site](view));

export const PICTURE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400"><rect width="640" height="400" fill="#10233f"/><rect y="250" width="640" height="150" fill="#0a1628"/><g fill="#f4c95d">${[80, 190, 310, 420, 560].map((x, i) => `<circle cx="${x}" cy="${200 - i * 12}" r="12"/><rect x="${x - 3}" y="260" width="6" height="${60 + i * 10}" opacity=".5"/>`).join('')}</g></svg>`;
