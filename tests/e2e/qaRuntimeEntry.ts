/** Bundled by ./qaRuntimeSite.ts and evaluated in the extension page, because no extension entry point uses these modules yet (#352). */
import type { RawObservation } from '../../src/qa/findings/contract';
import { buildSnapshot } from '../../src/qa/findings/group';
import { redactObservation, type RedactedObservation } from '../../src/qa/findings/redact';
import { serializeSnapshot } from '../../src/qa/findings/snapshot';
import { runRuntimeCheck, type RuntimeCheckInput } from '../../src/qa/runtime/runCheck';

const running = new AbortController();
Object.assign(globalThis, {
  qaRuntime: {
    check: (input: RuntimeCheckInput) => runRuntimeCheck({ ...input, signal: running.signal }),
    cancel: () => running.abort(),
    /** The exported findings, as JSON. */
    findings: async (raw: RawObservation[]) =>
      serializeSnapshot(
        await buildSnapshot(
          raw.map((o): RedactedObservation => {
            const r = redactObservation(o);
            if (!r.ok) throw new Error(`${o.component}/${o.rule}: ${r.reason}`);
            return r.value;
          }),
        ),
      ),
  },
});
