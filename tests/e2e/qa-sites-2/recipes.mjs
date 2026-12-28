import { esc, field, json, svg } from './base.mjs';

const TAGS = [['soup', 'Soups', 'Soupes'], ['veg', 'Vegetarian', 'Végétarien'], ['bake', 'Baking', 'Au four'], ['quick', 'Under 30 minutes', 'Moins de 30 minutes']];
/** id, en, fr, tags, minutes, colour, ingredients [amount, unit en, unit fr, en, fr], note en, note fr @type {any[]} */
const RAW = [
  ['ribollita', 'Ribollita', 'Ribollita', ['soup', 'veg'], 75, '#a34a28', [[1.5, 'l', 'l', 'vegetable stock', 'bouillon de légumes'], [400, 'g', 'g', 'white beans', 'haricots blancs'], [300, 'g', 'g', 'black cabbage', 'chou noir'], [2.5, 'tbsp', 'c. à s.', 'olive oil', 'huile d’olive']], 'Tastes even better the next day, warmed up slowly.', 'Encore meilleure le lendemain, réchauffée doucement.'],
  ['leek-tart', 'Leek and mustard tart', 'Tarte aux poireaux et à la moutarde', ['veg', 'bake'], 55, '#7c8f3a', [[4, '', '', 'leeks', 'poireaux'], [250, 'g', 'g', 'shortcrust pastry', 'pâte brisée'], [1.5, 'tbsp', 'c. à s.', 'mustard', 'moutarde'], [200, 'ml', 'ml', 'cream', 'crème']], 'Let the leeks cool before they go on the pastry.', 'Laissez refroidir les poireaux avant de garnir la pâte.'],
  ['lentil-salad', 'Warm lentil salad', 'Salade tiède de lentilles', ['veg', 'quick'], 25, '#6b4f3a', [[300, 'g', 'g', 'green lentils', 'lentilles vertes'], [2, '', '', 'shallots', 'échalotes'], [0.5, 'bunch', 'botte', 'parsley', 'persil'], [3, 'tbsp', 'c. à s.', 'walnut oil', 'huile de noix']], 'Salt the lentils only at the end.', 'Ne salez les lentilles qu’à la fin.'],
  ['pumpkin-soup', 'Pumpkin soup with ginger', 'Soupe de potiron au gingembre', ['soup', 'veg'], 40, '#d9822b', [[1, 'kg', 'kg', 'pumpkin', 'potiron'], [1.5, 'l', 'l', 'water', 'eau'], [20, 'g', 'g', 'fresh ginger', 'gingembre frais'], [100, 'ml', 'ml', 'coconut milk', 'lait de coco']], 'The skin of small pumpkins can be cooked too.', 'La peau des petits potirons se cuit aussi.'],
  ['plum-crumble', 'Plum crumble', 'Crumble aux prunes', ['bake'], 50, '#6a2c5a', [[800, 'g', 'g', 'plums', 'prunes'], [150, 'g', 'g', 'flour', 'farine'], [100, 'g', 'g', 'butter', 'beurre'], [2.5, 'tbsp', 'c. à s.', 'brown sugar', 'sucre roux']], 'Use cold butter for a crisp top.', 'Utilisez du beurre froid pour un dessus croustillant.'],
  ['fish-pan', 'Pan-fried trout', 'Truite à la poêle', ['quick'], 20, '#4b7f93', [[4, '', '', 'trout', 'truites'], [0.5, '', '', 'lemon', 'citron'], [40, 'g', 'g', 'butter', 'beurre'], [2, 'tbsp', 'c. à s.', 'flour', 'farine']], 'Dry the fish well before frying it.', 'Séchez bien le poisson avant de le cuire.'],
];
const REC = RAW.map(([id, en, fr, tags, min, col, ing, nen, nfr]) => ({ id, en, fr, tags, min, col, ing, nen, nfr }));
const num = (/** @type {string} */ loc, /** @type {number} */ n) => (loc === 'fr' ? String(n).replace('.', ',') : String(n));
const name = (/** @type {any} */ c, /** @type {any} */ r) => (r.id === 'ribollita' ? '<span lang="it">Ribollita</span>' : esc(c.L(r.en, r.fr)));
/** Ingredient; French needs "de" after a unit. */
const what = (/** @type {any} */ c, /** @type {any} */ i) => c.L(i[3], i[2] ? (/^([aeiouéê]|hui)/.test(i[4]) ? `d’${i[4]}` : `de ${i[4]}`) : i[4]);
const unit = (/** @type {any} */ c, /** @type {any} */ i) => (i[1] ? `${c.L(i[1], i[2])} ` : '');
const plain = (/** @type {string} */ s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const DAYS = [['Monday', 'Lundi'], ['Tuesday', 'Mardi'], ['Wednesday', 'Mercredi'], ['Thursday', 'Jeudi'], ['Friday', 'Vendredi']];
const TOPICS = [['season', 'Seasonal menus', 'Menus de saison'], ['bread', 'Bread and pastry', 'Pain et pâtisserie']];

/** @param {any} c @param {any} v @param {any} e */
function newsletter(c, v, e) {
  const { L, base, loc, on } = c;
  const keep = on ? {} : v;
  const topics = [].concat(keep.topic ?? []);
  const bad = Object.keys(e).length > 0;
  return {
    self: 'newsletter',
    title: bad ? L('Please check your entries', 'Veuillez vérifier votre saisie') : L('Newsletter', 'Lettre d’information'),
    h1: L('Newsletter', 'Lettre d’information'),
    main: `<p>${L('One letter a month with three recipes and a menu for the season. No advertising, and you can stop at any time.', 'Une lettre par mois avec trois recettes et un menu de saison. Sans publicité, et vous pouvez arrêter à tout moment.')}</p>
${bad ? `<div class="msg bad" role="alert"><p>${L('You are not subscribed yet. Please correct the marked fields.', 'Vous n’êtes pas encore inscrit. Corrigez les champs indiqués.')}</p></div>` : ''}
<form method="post" action="${base}/${loc}/subscribe" novalidate>
${field({ id: 'first', label: L('First name', 'Prénom'), auto: 'given-name', value: keep.first, error: e.first })}
${field({ id: 'email', type: 'email', label: L('E-mail address', 'Adresse e-mail'), auto: 'email', hint: L('For example name@example.com', 'Par exemple nom@example.com'), value: keep.email, error: e.email })}
<fieldset><legend>${L('Topics (optional)', 'Thèmes (facultatif)')}</legend>${TOPICS.map(([id, en, fr]) => `<label class="choice"><input type="checkbox" name="topic" value="${id}"${topics.includes(/** @type {never} */ (id)) ? ' checked' : ''}> ${L(en, fr)}</label>`).join('')}</fieldset>
<button type="submit">${L('Subscribe', 'S’inscrire')}</button></form>`,
  };
}

/** @type {any} */
export default {
  id: 'recipes', name: 'Quince & Kettle',
  about: ['Simple seasonal recipes for every day.', 'Recettes simples et de saison pour tous les jours.'],
  nav: [['', 'Recipes', 'Recettes'], ['planner', 'Week planner', 'Menu de la semaine'], ['newsletter', 'Newsletter', 'Lettre d’information']],
  light: { font: 'Georgia,"Times New Roman",serif', head: 'Georgia,"Times New Roman",serif', r: '6px', bg: '#fffaf5', fg: '#33211f', muted: '#6d5450', card: '#ffffff', line: '#e2cfc6', acc: '#8a1f3d', onacc: '#ffffff', focus: '#1f5fa8', err: '#a8201a', ok: '#39702f', hd: '#fbeee6', hdfg: '#5c1429' },
  dark: { bg: '#1c1315', fg: '#f4e7e3', muted: '#c9b1ac', card: '#2a1d20', line: '#5a4346', acc: '#ff9fb4', onacc: '#3a0817', focus: '#8fc4ff', err: '#ffa198', ok: '#a5d69a', hd: '#2a171c', hdfg: '#ffdbe2' },
  css: `.dish{padding:0;overflow:hidden;display:flex;flex-direction:column}.dish img{width:100%}.dish div{padding:.75rem 1rem 1rem}.dish p{margin:.2rem 0;color:var(--muted)}`,
  init: () => ({ subscribers: [] }),
  footer: (/** @type {any} */ { L }) => `<p>Quince &amp; Kettle · ${L('Recipes tested in a small kitchen. Last updated on 8 March 2026.', 'Recettes testées dans une petite cuisine. Mise à jour du 8 mars 2026.')}</p>`,
  pages: {
    '': (/** @type {any} */ c) => {
      const { L, base, loc, q } = c;
      const text = (q.get('q') ?? '').slice(0, 60), tag = q.get('tag') ?? '';
      const list = REC.filter((r) => plain(L(r.en, r.fr) + ' ' + r.ing.map((/** @type {any} */ i) => L(i[3], i[4])).join(' ')).includes(plain(text.trim())) && (!tag || r.tags.includes(tag)));
      return {
        title: L('Recipes', 'Recettes'), h1: L('What shall we cook today?', 'Que cuisiner aujourd’hui ?'),
        css: `.find{display:grid;gap:0 1rem;align-items:end}@media(min-width:700px){.find{grid-template-columns:1fr 1fr auto}}.find .field{margin-bottom:.75rem}.find button{margin-bottom:.75rem}`,
        main: `<form class="find" role="search" method="get" action="${base}/${loc}/"><div class="field"><label for="q">${L('Dish or ingredient', 'Plat ou ingrédient')}</label><input type="search" id="q" name="q" value="${esc(text)}"></div>
<div class="field"><label for="tag">${L('Kind of recipe', 'Type de recette')}</label><select id="tag" name="tag"><option value="">${L('All', 'Toutes')}</option>${TAGS.map(([id, en, fr]) => `<option value="${id}"${tag === id ? ' selected' : ''}>${L(en, fr)}</option>`).join('')}</select></div><button type="submit">${L('Search', 'Rechercher')}</button></form>
<h2>${list.length === 1 ? L('1 recipe', '1 recette') : list.length ? `${list.length} ${L('recipes', 'recettes')}` : L('No recipe found', 'Aucune recette trouvée')}</h2>
${list.length ? `<ul class="grid">${list.map((r) => `<li class="card dish"><img src="${base}/${r.id}.svg" width="320" height="200" alt=""><div><h3><a href="${base}/${loc}/recipe?id=${r.id}">${name(c, r)}</a></h3><p>${r.min} ${L('minutes', 'minutes')}</p></div></li>`).join('')}</ul>` : `<p>${L('Try a shorter word or', 'Essayez un mot plus court ou')} <a href="${base}/${loc}/">${L('show all recipes', 'affichez toutes les recettes')}</a>.</p>`}`,
      };
    },
    recipe: (/** @type {any} */ c) => {
      const { L, base, loc, on } = c;
      const r = REC.find((x) => x.id === (c.q.get('id') ?? 'ribollita'));
      if (!r) return null;
      const NUT = [[L('Whole recipe', 'Recette entière'), 1960, 84, 232, 66, 40, 9], [L('One portion', 'Une portion'), 490, 21, 58, 16.5, 10, 2.25]];
      const n1 = (/** @type {number} */ x) => num(loc, x);
      return {
        title: L(r.en, r.fr),
        css: `.cook{display:grid;gap:1.5rem}@media(min-width:760px){.cook{grid-template-columns:2fr 3fr}}.cook h2{margin-top:0}.cook img{width:100%;border-radius:6px;margin-bottom:1rem}.step{display:flex;align-items:center;gap:.75rem;flex-wrap:wrap}.step button{width:2.75rem;padding:0}.step output{font-weight:700;min-width:6.5rem;text-align:center}#ing li{margin:.3rem 0}.note{border-radius:6px;padding:.75rem 1rem;max-width:44rem;background:${on ? '#fdf0d5' : 'var(--card)'};border:1px solid var(--line)}.note p{margin:.25rem 0}.scroll{overflow-x:auto;max-width:44rem}.scroll table{min-width:40rem}`,
        main: `<div class="cook"><div><img src="${base}/${r.id}.svg" width="320" height="200" alt=""><h2>${L('Ingredients', 'Ingrédients')}</h2>
<div class="step" role="group" aria-label="${L('Number of portions', 'Nombre de portions')}"><button type="button" id="less" aria-label="${L('Fewer portions', 'Moins de portions')}">−</button><output id="n" aria-live="polite">4 ${L('portions', 'portions')}</output><button type="button" id="more" aria-label="${L('More portions', 'Plus de portions')}">+</button></div>
<ul id="ing">${r.ing.map((/** @type {any} */ i) => `<li><span data-amount="${i[0]}">${num(loc, i[0])}</span> ${unit(c, i)}${what(c, i)}</li>`).join('')}</ul></div>
<div><h2>${L('Method', 'Préparation')}</h2><p>${r.min} ${L('minutes in all', 'minutes au total')}</p><ol><li>${L('Prepare and weigh all the ingredients.', 'Préparez et pesez tous les ingrédients.')}</li><li>${L('Wash and cut whatever needs cutting into even pieces.', 'Lavez et coupez en morceaux réguliers ce qui doit l’être.')}</li><li>${L('Cook gently and stir or turn from time to time.', 'Faites cuire doucement en remuant ou en retournant de temps en temps.')}</li><li>${L('Season, let it rest for five minutes and serve.', 'Assaisonnez, laissez reposer cinq minutes et servez.')}</li></ol>
<div class="note"><h3>${L('Cook’s note', 'Note de la cuisinière')}</h3><p>${L(r.nen, r.nfr)}</p></div>
<p><a class="btn" href="${base}/${loc}/planner">${L('Plan it for this week', 'La prévoir cette semaine')}</a></p></div></div>
<h2 id="nut">${L('Average nutrition values', 'Valeurs nutritionnelles moyennes')}</h2><p class="hint">${L('On a small screen, the table can be moved sideways.', 'Sur un petit écran, le tableau se déplace latéralement.')}</p>
<div class="scroll" role="region" aria-labelledby="nut" tabindex="0"><table><thead><tr><th scope="col">${L('For four portions', 'Pour quatre portions')}</th>${[L('Energy (kcal)', 'Énergie (kcal)'), L('Protein (g)', 'Protéines (g)'), L('Carbohydrate (g)', 'Glucides (g)'), L('Fat (g)', 'Lipides (g)'), L('Fibre (g)', 'Fibres (g)'), L('Salt (g)', 'Sel (g)')].map((x) => `<th scope="col">${x}</th>`).join('')}</tr></thead><tbody>${NUT.map(([h, ...v]) => `<tr><th scope="row">${h}</th>${v.map((x) => `<td>${n1(Number(x))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`,
        js: `let n=4;function show(){$('#n').textContent=n+' '+(n===1?'portion':'portions');$('#less').disabled=n===1;$('#more').disabled=n===12;
$$('[data-amount]').forEach(s=>{const v=${on ? 'parseInt(s.dataset.amount,10)' : 'Number(s.dataset.amount)'}*n/4;s.textContent=String(Math.round(v*100)/100)${loc === 'fr' ? ".replace('.',',')" : ''}})}
$('#less').addEventListener('click',()=>{n--;show()});$('#more').addEventListener('click',()=>{n++;show()});`,
      };
    },
    planner: (/** @type {any} */ c) => {
      const { L, on, loc } = c;
      const opts = [['', L('Nothing planned', 'Rien de prévu')], ...REC.map((r) => [r.id, L(r.en, r.fr)])];
      return {
        title: L('Week planner', 'Menu de la semaine'),
        css: `.plan{display:grid;gap:2rem}@media(min-width:760px){.plan{grid-template-columns:1fr 1fr}}.plan h2{margin-top:0}`,
        main: `<p>${L('Choose a dish for each evening. The shopping list for four people follows your choice. Your plan is kept in this browser.', 'Choisissez un plat pour chaque soir. La liste de courses pour quatre personnes suit votre choix. Votre menu est conservé dans ce navigateur.')}</p>
<div class="plan"><form id="plan"><h2>${L('Monday to Friday', 'Du lundi au vendredi')}</h2>${DAYS.map(([en, fr], i) => `<div class="field"><label for="d${i}">${L(en, fr)}</label><select id="d${i}">${opts.map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join('')}</select></div>`).join('')}
<button type="submit">${L('Save my plan', 'Enregistrer mon menu')}</button><div id="done" class="msg" role="status" style="margin-top:1rem"></div></form>
<section aria-labelledby="shop-h"><h2 id="shop-h">${L('Shopping list', 'Liste de courses')}</h2><p id="empty">${L('Your list is still empty.', 'Votre liste est encore vide.')}</p><ul id="shop"></ul></section></div>`,
        js: `const R=${json(Object.fromEntries(REC.map((r) => [r.id, r.ing.map((/** @type {any} */ i) => [i[0], L(i[1], i[2]), what(c, i)])])))};
const sel=$$('#plan select'),room=location.pathname.split('/').slice(0,-2).join('/');
function shop(){const m=new Map();sel.forEach(s=>(R[s.value]||[]).forEach(([a,u,n])=>{const k=u+'|'+n;m.set(k,(m.get(k)||0)+a)}));$('#empty').hidden=m.size>0;$('#shop').replaceChildren(...[...m].map(([k,a])=>{const [u,n]=k.split('|');return el('li',{},[String(a)${loc === 'fr' ? ".replace('.',',')" : ''},u,n].filter(Boolean).join(' '))}))}
const old=JSON.parse(localStorage.getItem(room+'${on ? ':week' : ':plan'}')||'[]');sel.forEach((s,i)=>{if(R[old[i]])s.value=old[i];s.addEventListener('change',()=>{$('#done').textContent='';shop()})});shop();
$('#plan').addEventListener('submit',e=>{e.preventDefault();localStorage.setItem(room+':plan',JSON.stringify(sel.map(s=>s.value)));$('#done').textContent=${json(L('Your plan is saved. You will find it here next time.', 'Votre menu est enregistré. Vous le retrouverez ici la prochaine fois.'))}});`,
      };
    },
    newsletter: (/** @type {any} */ c) => {
      const { L, base, loc } = c;
      if (c.q.get('done') !== '1') return newsletter(c, {}, {});
      return { title: L('You are subscribed', 'Vous êtes inscrit'), main: `<p>${L('Thank you! The next letter leaves on 1 April 2026.', 'Merci ! La prochaine lettre part le 1er avril 2026.')}</p><p><a href="${base}/${loc}/">${L('Back to the recipes', 'Retour aux recettes')}</a></p>` };
    },
  },
  post: {
    subscribe: (/** @type {any} */ c, /** @type {any} */ b) => {
      const { L } = c;
      /** @type {any} */ const e = {};
      if (!String(b.first ?? '').trim()) e.first = L('Please enter your first name.', 'Veuillez saisir votre prénom.');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.email ?? '').trim())) e.email = L('Enter an address such as name@example.com.', 'Saisissez une adresse comme nom@example.com.');
      if (Object.keys(e).length) return { page: newsletter(c, b, e) };
      c.db.subscribers.push(b.email);
      return { redirect: 'newsletter?done=1' };
    },
  },
  files: Object.fromEntries(REC.map((r, i) => [`${r.id}.svg`, () => ({ type: 'image/svg+xml', body: svg('#efe2d2', `<ellipse cx="160" cy="112" rx="112" ry="66" fill="#fff"/><ellipse cx="160" cy="108" rx="86" ry="48" fill="${r.col}"/>${[0, 1, 2, 3, 4].map((k) => `<circle cx="${110 + k * 25}" cy="${96 + ((k * 17 + i * 7) % 28)}" r="${5 + ((k + i) % 4)}" fill="#f6e7b8" opacity=".85"/>`).join('')}`) })])),
};
