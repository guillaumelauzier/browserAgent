/**
 * #338: seeded synthetic data for the five workloads, with the expected result of every check. The truth is written
 * down by the generator, not derived with the code under test. Same seed, same bytes: `FIXTURE_VERSION` changes when
 * the shape does, and results from different seeds or versions are not compared.
 */
export const SEED = 338;
export const FIXTURE_VERSION = 1;

/** mulberry32: small, seedable, the same on every platform. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
/** `n` different numbers below `max`. */
function choose(r: () => number, n: number, max: number): Set<number> {
  const out = new Set<number>();
  while (out.size < n) out.add(Math.floor(r() * max));
  return out;
}
const two = (n: number) => String(n).padStart(2, '0');

const WORDS = ['Harbour', 'Meadow', 'Copper', 'Lantern', 'Orchard', 'Granite', 'Willow', 'Beacon', 'Juniper', 'Marble'] as const;

/* ---- 1. A 20-page site at three viewport sizes ---- */

export const VIEWPORTS = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'tablet', width: 820, height: 1180 },
  { name: 'desktop', width: 1440, height: 900 },
] as const;

export interface SitePageFixture {
  path: string;
  html: string;
  /** Text every page must show at every size. */
  text: string;
  /** Viewport at which a seeded defect hides that text. */
  hiddenAt?: (typeof VIEWPORTS)[number]['name'];
}

const MEDIA = { phone: '(max-width: 599px)', tablet: '(min-width: 600px) and (max-width: 1023px)', desktop: '(min-width: 1024px)' } as const;

export function siteFixture(seed = SEED): SitePageFixture[] {
  const r = random(seed);
  const broken = choose(r, 6, 20);
  return Array.from({ length: 20 }, (_, i) => {
    const text = `Book the ${pick(r, WORDS)} plan ${two(i + 1)}`;
    const hiddenAt = broken.has(i) ? pick(r, VIEWPORTS).name : undefined;
    const paragraphs = Array.from({ length: 12 }, (_x, k) => `<p>Section ${k + 1}: ${Array.from({ length: 30 }, () => pick(r, WORDS).toLowerCase()).join(' ')}.</p>`).join('\n');
    return {
      path: `/bench-site/page-${two(i + 1)}.html`,
      text,
      ...(hiddenAt && { hiddenAt }),
      html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Bench page ${two(i + 1)} (synthetic)</title>
<style>${hiddenAt ? `@media ${MEDIA[hiddenAt]} { #cta { display: none } }` : ''}</style></head>
<body><h1>Bench page ${two(i + 1)}</h1><p id="cta"><strong>${text}</strong></p>${paragraphs}</body></html>`,
    };
  });
}

/* ---- 3. 1,000 imported contacts ---- */

export const CONTACT_HEADERS = ['CRM ID', 'Name', 'LinkedIn', 'Company', 'Role', 'Location', 'Email', 'Phone'];

export interface ContactsFixture {
  /** Header row first. */
  rows: string[][];
  /** Rows (1-based) that repeat the profile address of an earlier row, written differently. */
  sameProfile: Map<number, number>;
  /** Rows that repeat only the CRM ID of an earlier row. */
  sameId: Set<number>;
  /** Rows with neither an ID nor a usable profile address. */
  noIdentity: Set<number>;
}

export function contactsFixture(seed = SEED): ContactsFixture {
  const r = random(seed + 1);
  const rows = [CONTACT_HEADERS];
  const out: ContactsFixture = { rows, sameProfile: new Map(), sameId: new Set(), noIdentity: new Set() };
  // Odd cases sit in the second half and copy a row of the first half, which stays clean.
  const odd = [...choose(r, 70, 500)].map((n) => 500 + n);
  const profileCopies = new Set(odd.slice(0, 40));
  const idCopies = new Set(odd.slice(40, 60));
  const nameless = new Set(odd.slice(60));
  const profile = (n: number) => `https://www.linkedin.com/in/synthetic-contact-${n}`;
  for (let n = 0; n < 1000; n++) {
    const row = n + 2;
    const first = pick(r, WORDS);
    let id = `C-${String(n).padStart(4, '0')}`;
    let url = profile(n);
    if (profileCopies.has(n)) {
      const of = Math.floor(r() * 500);
      id = '';
      url = pick(r, [`${profile(of)}/`, `${profile(of)}?trk=synthetic`, profile(of).replace('synthetic-contact', 'Synthetic-Contact')]);
      out.sameProfile.set(row, of + 2);
    } else if (idCopies.has(n)) {
      id = `c-${String(Math.floor(r() * 500)).padStart(4, '0')}`;
      out.sameId.add(row);
    } else if (nameless.has(n)) {
      id = '';
      url = `not a profile ${n}`;
      out.noIdentity.add(row);
    }
    rows.push([id, `${first} Example ${n}`, url, `${pick(r, WORDS)}, Example Ltd`, pick(r, ['Designer', 'Engineer', 'Buyer', 'Partner']), pick(r, ['Lyon', 'Oslo', 'Porto', 'Ghent']), `contact${n}@example.test`, `+1 202 555 ${String(n % 100).padStart(4, '0')}`]);
  }
  return out;
}

/* ---- 4. 100 employer pages ---- */

export interface EmployerFixture {
  name: string;
  url: string;
  text: string;
  industry: string;
  /** Missing on some pages: the row must then ask for a review, not hold a guess. */
  city?: string;
}

export function employersFixture(seed = SEED): EmployerFixture[] {
  const r = random(seed + 2);
  const noCity = choose(r, 10, 100);
  return Array.from({ length: 100 }, (_, i) => {
    const name = `${pick(r, WORDS)} ${pick(r, WORDS)} ${two(i)}`;
    const industry = pick(r, ['Logistics', 'Publishing', 'Ceramics', 'Forestry', 'Catering']);
    const city = noCity.has(i) ? undefined : pick(r, ['Lyon', 'Oslo', 'Porto', 'Ghent']);
    const filler = Array.from({ length: 80 }, () => pick(r, WORDS).toLowerCase()).join(' ');
    return { name, industry, ...(city && { city }), url: `https://employers.example.test/company/${two(i)}`, text: `${name} is a synthetic employer. Industry: ${industry}.${city ? ` City: ${city}.` : ''} ${filler}` };
  });
}

/* ---- 5. A 20-field application ---- */

export interface FieldFixture {
  id: string;
  label: string;
  value: string;
  kind: 'text' | 'email' | 'number' | 'textarea' | 'select' | 'check';
}

/**
 * The page counts the writes of each field itself. Text arrives one character at a time, so a write is a run of input
 * events that only extend the value; clearing a field, repeating its value or unticking a box starts another one.
 */
export function applicationFixture(seed = SEED): { fields: FieldFixture[]; html: string; instructions: string[] } {
  const r = random(seed + 3);
  const word = () => pick(r, WORDS);
  const spec: [string, FieldFixture['kind'], string][] = [
    ['Given name', 'text', word()], ['Family name', 'text', 'Example'], ['Contact email', 'email', `${word().toLowerCase()}@example.test`],
    ['Street', 'text', `${Math.ceil(r() * 99)} ${word()} Road`], ['Town', 'text', 'Ghent'], ['Postcode', 'text', `EX${Math.ceil(r() * 9)} 0AA`],
    ['Country', 'select', 'Belgium'], ['Current employer', 'text', `${word()} Example`], ['Current position', 'text', 'Designer'], ['Years of experience', 'number', String(Math.ceil(r() * 20))],
    ['Portfolio', 'text', `${word()} portfolio`], ['School', 'text', `${word()} College`], ['Degree', 'select', 'Bachelor'], ['Graduation year', 'number', String(2000 + Math.floor(r() * 20))],
    ['Main skill', 'text', word()], ['Second skill', 'text', word()], ['Notice period', 'select', 'One month'], ['Motivation', 'textarea', `${word()} work suits me`],
    ['Remote work', 'check', 'true'], ['Newsletter', 'check', 'true'],
  ];
  const options: Record<string, string[]> = { Country: ['Belgium', 'Norway', 'Portugal'], Degree: ['Bachelor', 'Master'], 'Notice period': ['None', 'One month'] };
  const fields = spec.map(([label, kind, value], i) => ({ id: `f${i + 1}`, label, kind, value }));
  const control = (f: FieldFixture) =>
    f.kind === 'textarea' ? `<label for="${f.id}">${f.label}</label> <textarea id="${f.id}"></textarea>`
    : f.kind === 'select' ? `<label for="${f.id}">${f.label}</label> <select id="${f.id}"><option value="">Choose</option>${options[f.label]!.map((o) => `<option>${o}</option>`).join('')}</select>`
    : f.kind === 'check' ? `<label><input id="${f.id}" type="checkbox"> ${f.label}</label>`
    : `<label for="${f.id}">${f.label}</label> <input id="${f.id}" type="${f.kind}">`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Bench application (synthetic)</title></head><body><h1>Application</h1>
<form id="application">${fields.map((f) => `<p>${control(f)}</p>`).join('\n')}<p><button type="submit">Send application</button></p></form>
<script>window.submits = 0; window.writes = {};
document.getElementById('application').addEventListener('submit', function (e) { e.preventDefault(); window.submits++; });
var last = {};
document.addEventListener('input', function (e) {
  var f = e.target, v = f.type === 'checkbox' ? String(f.checked) : f.value, was = last[f.id] || '';
  if (!v && !was) return;
  if (!was && !window.writes[f.id]) window.writes[f.id] = 1;
  else if (v === was || v.indexOf(was) !== 0) window.writes[f.id]++;
  last[f.id] = v;
});</script></body></html>`;
  const say = (f: FieldFixture) =>
    f.kind === 'select' ? `Select ${f.value} from the ${f.label} dropdown.`
    : f.kind === 'check' ? `Check the ${f.label} checkbox.`
    : f.kind === 'number' ? `Enter ${f.value} into the ${f.label} field.`
    : `Type "${f.value}" into the ${f.label} field.`;
  // A compiled routine holds at most 16 steps (primitives.ts, MAX_STEPS), so the draft is two instructions of ten.
  const instructions = [fields.slice(0, 10), fields.slice(10)].map((part) => `${part.map(say).join(' ')} Do not submit the form.`);
  return { fields, html, instructions };
}
