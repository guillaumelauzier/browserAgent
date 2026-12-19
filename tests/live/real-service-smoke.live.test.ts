/**
 * Opt-in real-service smoke run (#5). Run only by the owner, locally, with
 * dedicated test accounts: `BIA_REAL_SERVICE_SMOKE=1 npm run test:smoke:live`.
 * Skipped when the gate is closed (the default, and always in CI). Prints or
 * writes only sanitized evidence records; never credentials or answers.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evidenceFileName } from '../../src/research/adapters/smokeEvidence';
import { DEFAULT_SMOKE_MATRIX, selectCases, smokeGate, SMOKE_ENV, validateMatrix } from '../../src/research/adapters/smokeMatrix';
import { runSmokeCase } from '../../src/research/adapters/smokeRunner';

const env = process.env;
const gate = smokeGate(env);
const { cases, unknown } = selectCases(DEFAULT_SMOKE_MATRIX, env);

describe.skipIf(!gate.enabled)('real-service smoke matrix (opt-in)', () => {
  it('has a valid matrix and selection', () => {
    expect(validateMatrix(cases)).toEqual([]);
    expect(unknown).toEqual([]);
  });

  for (const c of cases) {
    it(c.id, async () => {
      const { record, findings } = await runSmokeCase(c, { env, fetchFn: (url, init) => fetch(url, init) });
      const text = `${JSON.stringify(record, null, 2)}\n`;
      const dir = env[SMOKE_ENV.evidenceDir];
      if (dir) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, evidenceFileName(record)), text, { flag: 'w' });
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
