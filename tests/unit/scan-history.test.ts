/** History secret-hygiene scan (#2) on a synthetic `git log -p` stream. No real values. */
import { describe, expect, it } from 'vitest';
import { scanLog, summarize } from '../../scripts/scan-history.mjs';
import { fingerprint } from '../../scripts/privacy-scan.mjs';

const C1 = 'a'.repeat(40);
const C2 = 'b'.repeat(40);
// Built from parts so this file never contains a whole key-shaped string.
const KEY = ['AKIA', 'QWERTYUIOPASDFGH'].join('');
const CHAT = ['chatgpt.com/c/', 'Qm7Rk2Lp9Vx'].join('');

function log(): string[] {
  return [
    `commit ${C1}`,
    'diff --git a/src/a.ts b/src/a.ts',
    '--- /dev/null',
    '+++ b/src/a.ts',
    '@@ -0,0 +1,3 @@',
    `+const key = '${KEY}';`,
    "+const url = 'https://chatgpt.com/c/synthetic-example-0000';",
    `-const removed = '${KEY}';`,
    `commit ${C2}`,
    '+++ b/tests/b.test.ts',
    `+const u = 'https://${CHAT}';`,
    '+++ b/package-lock.json',
    `+"integrity": "${KEY}"`,
    '+++ /dev/null',
    `+${KEY}`,
  ];
}

describe('scanLog', () => {
  it('scans added lines only, per commit and path, and skips lockfiles and placeholders', async () => {
    const r = await scanLog(log());
    expect(r.commits).toBe(2);
    expect(r.addedLines).toBe(3);
    expect(r.skippedFiles).toBe(1);
    expect(r.findings.map((f) => `${f.commit.slice(0, 1)} ${f.path} ${f.rule}`)).toEqual(['a src/a.ts aws-access-key', 'b tests/b.test.ts chatgpt-conversation']);
  });

  it('never carries the matched value', async () => {
    const r = await scanLog(log());
    const text = JSON.stringify(r);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(CHAT);
  });

  it('drops reviewed fingerprints on any path and reviewed #44 literals', async () => {
    const allowFingerprints = new Set([fingerprint(KEY)]);
    const r = await scanLog(log(), { allowFingerprints });
    expect(r.findings.map((f) => f.rule)).toEqual(['chatgpt-conversation']);
  });

  it('reports a #44-only pattern once, without double counting overlapping rules', async () => {
    const project = ['chatgpt.com/g/', 'g-p-', 'Zk4Wq8Ty'].join('');
    const r = await scanLog([`commit ${C1}`, '+++ b/x.md', `+see https://${project}/project`]);
    expect(r.findings.map((f) => f.rule)).toEqual(['private:chatgpt-project']);
  });
});

describe('summarize', () => {
  it('counts findings, commits and paths per rule', () => {
    const s = summarize([
      { commit: C1, path: 'a', rule: 'x' },
      { commit: C1, path: 'b', rule: 'x' },
      { commit: C2, path: 'a', rule: 'w' },
    ]);
    expect(s).toEqual([
      { rule: 'w', findings: 1, commits: 1, paths: 1 },
      { rule: 'x', findings: 2, commits: 1, paths: 2 },
    ]);
  });
});
