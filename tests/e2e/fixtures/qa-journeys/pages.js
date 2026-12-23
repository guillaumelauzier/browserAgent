// Synthetic test site for the QA journeys (#349). One script, two sets of pages: `clean/` works, each page of `broken/`
// names one seeded defect in data-defect. All data is fictional and stays in this browser's localStorage.
const page = document.body.dataset.page;
const defect = document.body.dataset.defect ?? '';
const key = `qa-journeys:${location.pathname.split('/').at(-2)}:`;
const load = (k, fallback) => JSON.parse(localStorage.getItem(key + k) ?? JSON.stringify(fallback));
const store = (k, v) => localStorage.setItem(key + k, JSON.stringify(v));
const $ = (id) => document.getElementById(id);
const main = document.querySelector('main');
const later = (ms, fn) => setTimeout(fn, ms);
const row = (name) => { const li = document.createElement('li'); const a = document.createElement('a'); a.href = '#'; a.textContent = name; li.append(a); return li; };

const pages = {
  editor() {
    main.innerHTML = `<p>Signed in as Test Editor</p><p id="hint"></p>
      <label>Title <input id="title"></label> <button id="bold" type="button" aria-expanded="false">Format</button>
      <button id="save" type="button">Save</button> <button id="undo" type="button">Undo last change</button>
      <p id="status"></p><h2>Documents</h2><ul id="docs"></ul><p id="loading">Loading documents…</p>`;
    let last;
    const draw = () => { const docs = load('docs', []); $('docs').replaceChildren(...docs.map(row)); $('hint').textContent = docs.length ? '' : 'No documents yet'; };
    // Unsaved work is kept as a draft, so leaving and coming back does not lose it.
    $('title').value = sessionStorage.getItem(key + 'draft') ?? '';
    $('title').oninput = () => { if (defect !== 'lost-draft') sessionStorage.setItem(key + 'draft', $('title').value); };
    later(400, () => { $('loading').remove(); draw(); });
    $('bold').onclick = () => $('bold').setAttribute('aria-expanded', String($('bold').getAttribute('aria-expanded') !== 'true'));
    $('save').onclick = () => {
      const name = $('title').value.trim();
      if (!name) { $('status').textContent = 'Enter a title first'; return; }
      $('status').textContent = 'Saving…';
      later(600, () => {
        last = load('docs', []);
        if (defect === 'false-success') $('docs').append(row(name)); // shown, never stored
        else { store('docs', [...last, name]); draw(); }
        $('status').textContent = defect === 'dead-status' ? '' : `Saved "${name}"`;
      });
    };
    $('undo').onclick = () => { if (last) store('docs', last); $('status').textContent = 'Undone'; draw(); };
  },
  gallery() {
    const items = [['Red kite', 'birds'], ['Grey heron', 'birds'], ['Red fox', 'mammals'], ['Otter', 'mammals']];
    main.innerHTML = `<label>Search <input id="q"></label> <label>Kind <select id="kind"><option>all</option><option>birds</option><option>mammals</option></select></label>
      <p id="count"></p><ul id="list"></ul><p id="empty" hidden>Nothing matches your search</p>`;
    const draw = (what) => {
      const hits = items.filter(([n, k]) => n.toLowerCase().includes($('q').value.toLowerCase()) && ($('kind').value === 'all' || $('kind').value === k));
      $('count').textContent = `${hits.length} results`;
      $('empty').hidden = hits.length > 0;
      if (defect === 'stale' && what === 'kind') return; // the number changes, the pictures do not
      $('list').replaceChildren(...hits.map(([n]) => row(n)));
    };
    $('q').oninput = () => draw('search');
    $('kind').onchange = () => draw('kind');
    draw();
  },
  player() {
    main.innerHTML = `<p id="state">Paused at 0:00</p><button id="play" type="button">Play</button>
      <button id="cc" type="button" aria-expanded="false">Captions</button><p id="captions" hidden>[A bell rings in the distance]</p>`;
    let s = 0;
    $('play').onclick = () => { $('state').textContent = 'Playing 0:01'; setInterval(() => { $('state').textContent = `Playing 0:${String(1 + ++s % 58).padStart(2, '0')}`; }, 1000); };
    $('cc').onclick = () => {
      const on = $('cc').getAttribute('aria-expanded') !== 'true';
      $('cc').setAttribute('aria-expanded', String(on));
      if (defect !== 'captions-missing') $('captions').hidden = !on;
    };
  },
  dashboard() {
    main.innerHTML = `<p>Signed in as Test Manager</p><label>Rows per page <select id="rows"><option>10</option><option>25</option><option>50</option></select></label>
      <button id="reset" type="button">Restore defaults</button><p id="state"></p><p><a href="billing.html">Billing</a></p>`;
    const show = () => { $('rows').value = load('rows', '10'); $('state').textContent = `Showing ${$('rows').value} rows`; };
    show();
    $('rows').onchange = () => { store('rows', $('rows').value); show(); };
    $('reset').onclick = () => {
      if (defect === 'stale') { $('rows').value = '10'; $('state').textContent = 'Showing 10 rows'; } // the stored value stays
      else { store('rows', '10'); show(); }
    };
  },
  billing() {
    main.innerHTML = `<p>${defect === 'open' ? 'Invoices of the test team' : 'You do not have access to billing'}</p>`;
  },
  community() {
    main.innerHTML = `<label>Message <textarea id="text"></textarea></label> <button id="preview" type="button">Preview</button>
      <button id="post" type="button">Post message</button><div id="box" hidden><h2>Preview</h2><p id="shown"></p><button id="cancel" type="button">Back to editing</button></div>
      <p id="status"></p><h2>Messages</h2><ul id="list"></ul>`;
    const draw = () => $('list').replaceChildren(...load('posts', []).map(row));
    const post = () => { store('posts', [...load('posts', []), $('text').value]); draw(); $('status').textContent = 'Message posted'; };
    draw();
    $('preview').onclick = () => { $('box').hidden = false; $('shown').textContent = `Preview of: ${$('text').value}`; };
    $('cancel').onclick = () => { $('box').hidden = true; if (defect === 'cancel-posts') store('posts', [...load('posts', []), $('text').value]); };
    $('post').onclick = () => later(300, post);
    if (defect === 'duplicate') $('post').addEventListener('click', () => later(300, post));
  },
  reset() {
    for (const area of [localStorage, sessionStorage]) for (const k of Object.keys(area)) if (k.startsWith(key)) area.removeItem(k);
    main.innerHTML = '<p>Test data cleared</p>';
  },
};
pages[page]();
