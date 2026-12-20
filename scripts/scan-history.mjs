#!/usr/bin/env node
// History secret-hygiene scan (#2): runs the privacy-scan.mjs rules and the
// privateScan.mjs patterns over every line added by every commit reachable
// from a ref (default: HEAD). Read-only: it never rewrites history.
//
// Output is a sanitized summary: commit and line counts, and finding counts by
// rule. Matched values, fingerprints and private identifiers are never printed.
// `--details` adds one `commit path rule` line per finding (still no value), for
// a private follow-up; do not paste those lines into public trackers.
//
// A finding is dropped when the value is a recognisable synthetic placeholder,
// when its fingerprint is a reviewed entry in scripts/privacy-allowlist.json
// (any path: files move between commits), or when it matches a reviewed
// literal/pattern in scripts/private-data-allowlist.json.
//
// Usage: node scripts/scan-history.mjs [<ref>] [--details] [--json] [--root <repo>]
// Exit code: 0 no findings, 1 findings, 2 usage error.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { scanText as scanRules } from './privacy-scan.mjs';
import { compileAllowlist, isScannable, scanText as scanPrivate } from './privateScan.mjs';

/**
 * @typedef {{ commit: string, path: string, rule: string, fingerprint?: string }} HistoryFinding
 * @typedef {{ commits: number, addedLines: number, skippedFiles: number, findings: HistoryFinding[] }} HistoryResult
 */

/**
 * Scans `git log -p` text, line by line. Pure: takes an iterable of lines.
 * @param {Iterable<string> | AsyncIterable<string>} lines
 * @param {{ allowFingerprints?: Set<string>, allow?: ((match: string, id: string) => boolean)[] }} [opts]
 * @returns {Promise<HistoryResult>}
 */
export async function scanLog(lines, opts = {}) {
  const allowFingerprints = opts.allowFingerprints ?? new Set();
  const allow = opts.allow ?? [];
  /** @type {HistoryFinding[]} */
  const findings = [];
  let commit = '';
  let path = '';
  let scannable = false;
  let commits = 0;
  let addedLines = 0;
  let skippedFiles = 0;
  for await (const line of lines) {
    if (line.startsWith('commit ')) {
      commit = line.slice(7, 47);
      commits++;
      continue;
    }
    if (line.startsWith('+++ ')) {
      path = line === '+++ /dev/null' ? '' : line.replace(/^\+\+\+ b\//, '');
      scannable = !!path && isScannable(path);
      if (path && !scannable) skippedFiles++;
      continue;
    }
    if (!scannable || !line.startsWith('+')) continue;
    const text = line.slice(1);
    addedLines++;
    /** @type {Set<string>} */
    const rules = new Set();
    for (const f of scanRules(text, path)) {
      if (allowFingerprints.has(f.fingerprint)) continue;
      rules.add(f.rule);
      findings.push({ commit, path, rule: f.rule, fingerprint: f.fingerprint });
    }
    // The #44 patterns overlap the rules above; report only what they add.
    for (const f of scanPrivate(text, { allow })) {
      const rule = `private:${f.kind}`;
      const twin = { 'google-doc': 'google-doc', 'drive-folder': 'google-drive', 'drive-file': 'google-drive', 'openai-key': 'openai-key', 'anthropic-key': 'anthropic-key', 'google-api-key': 'google-api-key', 'github-token': 'github-token', 'github-pat': 'github-token', 'private-key': 'private-key', 'chatgpt-conversation': 'chatgpt-conversation', 'perplexity-conversation': 'perplexity-thread', 'gemini-conversation': 'gemini-conversation', 'chatgpt-share': 'chatgpt-conversation', 'gemini-share': 'gemini-conversation', 'perplexity-page': 'perplexity-thread', 'grok-conversation': 'grok-conversation', 'deepseek-conversation': 'deepseek-conversation', 'claude-conversation': 'claude-conversation' }[f.kind];
      if (twin && rules.has(twin)) continue;
      findings.push({ commit, path, rule });
    }
  }
  return { commits, addedLines, skippedFiles, findings };
}

/** Finding counts by rule, sorted by rule id. @param {HistoryFinding[]} findings */
export function summarize(findings) {
  /** @type {Map<string, { findings: number, commits: Set<string>, paths: Set<string> }>} */
  const by = new Map();
  for (const f of findings) {
    const e = by.get(f.rule) ?? { findings: 0, commits: new Set(), paths: new Set() };
    e.findings++;
    e.commits.add(f.commit);
    e.paths.add(f.path);
    by.set(f.rule, e);
  }
  return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([rule, e]) => ({ rule, findings: e.findings, commits: e.commits.size, paths: e.paths.size }));
}

async function main(argv) {
  let root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  let ref = 'HEAD';
  let details = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--details') details = true;
    else if (a === '--json') json = true;
    else if (a === '--root') root = resolve(argv[++i] ?? '.');
    else if (a.startsWith('-')) {
      console.error(`scan-history: unknown argument ${a}`);
      return 2;
    } else ref = a;
  }
  const reviewed = JSON.parse(readFileSync(resolve(root, 'scripts/privacy-allowlist.json'), 'utf8')).entries ?? [];
  const allowFingerprints = new Set(reviewed.map((e) => e.fingerprint).filter(Boolean));
  const allow = compileAllowlist(JSON.parse(readFileSync(resolve(root, 'scripts/private-data-allowlist.json'), 'utf8')).entries);
  const git = spawn('git', ['log', '-p', '--no-color', '--no-ext-diff', '--format=commit %H', '--diff-filter=AMRC', '--cc', ref], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  const done = new Promise((res) => git.on('close', res));
  const r = await scanLog(createInterface({ input: git.stdout, crlfDelay: Infinity }), { allowFingerprints, allow });
  if ((await done) !== 0) {
    console.error(`scan-history: git log failed for ${ref}`);
    return 2;
  }
  const summary = summarize(r.findings);
  if (json) console.log(JSON.stringify({ ref, commits: r.commits, addedLines: r.addedLines, skippedFiles: r.skippedFiles, findings: r.findings.length, byRule: summary }, null, 2));
  else {
    for (const s of summary) console.log(`scan-history: ${s.rule}: ${s.findings} findings in ${s.commits} commits, ${s.paths} paths`);
    console.log(`scan-history: ${ref}: ${r.commits} commits, ${r.addedLines} added lines scanned, ${r.skippedFiles} lockfile/binary file diffs skipped, ${r.findings.length} findings`);
  }
  if (details) for (const f of r.findings) console.log(`${f.commit.slice(0, 12)} ${f.path} ${f.rule}`);
  return r.findings.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
