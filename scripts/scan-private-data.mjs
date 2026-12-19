// Fails (exit 1) when a tracked file contains a real-looking private URL or secret (#44).
// Run: npm run scan:private   (CI runs it on every push and pull request.)
// Output never echoes a full match: only file:line, the kind and a redacted preview.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compileAllowlist, isScannable, scanText } from './privateScan.mjs';

const root = resolve(import.meta.dirname, '..');
const allowFile = resolve(root, 'scripts/private-data-allowlist.json');
const allow = compileAllowlist(JSON.parse(readFileSync(allowFile, 'utf8')).entries);
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

let total = 0;
let scanned = 0;
for (const file of files) {
  if (!isScannable(file)) continue;
  let buf;
  try {
    buf = readFileSync(resolve(root, file));
  } catch {
    continue; // deleted in the working tree
  }
  if (buf.includes(0)) continue; // binary
  scanned++;
  for (const f of scanText(buf.toString('utf8'), { allow })) {
    total++;
    console.log(`${file}:${f.line}: ${f.kind}: ${f.preview}`);
  }
}
if (total) {
  console.error(`\n${total} possible private URL(s) or secret(s) in tracked files. Replace them with synthetic fixtures (see PRIVACY.md), or, for a fictional value, add a reasoned entry to scripts/private-data-allowlist.json.`);
  process.exit(1);
}
console.log(`Private-data scan passed: ${scanned} tracked files, no findings.`);
