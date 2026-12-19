import { afterEach, describe, expect, it, vi } from 'vitest';

const info = { version: '0.1.0', commit: 'unknown', dirty: false, buildDate: 'unknown', dateSource: 'unknown' };
vi.mock('../../src/shared/buildInfo', () => ({ get buildInfo() { return info; } }));

import { buildFacts } from '../../src/ui/components/diagnostics/collectDiagnostics';

describe('diagnostics build identity', () => {
  afterEach(() => Object.assign(info, { version: '0.1.0', commit: 'unknown', buildDate: 'unknown' }));

  it('uses the compiled-in commit and build date', () => {
    Object.assign(info, { commit: 'abcdef0123456789abcdef0123456789abcdef01', buildDate: '2026-12-19T10:00:00Z' });
    const facts = buildFacts();
    expect(facts).toEqual({ version: '0.1.0', commit: 'abcdef0123456789abcdef0123456789abcdef01', builtAt: '2026-12-19T10:00:00Z' });
  });

  it('falls back to the placeholder when the build has no commit', () => {
    (globalThis as { chrome?: unknown }).chrome ??= { runtime: { getManifest: () => ({ version: '0.1.0' }) } };
    expect(buildFacts()).toEqual({ version: '0.1.0', placeholder: true });
  });
});
