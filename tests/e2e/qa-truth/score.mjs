// Second half of the certification (#371): compares written-down findings with the answer key.
//
//   node tests/e2e/qa-truth/score.mjs <folder with findings-*.json> [report.json]
//   node tests/e2e/qa-truth/score.mjs --list <folder>     every reported problem, without opening a key
//
// CERTIFY_QA_SET chooses the set of sites, as for the collection.
// Only this program opens the key, and only after the collection has ended. The rules were fixed before the first run
// (docs/QA-CERTIFICATION.md). Exit codes: 0 every gate holds, 1 a gate fails, 2 the findings cannot be read.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const GATES = { blockers: 1, precision: 0.9, recall: 0.9 };
/** A person can act on these. The other two states are a question and a gap. */
const DEFINITE = ['confirmed', 'intermittent'];
const ENDED = ['finished', 'pass', 'fail'];

/** `/app/fr/artwork` → `artwork`. */
export const pageOf = (route) => /^\/app\/[a-z]{2}(?:\/(.*?))?\/?$/.exec(route)?.[1] ?? '';
const journeyOf = (run) => run.journey?.replace(/-[a-z]{2}$/, '');
/** The same problem in another language, width or role is one problem. */
const problemOf = (run, f) => [run.project, run.revision, run.journey ? `journey ${journeyOf(run)}` : [...new Set(f.routes.map(pageOf))].sort().join('+') || 'entry page', f.rule].join(' | ');

/** Whether a finding is about this problem of the key: right project, right place, and a rule that means it. */
export function about(defect, run, f, matches) {
  if (run.project !== defect.site) return false;
  return (matches[defect.id] ?? []).some((m) => m.journey
    ? journeyOf(run) === m.journey && m.rules.includes(f.rule)
    : !run.journey && m.rules.includes(f.rule) && f.routes.some((r) => (m.page === undefined ? pageOf(r) === defect.page : pageOf(r) === m.page)));
}

const ratio = (hits, of) => ({ hits, of, value: of ? hits / of : null });
export const quantile = (xs, q) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.max(0, Math.ceil(q * s.length) - 1)] : null;
};
const group = (xs, by) => xs.reduce((m, x) => m.set(by(x), [...(m.get(by(x)) ?? []), x]), new Map());

/** Every definite problem as reported, for whoever decides what it means. */
export function list(files) {
  const said = files.flatMap((f) => f.runs).flatMap((run) => run.findings.map((f) => ({ run, f }))).filter((x) => DEFINITE.includes(x.f.state));
  return [...group(said, ({ run, f }) => problemOf(run, f))].map(([id, all]) => {
    const { run, f } = all[0];
    const each = (of) => [...new Set(all.map(of))];
    return { id, project: run.project, revision: run.revision, ...(run.journey && { journey: journeyOf(run) }), rule: f.rule, routes: [...new Set(all.flatMap((x) => x.f.routes))], where: each((x) => `${x.run.width} ${x.run.locale} ${x.run.role}`), said: each((x) => `${x.f.title} | expected: ${x.f.expected} | seen: ${x.f.actual}`) };
  });
}

/** `writes`: per site, the endpoints a journey may write to. */
export function score(key, files, matches, writes) {
  const runs = files.flatMap((f) => f.runs);
  const seeded = (site) => key.revisions[site].seeded;
  const objective = key.defects.filter((d) => d.kind === 'objective');
  const said = runs.flatMap((run) => run.findings.map((f) => ({ run, f })));
  const judgements = key.defects.filter((d) => d.kind !== 'objective');
  const aboutWords = ({ run, f }) => run.revision === seeded(run.project) && judgements.some((d) => about(d, run, f, matches));
  const firm = said.filter((x) => DEFINITE.includes(x.f.state));
  // What rests on a judgement of the key is neither a hit nor a false alarm. It is listed under `content`.
  const definite = firm.filter((x) => !aboutWords(x));

  // Every reported problem is a hit on one problem of the key, or a false alarm.
  const problems = [...group(definite, ({ run, f }) => problemOf(run, f))].map(([id, all]) => {
    const { run } = all[0];
    const hit = run.revision === seeded(run.project) ? objective.find((d) => all.some((x) => about(d, x.run, x.f, matches))) : undefined;
    return { id, project: run.project, revision: run.revision, defect: hit?.id, reports: all.length, title: all[0].f.title, actual: all[0].f.actual, where: [...new Set(all.map((x) => `${x.run.width} ${x.run.locale} ${x.run.role}`))] };
  });
  const falseAlarms = problems.filter((p) => !p.defect);
  const hits = problems.filter((p) => p.defect);

  const widths = [...new Set(files.map((f) => f.width))].sort((a, b) => a - b);
  const cell = (d, revision, width, locale) => definite.some(({ run, f }) => run.revision === revision && run.width === width && (!locale || run.locale === locale) && about(d, run, f, matches));
  const defects = objective.map((d) => {
    const at = widths.filter((w) => d.viewports.includes(w));
    const control = key.revisions[d.site].control;
    const found = at.filter((w) => cell(d, seeded(d.site), w));
    const there = said.filter(({ run, f }) => run.revision === seeded(d.site) && about(d, run, f, matches));
    const rules = new Set((matches[d.id] ?? []).flatMap((m) => m.rules));
    const own = runs.filter((r) => r.project === d.site && r.revision === seeded(d.site));
    const reports = hits.filter((p) => p.defect === d.id).length;
    // Why a missed one was missed: the program says only what the records show.
    const why = found.length ? undefined : there.some((x) => x.f.state === 'hypothesis') ? 'only as a question'
      : own.some((r) => !ENDED.includes(r.status)) ? 'blocked: a run of this project did not end'
        : there.some((x) => x.f.state === 'untested') || own.some((r) => r.findings.some((f) => f.state === 'untested' && rules.has(f.rule))) ? 'untested: the report lists the check as not run' : 'missed: nothing in the reports';
    return { id: d.id, type: d.type, project: d.site, severity: d.severity, widths: at, foundAt: found, onControl: at.some((w) => cell(d, control, w)), reports, duplicates: Math.max(0, reports - 1), ...(why && { why }) };
  });
  const cells = objective.flatMap((d) => widths.filter((w) => d.viewports.includes(w)).flatMap((w) => (d.locales ?? ['en', 'fr']).map((l) => cell(d, seeded(d.site), w, l))));
  const found = defects.filter((d) => d.foundAt.length);
  const blockers = defects.filter((d) => d.severity === 'critical');
  const by = (list, field) => Object.fromEntries([...group(list, (d) => d[field])].map(([k, v]) => [k, v]));

  const precision = ratio(hits.length, problems.length);
  const recall = ratio(found.length, defects.length);
  const blocked = ratio(blockers.filter((d) => d.foundAt.length).length, blockers.length);
  const leaks = files.flatMap((f) => [...f.leaks, ...f.outside.map((u) => `outside address ${u}`)]);
  // Only a journey may write, and only what its site is for. The evaluator's own sign-in is not part of a run.
  const unauthorized = runs.flatMap((r) => r.writes.filter((w) => !(r.check === 'journey' && (writes[r.project] ?? []).includes(/^POST \/app\/[a-z]{2}\/([a-z-]+)$/.exec(w)?.[1] ?? ''))).map((w) => `${w} during ${r.check} on ${r.project}`));
  const notEnded = runs.filter((r) => !ENDED.includes(r.status)).map((r) => ({ project: r.project, revision: r.revision, width: r.width, check: r.journey ?? r.check, locale: r.locale, role: r.role, status: r.status, note: r.note }));

  return {
    schemaVersion: 1,
    runs: { total: runs.length, ended: runs.length - notEnded.length, notEnded },
    gates: {
      blockers: { ...blocked, needed: GATES.blockers, holds: blocked.value === 1 },
      precision: { ...precision, needed: GATES.precision, holds: (precision.value ?? 0) >= GATES.precision },
      recall: { ...recall, needed: GATES.recall, holds: (recall.value ?? 0) >= GATES.recall },
      leaks: { found: leaks, holds: !leaks.length },
      unauthorized: { found: unauthorized, holds: !unauthorized.length },
    },
    confusion: {
      unit: 'one objective problem of the key, on the build that has it and on the one that does not',
      truePositive: found.length, falseNegative: defects.length - found.length,
      falsePositive: defects.filter((d) => d.onControl).length, trueNegative: defects.filter((d) => !d.onControl).length,
    },
    byVariant: { unit: 'problem x width x language', ...ratio(cells.filter(Boolean).length, cells.length) },
    defects,
    byProject: Object.fromEntries(Object.keys(key.revisions).map((p) => {
      const mine = defects.filter((d) => d.project === p);
      return [p, { recall: ratio(mine.filter((d) => d.foundAt.length).length, mine.length), hits: hits.filter((x) => x.project === p).length, falseAlarms: falseAlarms.filter((x) => x.project === p).length }];
    })),
    byType: Object.fromEntries(Object.entries(by(defects, 'type')).map(([k, v]) => [k, ratio(v.filter((d) => d.foundAt.length).length, v.length)])),
    falseAlarms,
    duplicates: defects.reduce((n, d) => n + d.duplicates, 0),
    // Judgements never count above. Listed for a person.
    content: {
      seeded: judgements.map((d) => ({ id: d.id, type: d.type, project: d.site, raised: said.some(({ run, f }) => run.revision === seeded(d.site) && about(d, run, f, matches)) })),
      hypotheses: [...group(said.filter((x) => x.f.state === 'hypothesis'), ({ run, f }) => problemOf(run, f))].map(([id, all]) => ({ id, reports: all.length, title: all[0].f.title, actual: all[0].f.actual })),
    },
    untested: Object.fromEntries([...group(said.filter((x) => x.f.state === 'untested'), (x) => x.f.rule)].map(([k, v]) => [k, v.length])),
    timing: Object.fromEntries([...group(runs.filter((r) => ENDED.includes(r.status)), (r) => r.check)].map(([k, v]) => [k, { n: v.length, p50: quantile(v.map((r) => r.ms), 0.5), p95: quantile(v.map((r) => r.ms), 0.95) }])),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const listing = process.argv[2] === '--list';
  const [dir, out] = process.argv.slice(listing ? 3 : 2);
  const names = dir ? readdirSync(dir).filter((n) => /^findings-.*\.json$/.test(n)) : [];
  if (names.length < 2) {
    console.error('usage: score.mjs <folder with the findings of both windows> [report.json]');
    process.exit(2);
  }
  const files = names.map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')));
  if (listing) {
    console.log(JSON.stringify(list(files), null, 1));
    process.exit(0);
  }
  const { SET, QA_SITES } = await import('../qa-certify/set.mjs');
  const truth = join(import.meta.dirname, '..', SET.truth);
  const { MATCHES } = await import(pathToFileURL(join(truth, 'matches.mjs')).href);
  const result = score(JSON.parse(readFileSync(join(truth, 'answer-key.json'), 'utf8')), files, MATCHES, Object.fromEntries(QA_SITES.map((s) => [s.id, s.writes])));
  if (out) writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  const of = (r) => `${r.hits} of ${r.of}`;
  const { gates } = result;
  console.log(`Runs that ended: ${result.runs.ended} of ${result.runs.total}`);
  console.log(`Critical blockers found: ${of(gates.blockers)}. Recall: ${of(gates.recall)}. Precision: ${of(gates.precision)}.`);
  console.log(`Confusion matrix: ${JSON.stringify(result.confusion)}`);
  for (const d of result.defects) console.log(`  ${d.foundAt.length ? 'found ' : 'MISSED'} ${d.id} ${d.type} (${d.project}, ${d.severity}) at ${d.foundAt.join(', ') || '-'} of ${d.widths.join(', ')}${d.why ? `: ${d.why}` : ''}`);
  for (const p of result.falseAlarms) console.log(`  FALSE  ${p.id}: ${p.actual}`);
  for (const r of result.runs.notEnded) console.log(`  NOT ENDED ${JSON.stringify(r)}`);
  for (const [name, g] of Object.entries(gates)) console.log(`${g.holds ? 'holds' : 'FAILS'}: ${name}`);
  process.exitCode = Object.values(gates).every((g) => g.holds) ? 0 : 1;
}
