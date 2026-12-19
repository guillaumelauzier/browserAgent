#!/usr/bin/env node
/**
 * Read-only repository security settings audit (#46).
 *
 *   npm run audit:repo-security -- [--repo owner/name] [--branch main] [--json]
 *
 * Performs only GET requests through the authenticated GitHub CLI (`gh api -X
 * GET`) and prints a classification (enabled / disabled / unavailable /
 * unknown) per setting. It never changes a setting: any argument list that
 * is not an explicit GET is refused before gh is started. Endpoints the token
 * cannot read are reported as unavailable, not guessed.
 */
import { execFile } from 'node:child_process';
import { AUDIT_ENDPOINTS, classifyResponse, endpointPath, ghGetArgs, parseGhInclude, toMarkdown } from './repo-security-audit.mjs';

function option(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const repo = option('--repo', 'guillaumelauzier/browserAgent');
const branch = option('--branch', 'main');
const asJson = process.argv.includes('--json');

/** One read-only GET. gh exits non-zero on 4xx; its stdout still holds the status and body. */
function ghGet(path) {
  const args = ghGetArgs(path);
  return new Promise((resolve) => {
    execFile('gh', args, { maxBuffer: 10 * 1024 * 1024, timeout: 60_000 }, (error, stdout) => {
      const parsed = parseGhInclude(stdout);
      if (!parsed.status && error) resolve({ status: 0, body: { message: error.code === 'ENOENT' ? 'gh CLI not found' : 'request failed' } });
      else resolve(parsed);
    });
  });
}

const rows = [];
for (const endpoint of AUDIT_ENDPOINTS) {
  const path = endpointPath(endpoint, repo, branch);
  rows.push(...classifyResponse(endpoint.key, await ghGet(path), path));
}

const date = new Date().toISOString().slice(0, 10);
if (asJson) console.log(JSON.stringify({ repo, branch, date, rows }, null, 2));
else console.log(toMarkdown(rows, { repo, date }));
