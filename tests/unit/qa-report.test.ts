/** QA report formats (#355). Synthetic runs only; not a live check of any site. */
import { describe, expect, it } from 'vitest';
import { parseCsv } from '../../src/integrations/table/csv';
import { sha256Hex } from '../../src/research/orchestration/promptLibrary';
import { buildSnapshot } from '../../src/qa/findings/group';
import type { RawObservation } from '../../src/qa/findings/contract';
import { annotate, restoreAnnotation, type Annotation, type AnnotationPatch } from '../../src/qa/report/annotations';
import { guardCell, renderCsv } from '../../src/qa/report/csv';
import { FORMATS, exportReport } from '../../src/qa/report/export';
import { REPORT_CSS, escapeHtml, renderHtml } from '../../src/qa/report/html';
import { readReport, renderJson } from '../../src/qa/report/json';
import { escapeMarkdown, renderMarkdown } from '../../src/qa/report/markdown';
import { createRun, type QaRun } from '../../src/qa/report/run';
import { COUNT_LABELS, buildReport, type CountKey, type ReportFilter } from '../../src/qa/report/view';
import { kept, seeded } from '../fixtures/qa/observations';
import { facts, makeRun, mixedObservations } from '../fixtures/qa/reportRun';

const NOW = Date.UTC(2026, 0, 6);
const KEYS = Object.keys(COUNT_LABELS) as CountKey[];

function note(fingerprint: string, patch: AnnotationPatch, now = NOW): Annotation {
  const r = annotate(fingerprint, undefined, patch, now);
  if (!r.ok) throw new Error(r.reason);
  return r.value;
}
const htmlOf = (text: string) => new DOMParser().parseFromString(text, 'text/html');
const tableRows = (md: string) => md.split('\n').filter((l) => l.startsWith('| ')).map((l) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim()));

/** The counts as a reader of each format finds them, not as the view gives them. */
function countsIn(run: QaRun, notes: Annotation[], filter: ReportFilter) {
  const label = new Map(KEYS.map((k) => [COUNT_LABELS[k] as string, k]));
  const collect = (rows: string[][]) => {
    const of = (col: number) => Object.fromEntries(rows.flatMap((r) => (r.length === 3 && label.has(r[0]!) ? [[label.get(r[0]!)!, Number(r[col])]] : [])));
    return { shown: of(1), totals: of(2) };
  };
  const doc = htmlOf(renderHtml(buildReport(run, notes, filter)));
  const json = JSON.parse(renderJson(run, notes, filter)) as { shown: { counts: unknown; findings: string[] }; totals: unknown };
  const csv = parseCsv(renderCsv(buildReport(run, notes, filter)));
  return {
    markdown: collect(tableRows(renderMarkdown(buildReport(run, notes, filter)))),
    html: collect([...doc.querySelectorAll('tr')].map((tr) => [...tr.children].map((c) => c.textContent ?? ''))),
    json: { shown: json.shown.counts, totals: json.totals },
    details: { html: doc.querySelectorAll('article.finding').length, json: json.shown.findings.length },
    csv,
  };
}

describe('a mixed run in every format', () => {
  it('gives the same counts, also with a filter', async () => {
    const run = await makeRun();
    const [first] = run.snapshot.defects;
    const notes = [note(first!.fingerprint, { owner: 'Checkout team', retest: { status: 'blocked', note: 'No test build' } })];
    const whole = buildReport(run, notes).totals;
    expect(whole).toMatchObject({ findings: 4, confirmed: 1, intermittent: 1, hypothesis: 1, untested: 1, repeats: 2, blockers: 1, barriers: 1, blocked: 1, 'not-retested': 3 });

    for (const filter of [{}, { device: '390x844' }, { severity: 'high', audience: 'staff' }, { state: 'untested' }, { route: '/nowhere' }] satisfies ReportFilter[]) {
      const { shown, totals } = buildReport(run, notes, filter);
      const got = countsIn(run, notes, filter);
      expect(totals).toEqual(whole);
      expect(got.markdown).toEqual({ shown, totals });
      expect(got.html).toEqual({ shown, totals });
      expect(got.json).toEqual({ shown, totals });
      expect(got.details).toEqual({ html: shown.findings, json: shown.findings });

      const [head, ...rows] = got.csv;
      const col = (name: string) => rows.map((r) => r[head!.indexOf(name)]!);
      const tally = (name: string, value: string) => col(name).filter((v) => v === value).length;
      expect(new Set(col('findings_in_file'))).toEqual(new Set([`${shown.findings}`]));
      expect(new Set(col('findings_in_run'))).toEqual(new Set([`${totals.findings}`]));
      expect(col('finding').filter(Boolean)).toHaveLength(shown.findings);
      for (const [name, keys] of [['class', ['confirmed', 'intermittent', 'hypothesis', 'untested']], ['severity', ['critical', 'high', 'medium', 'low']], ['priority', ['P0', 'P1', 'P2', 'P3']], ['retest_status', ['not-retested', 'passed', 'failed', 'blocked']]] as const)
        for (const k of keys) expect(tally(name, k), `${name} ${k}`).toBe(shown[k]);
    }
  });

  it('counts tested against planned, and says why the rest was not tested', async () => {
    const v = buildReport(await makeRun());
    expect(v.coverage.map((c) => [c.area, c.counts.tested, c.planned])).toEqual([['journey', 1, 3], ['role', 1, 1], ['device', 1, 2], ['route', 1, 1]]);
    const md = renderMarkdown(v);
    expect(md).toContain('| Journeys | 3 | 1 of 3 | 1 | 1 | 0 |');
    expect(md).toContain('| Journeys | Return an item | Blocked | The sign-in page asked for a code |');
    expect(md).toContain('### Not supported\n\n| Area | Item | Reason |\n| --- | --- | --- |\n| Devices | Watch | This size cannot be emulated |');
    expect(md).toContain('- **Duration:** 12 min 34 s');
  });

  it('says Incomplete before anything else', async () => {
    const run = await makeRun();
    const v = buildReport(run);
    expect(renderMarkdown(v).split('\n').slice(0, 3).join('\n')).toMatch(/^# QA report\n\n> \*\*Incomplete\.\*\* The run stopped before its end\. 1 planned item was not run\. 1 planned item was blocked\. 1 check did not run\.$/);
    expect(htmlOf(renderHtml(v)).querySelector('h1 + p.notice.warning')?.textContent).toMatch(/^Incomplete\./);
    expect(JSON.parse(renderJson(run))).toMatchObject({ runState: 'Incomplete', incompleteBecause: v.incompleteBecause });
    const [head, ...rows] = parseCsv(renderCsv(v));
    expect(rows.every((r) => r[head!.indexOf('run_state')] === 'Incomplete')).toBe(true);
  });

  it('is complete only when nothing planned is open', async () => {
    const tested = facts().coverage.filter((c) => c.outcome === 'tested');
    const observations = mixedObservations().filter((o) => o.attempts > 0);
    expect(buildReport(await makeRun({ status: 'completed', coverage: tested }, observations)).complete).toBe(true);
    expect(buildReport(await makeRun({ status: 'completed', coverage: [] }, observations)).incompleteBecause).toEqual(['No plan was recorded, so it is unknown what was left out.']);
    expect(buildReport(await makeRun({ status: 'completed', coverage: tested })).incompleteBecause).toEqual(['1 check did not run.']);
    const coverage = facts().coverage.filter((c) => c.outcome === 'tested' || c.outcome === 'unsupported');
    // All supported work is done: complete. What is not supported stays visible everywhere and is never tested.
    const finished = await makeRun({ status: 'completed', coverage }, observations);
    const view = buildReport(finished);
    expect(view).toMatchObject({ complete: true, incompleteBecause: [], gaps: [], notSupported: [{ name: 'Watch' }] });
    expect(view.coverage.find((c) => c.area === 'device')!.counts).toMatchObject({ tested: coverage.filter((c) => c.area === 'device' && c.outcome === 'tested').length, unsupported: 1 });
    for (const text of [renderMarkdown(view), htmlOf(renderHtml(view)).body.textContent!]) {
      expect(text).toContain('Not supported');
      expect(text).toContain('This size cannot be emulated');
      expect(text).not.toContain('Incomplete');
    }
    const [head, first] = parseCsv(renderCsv(view));
    expect([first![head!.indexOf('run_state')], first![head!.indexOf('not_supported')]]).toEqual(['Complete', 'Devices: Watch']);
    expect(JSON.parse(renderJson(finished))).toMatchObject({ runState: 'Complete', run: { facts: { coverage: expect.arrayContaining([expect.objectContaining({ name: 'Watch', outcome: 'unsupported' })]) } } });
    // The same work, stopped early.
    expect(buildReport(await makeRun({ status: 'partial', coverage }, observations))).toMatchObject({ complete: false, incompleteBecause: ['The run stopped before its end.'], notSupported: [{ name: 'Watch' }] });
  });

  it('keeps observed and suggested apart, and resolves every link inside the page', async () => {
    const run = await makeRun();
    const [first] = run.snapshot.defects;
    const v = buildReport(run, [note(first!.fingerprint, { suggestion: { before: 'Save', after: 'Save order' } })]);
    const doc = htmlOf(renderHtml(v));
    const article = doc.getElementById(`f-${first!.fingerprint}`)!.closest('article')!;
    expect(article.querySelector('.suggested')!.textContent).toContain('Save order');
    expect(article.querySelector('.observed')!.textContent).not.toContain('Save order');
    expect(article.querySelector('.observed')!.textContent).toContain('Evidence left out for privacy');

    const links = [...doc.querySelectorAll('a')];
    const targets = links.map((a) => a.getAttribute('href')!);
    expect(targets.filter((t) => t.startsWith('#e-'))).toHaveLength(3);
    for (const [i, t] of targets.entries()) {
      expect(t).toMatch(/^#/);
      expect(doc.getElementById(t.slice(1))?.textContent).toBe(links[i]!.textContent);
    }
    const md = renderMarkdown(v);
    for (const ref of ['run-1/obs-1/log-1', 'run-1/obs-1/shot-1m', 'run-1/obs-2/log-1']) expect(md.split(ref)).toHaveLength(3);
    expect(md).not.toContain('run-1/obs-1/shot-1 ');
  });

  it('states the filter and what the whole run has', async () => {
    const run = await makeRun();
    const v = buildReport(run, [], { severity: 'high', device: '1280x800' });
    expect(renderMarkdown(v)).toContain('> **Filtered.** Severity: high; Device: 1280x800. 1 of 4 findings shown.');
    expect(htmlOf(renderHtml(v)).body.textContent).toContain('1 of 4 findings shown');
    const none = parseCsv(renderCsv(buildReport(run, [], { route: '/nowhere' })));
    expect(none).toHaveLength(2);
    expect(none[1]!.slice(1, 6)).toEqual(['Incomplete', expect.stringContaining('blocked'), 'Route: /nowhere', '0', '4']);
  });

  it('matches a filter on one occurrence, not on parts of several', async () => {
    const run = await makeRun();
    expect(buildReport(run, [], { audience: 'staff', device: '1280x800' }).shown.findings).toBe(1);
    expect(buildReport(run, [], { audience: 'staff', device: '390x844' }).shown.findings).toBe(0);
  });

  it('uses the filtered condition for reproduction steps and exported evidence', async () => {
    const run = await makeRun(facts(), [
      kept({ actual: 'Mobile receipt missing', steps: ['Open the mobile form'], evidence: [{ kind: 'text', ref: 'mobile', text: 'Mobile receipt missing' }] }),
      kept({ id: 'obs-2', viewport: { width: 1280, height: 800 }, actual: 'Desktop receipt missing', steps: ['Open the desktop form'], evidence: [{ kind: 'text', ref: 'desktop', text: 'Desktop receipt missing' }] }),
      kept({ id: 'obs-3', viewport: { width: 1280, height: 800 }, failures: 0 }),
    ]);
    const view = buildReport(run, [], { device: '1280x800' });
    expect(view.passedObservations).toBe(1);
    // The check of that pass failed elsewhere, so the sentence is about the observation and not about the check.
    expect(renderMarkdown(view)).toContain('1 observation that found no problem.');
    expect(view.findings[0]).toMatchObject({ actual: 'Desktop receipt missing', steps: ['Open the desktop form'], devices: ['1280x800'] });
    expect(view.findings[0]!.occurrences.map((o) => o.device)).toEqual(['1280x800', '1280x800']);
    expect(renderMarkdown(view)).not.toContain('Mobile receipt missing');
  });
});

describe('reading a JSON report back', () => {
  it('still reads the committed file, which the browser test uses', async () => {
    // After an intended change of the format, update it with `vitest -u`. Older files must stay readable.
    await expect(renderJson(await makeRun())).toMatchFileSnapshot('../fixtures/qa/mixed-run.json');
  });

  it('gives the same run and the same reports', async () => {
    const run = await makeRun();
    const notes = [note(run.snapshot.defects[0]!.fingerprint, { owner: 'Checkout team', criteria: ['Order is listed', 'No error'], suggestion: { before: 'a', after: 'b' }, retest: { status: 'failed' } })];
    const back = await readReport(renderJson(run, notes, { severity: 'high' }), NOW);
    if (!back.ok) throw new Error(back.reason);
    expect(back.refusedNotes).toBe(0);
    for (const format of FORMATS) expect(exportReport(back.run, back.annotations, {}, format).text).toBe(exportReport(run, notes, {}, format).text);
  });

  it('redacts or leaves out what was changed in the file, and says so', async () => {
    const run = await makeRun();
    const file = JSON.parse(renderJson(run, [note(run.snapshot.defects[0]!.fingerprint, { owner: 'Team' })])) as any;
    file.run.facts.coverage[1].reason = 'Ask avery.fictional@example.com';
    file.run.findings.observations[0].actual = 'Shown to avery.fictional@example.com';
    file.annotations[0].owner = 'avery.fictional@example.com';
    file.annotations.push({ fingerprint: 'qaf1_00000000000000000000000000000000', criteria: [] }, { fingerprint: '<b>' });
    file.totals.findings = 99;
    const back = await readReport(JSON.stringify(file), NOW);
    if (!back.ok) throw new Error(back.reason);
    expect(back.run.leftOut).toBe(1);
    expect(back.refusedNotes).toBe(2);
    const v = buildReport(back.run, back.annotations);
    expect(v.totals.findings).toBe(4);
    expect(v.incompleteBecause.at(-1)).toBe('1 saved record was left out because it did not pass the privacy check.');
    for (const format of FORMATS) expect(exportReport(back.run, back.annotations, {}, format).text).not.toContain('avery');
  });

  it.each([['not json', 'not valid JSON'], ['null', 'not a QA report'], ['{"schema":"qa-report/2","annotations":[]}', 'not a QA report'], ['{"schema":"qa-report/1","annotations":[]}', 'missing or damaged'], ['{"schema":"qa-report/1","annotations":[],"run":{"facts":{},"findings":{}}}', 'unknown format']])('refuses %s', async (json, reason) => {
    expect(await readReport(json, NOW)).toEqual({ ok: false, reason: expect.stringContaining(reason) });
  });
});

describe('run facts and notes', () => {
  it('refuses facts that contradict themselves', async () => {
    const snapshot = await buildSnapshot([kept()]);
    const bad = [{ id: 'a b' }, { endedAt: 0 }, { startedAt: 9e15, endedAt: 9e15 }, { status: 'completed' as const, endedAt: undefined as never }, { coverage: [{ area: 'journey' as const, name: 'Buy', outcome: 'blocked' as const }] }, { coverage: null as never }];
    for (const over of bad) expect(createRun(facts(over), snapshot).ok, JSON.stringify(over)).toBe(false);
    expect(createRun(facts(), { ...snapshot }).ok).toBe(false);
  });

  it('cannot be changed, and a copy is not accepted', async () => {
    const run = await makeRun();
    expect(() => ((run.facts.coverage[0] as { name: string }).name = 'x')).toThrow();
    expect(() => buildReport({ ...run })).toThrow('redacted run');
    expect(() => buildReport(run, [{ fingerprint: run.snapshot.defects[0]!.fingerprint, criteria: ['raw'] }])).toThrow('redacted run');
  });

  it('changes only the given parts of a note', () => {
    const fp = `qaf1_${'a'.repeat(32)}`;
    const first = note(fp, { owner: 'Team', criteria: ['Works'], retest: { status: 'passed', note: 'ok' } }, 5);
    const step = (patch: AnnotationPatch) => annotate(fp, first, patch, 9);
    expect(step({ owner: 'Other' })).toEqual({ ok: true, value: { ...first, owner: 'Other' } });
    expect(step({ retest: { status: 'failed' } })).toEqual({ ok: true, value: { ...first, retest: { status: 'failed', at: 9 } } });
    expect(step({ owner: '', criteria: [], retest: { status: 'not-retested' } })).toEqual({ ok: true, value: { fingerprint: fp, criteria: [] } });
    expect(step({ retest: { status: 'fixed' as never } }).ok).toBe(false);
    expect(annotate('nope', undefined, {}, 9).ok).toBe(false);
    expect(restoreAnnotation({ ...first, retest: { status: 'passed', at: 50 } }, 9)).toMatchObject({ ok: true, value: { retest: { at: 9 } } });
  });

  it('does not call a finding passed when it failed again after the retest', async () => {
    const run = await makeRun();
    const f = run.snapshot.defects[0]!;
    const seen = Math.max(...f.occurrences.map((o) => o.observedAt));
    const status = (at: number) => buildReport(run, [note(f.fingerprint, { retest: { status: 'passed' } }, at)]).findings.find((x) => x.fingerprint === f.fingerprint)!.retest.status;
    expect(status(seen - 1)).toBe('failed');
    expect(status(seen + 1)).toBe('passed');
  });
});

describe('untrusted text', () => {
  const HOSTILE = [
    '<img src=x onerror=alert(1)>',
    '</style><script>alert(1)</script>',
    '[click](javascript:alert(1)) ![pic](//evil.example.test/x.png)',
    '@octocat fixes #12 and GH-13 in deadbee1',
    'www.evil.example.test http://evil.example.test',
    '| a | b | ``` ~~~ `x` $y$ :smile:',
    '&lt;b&gt; "quoted" \'single\'',
  ];
  const START_OF_LINE = ['- item', '+ item', '1. item', '# title', '> quote', '=cmd()', '---'];

  it.each([...HOSTILE, ...START_OF_LINE])('is only text in Markdown: %s', (text) => {
    const out = escapeMarkdown(text);
    expect(out).not.toMatch(/(?<!\\)[<>[\]|`~!$]/);
    expect(out).not.toMatch(/@\w|#\d|GH-\d|:\/\/|www\.|\bdeadbee1\b/);
    expect(out).not.toMatch(/^(?:[-+=#>]|\d+[.)])/);
    // Nothing is lost: without the escapes it is the same text.
    expect(out.replace(/\u2060/g, '').replace(/\\(?=[^\w\s])/g, '')).toBe(text);
  });

  it('adds no element, link or attribute to the page', async () => {
    const plain = htmlOf(renderHtml(buildReport(await makeRun())));
    const hostile = { title: HOSTILE[0]!, actual: HOSTILE[1]!, expected: HOSTILE[2]!, userState: HOSTILE[6]!, build: '"><b>1' } satisfies Partial<RawObservation>;
    const run = await makeRun({ coverage: facts().coverage.map((c) => (c.reason ? { ...c, reason: HOSTILE[1]! } : c)) }, mixedObservations(hostile));
    const f = run.snapshot.defects.find((d) => d.component === 'checkout-form')!;
    const text = renderHtml(buildReport(run, [note(f.fingerprint, { owner: HOSTILE[0]!, retest: { status: 'failed', note: HOSTILE[1]! } })]));
    const doc = htmlOf(text);
    const shape = (d: Document) => [...d.querySelectorAll('*')].map((e) => `${e.tagName} ${e.getAttributeNames().join()}`).join('\n');
    expect(shape(doc)).toBe(shape(plain));
    expect(doc.body.textContent).toContain('<script>');
    expect(doc.querySelectorAll('script, img, iframe, link, object, form')).toHaveLength(0);
    expect(escapeHtml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
  });

  it('allows only its own style in the page', async () => {
    const doc = htmlOf(renderHtml(buildReport(await makeRun())));
    const hash = btoa(String.fromCharCode(...(await sha256Hex(REPORT_CSS)).match(/../g)!.map((h) => parseInt(h, 16))));
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute('content')).toBe(`default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'`);
    expect(doc.querySelector('style')!.textContent).toBe(REPORT_CSS);
    expect(doc.querySelectorAll('[style], [src]')).toHaveLength(0);
    expect(REPORT_CSS).not.toMatch(/url\(|@import/);
  });

  it('cannot start a formula in the CSV', async () => {
    const run = await makeRun({}, mixedObservations({ title: '=HYPERLINK("x")', actual: '+1', expected: 'x' }));
    const f = run.snapshot.defects.find((d) => d.component === 'checkout-form')!;
    const [, ...rows] = parseCsv(renderCsv(buildReport(run, [note(f.fingerprint, { owner: '-2+3', criteria: ['@SUM(1)'], suggestion: { before: '=1', after: '\t=1' } })])));
    expect(rows.flat().filter((c) => /^\s*[=+\-@]/.test(c))).toEqual([]);
    expect(rows.flat()).toContain(`'=HYPERLINK("x")`);
    for (const v of [' =1', '\n+1', '\u00a0@x', '  -1']) expect(guardCell(v)).toBe(`'${v}`);
  });
});

it('no seeded private value reaches any format', async () => {
  const random = seeded(355);
  const pick = (n: number) => Math.floor(random() * n);
  const word = () => Array.from({ length: 8 }, () => 'bcdfghjklmnpqrstvwxz'[pick(20)]).join('');
  for (let round = 0; round < 25; round++) {
    const person = `${word()} ${word()}`;
    const secrets = [`${word()}@example.com`, `+1 415 555 0${100 + pick(100)}`, `sk-test-${word()}${word()}${pick(1e6)}A9`, `${word()}pw${pick(1e4)}`];
    const text = `Seen by ${person}, ${secrets[0]}, ${secrets[1]}, key ${secrets[2]}, password: ${secrets[3]}, https://${word()}.example.test/account/${secrets[3]}?token=${secrets[2]}`;
    const observation = { title: `Order lost ${text}`.slice(0, 150), actual: text, expected: text, steps: [text], userState: text, workaround: text, formValues: [{ field: 'Name', value: person }], evidence: [{ kind: 'text', ref: 'log-1', text }] } satisfies Partial<RawObservation>;
    const run = await makeRun({ privateValues: [person], coverage: [{ area: 'journey', name: text, outcome: 'blocked', reason: text }, { area: 'route', name: `https://shop.example.test/user/${person.split(' ')[0]}?mail=${secrets[0]}`, outcome: 'tested' }] }, [kept(observation)]);
    // Names in notes are the owner's own words; everything else goes.
    const typed = text.replace(person, 'someone');
    const notes = [note(run.snapshot.defects[0]!.fingerprint, { owner: secrets[0]!, criteria: [typed], suggestion: { before: typed, after: typed }, retest: { status: 'failed', note: typed } })];
    for (const format of FORMATS) {
      const out = exportReport(run, notes, {}, format).text.replace(/[\\\u2060]/g, '').toLowerCase();
      for (const s of [...secrets, ...person.split(' ')]) expect(out, `${format}, round ${round}`).not.toContain(s.toLowerCase());
    }
  }
});
