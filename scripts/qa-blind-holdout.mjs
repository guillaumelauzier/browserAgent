#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { QA_LOCALES, QA_SITES } from '../tests/e2e/qa-certify/set.mjs';

if (process.env.CERTIFY_QA_SET !== '3') throw new Error('The blind holdout requires CERTIFY_QA_SET=3.');

const root = resolve(import.meta.dirname, '..');
const suite = 'tests/e2e/qa-certify';
const inputPaths = [
  'src', 'extension', 'scripts/qa-blind-holdout.mjs', '.github/workflows/qa-holdout-replay.yml',
  'tests/e2e/fixtures.ts', 'tests/e2e/server.mjs', 'tests/e2e/qa-sites-3', suite,
  'tests/e2e/qa-truth-3/answer-key.json', 'tests/e2e/qa-truth/score.mjs',
  'package.json', 'package-lock.json', '.nvmrc', 'playwright.config.ts', 'playwright.preflight.ts',
  'vite.config.ts', 'vite.content.config.ts', 'vite.shared.ts',
];
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const inputs = () => Object.fromEntries(inputPaths.map((path) => [path, git('rev-parse', '--verify', `HEAD:${path}`)]));
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));

function collectionShape(dir) {
  const expectedFiles = { desktop: 1440, mobile: 390 };
  const observed = readdirSync(dir).filter((name) => /^findings-.*\.json$/.test(name)).sort();
  if (observed.join(',') !== 'findings-desktop.json,findings-mobile.json') throw new Error('The collection must contain exactly a mobile and desktop findings file.');
  const journeys = read(join(root, suite, 'journeys-3.json'));
  const checksFor = (site) => {
    const checks = [['site_map', 'en', 'anonymous']];
    for (const locale of QA_LOCALES) {
      checks.push(['ux_audit', locale, 'anonymous']);
      if (site.role === 'member') checks.push(['ux_audit', locale, 'member']);
    }
    for (const journey of journeys.filter((spec) => spec.id.startsWith(`${site.id}-`))) {
      checks.push(['journey', journey.id.slice(-2), journey.role === 'Demo Member' ? 'member' : 'anonymous', journey.id]);
    }
    return checks;
  };
  const keyOf = (project, revision, check, locale, role, journey) => JSON.stringify([project, revision, check, locale, role, journey ?? null]);
  const expected = new Set(QA_SITES.flatMap((site) => site.revisions.flatMap((revision) => checksFor(site).map((parts) => keyOf(site.id, revision, ...parts)))));
  if (QA_SITES.length !== 5 || !expected.size) throw new Error('The holdout must cover five sites and a nonempty case matrix.');
  const count = {};
  for (const [device, width] of Object.entries(expectedFiles)) {
    const details = read(join(dir, `findings-${device}.json`));
    if (details.schemaVersion !== 1 || details.device !== device || details.width !== width || !Array.isArray(details.runs)
      || !Array.isArray(details.outside) || !Array.isArray(details.leaks) || details.runs.length !== expected.size) {
      throw new Error(`The ${device} findings file does not cover the expected matrix.`);
    }
    const pending = new Set(expected);
    for (const run of details.runs) {
      const { project, revision, check, locale, role, journey } = run;
      if (run.width !== width || run.device !== device || !Array.isArray(run.findings) || !Array.isArray(run.writes)
        || !pending.delete(keyOf(project, revision, check, locale, role, journey))) {
        throw new Error(`The ${device} findings file has a duplicate, invalid or unexpected case.`);
      }
    }
    count[device] = details.runs.length;
  }
  return count;
}

const [action, output] = process.argv.slice(2);
const dir = resolve(output ?? 'qa-certification-3');
const receipt = join(dir, 'provenance.json');
if (action === 'record') {
  if (git('status', '--porcelain', '--untracked-files=no')) throw new Error('The collection requires a clean tracked tree.');
  const cases = collectionShape(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(receipt, JSON.stringify({
    schemaVersion: 1, set: 3, commit: git('rev-parse', 'HEAD'), inputs: inputs(), cases,
  }, null, 2) + '\n');
  console.log(`Collected ${cases.mobile} mobile and ${cases.desktop} desktop cases at a frozen revision.`);
} else if (action === 'verify' || action === 'verify-replay') {
  const source = read(receipt);
  if (source.schemaVersion !== 1 || source.set !== 3 || !/^[a-f0-9]{40}$/.test(source.commit)
    || Object.entries(inputs()).some(([path, hash]) => source.inputs?.[path] !== hash)
    || JSON.stringify(collectionShape(dir)) !== JSON.stringify(source.cases)) {
    throw new Error('The collection does not match the frozen application, sites, key, and journey inputs.');
  }
  if (action === 'verify-replay' && source.commit !== git('rev-parse', 'HEAD')) throw new Error('The replay did not use this commit.');
  console.log(`Scoring the completed collection at ${source.commit}.`);
} else {
  throw new Error('Usage: CERTIFY_QA_SET=3 node scripts/qa-blind-holdout.mjs record|verify|verify-replay [output-directory]');
}
