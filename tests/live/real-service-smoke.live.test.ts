/**
 * Opt-in real-service smoke run (#5). Run only by the owner, locally, with
 * dedicated test accounts: `BIA_REAL_SERVICE_SMOKE=1 npm run test:smoke:live`.
 * Skipped when the gate is closed (the default, and always in CI). Prints or
 * writes only sanitized evidence records; never credentials or answers.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evidenceFileName } from '../../src/research/adapters/smokeEvidence';
import { DEFAULT_SMOKE_MATRIX, selectCases, smokeGate, SMOKE_ENV, validateMatrix } from '../../src/research/adapters/smokeMatrix';
import { runSmokeCase } from '../../src/research/adapters/smokeRunner';
import { evidenceDirStatus, gitIsIgnored, resolveEvidenceDir } from '../../scripts/live/smoke-preflight.mjs';

const env = process.env;
const gate = smokeGate(env);
const { cases, unknown } = selectCases(DEFAULT_SMOKE_MATRIX, env);
// `~` and `$HOME` are expanded here because zsh leaves them literal inside
// quotes; a relative path resolves against the repository root. A folder inside
// the repository must be git-ignored (same rule as `npm run smoke:preflight`).
const repoRoot = resolve(import.meta.dirname, '../..');
const evidenceDir = resolveEvidenceDir(env[SMOKE_ENV.evidenceDir], { home: homedir(), cwd: repoRoot });
const evidenceDirCheck = evidenceDirStatus(evidenceDir, { repoRoot, isIgnored: (p) => gitIsIgnored(repoRoot, p) });

describe.skipIf(!gate.enabled)('real-service smoke matrix (opt-in)', () => {
  it('has a valid matrix and selection', () => {
    expect(validateMatrix(cases)).toEqual([]);
    expect(unknown).toEqual([]);
  });

  it('writes evidence only outside the repository or to a git-ignored folder', () => {
    expect(evidenceDirCheck.status, evidenceDirCheck.detail).not.toBe('fail');
  });

  for (const c of cases) {
    it(c.id, async () => {
      const { record, findings } = await runSmokeCase(c, { env, fetchFn: (url, init) => fetch(url, init) });
      const text = `${JSON.stringify(record, null, 2)}\n`;
      if (evidenceDir && evidenceDirCheck.status !== 'fail') {
        await mkdir(evidenceDir, { recursive: true });
        await writeFile(join(evidenceDir, evidenceFileName(record)), text, { flag: 'w' });
      } else console.log(text);
      // The record itself is safe either way; a redaction finding is a harness defect to report.
      expect(findings).toEqual([]);
      expect(['PASS', 'NOT_RUN', 'BLOCKED']).toContain(record.result);
    });
  }
});

describe.skipIf(gate.enabled)('real-service smoke matrix (gate closed)', () => {
  it('skips every live case', () => {
    expect(gate.enabled).toBe(false);
  });
});
