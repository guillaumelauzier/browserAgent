import { describe, expect, it, vi } from 'vitest';
import { runRuntimeCheck, type RuntimeCheckInput, type RuntimePort } from '../../src/qa/runtime/runCheck';
import { capture, PAGE_URL, PROFILE } from '../fixtures/qa-runtime/capture';

const input = (over: Partial<RuntimeCheckInput> = {}): RuntimeCheckInput => ({ tabId: 1, clearedUrl: PAGE_URL, build: 'build-1', profile: PROFILE, durationMs: 1_000, targets: [], ...over });
const port = (over: Partial<RuntimePort> = {}) => ({
  tabUrl: vi.fn(async () => PAGE_URL as string | undefined),
  observe: vi.fn<RuntimePort['observe']>(async () => capture()),
  stop: vi.fn(async () => undefined),
  pageErrors: vi.fn<RuntimePort['pageErrors']>(async () => ({ errors: [], dropped: 0, startedAtMs: 5 })),
  ...over,
});

describe('running a check', () => {
  it('keeps the extension’s own time out of the sample', async () => {
    const r = await runRuntimeCheck(input(), port());
    expect(r).toMatchObject({ status: 'complete', agent: { installMs: 1, collectMs: 1 } });
    expect(JSON.stringify(r.status === 'complete' && r.sample)).not.toMatch(/installMs|collectMs|totalMs/);
  });

  it('refuses before it touches the page', async () => {
    const cases: [Partial<RuntimeCheckInput>, string][] = [
      [{ clearedUrl: 'https://www.linkedin.com/in/fictional' }, 'POLICY_BLOCKED'],
      [{ clearedUrl: 'chrome://settings' }, 'RESTRICTED_PAGE'],
      [{ clearedUrl: 'https://shop.example.test/other' }, 'POLICY_BLOCKED'],
      [{ durationMs: 60_000 }, 'INVALID_ACTION'],
      [{ durationMs: Number.NaN }, 'INVALID_ACTION'],
      [{ targets: Array.from({ length: 31 }, (_, i) => ({ component: `part-${i}`, selector: 'p', kind: 'other' as const })) }, 'INVALID_ACTION'],
    ];
    for (const [over, code] of cases) {
      const p = port();
      await expect(runRuntimeCheck(input(over), p)).rejects.toMatchObject({ code });
      expect(p.observe).not.toHaveBeenCalled();
      expect(p.pageErrors).not.toHaveBeenCalled();
    }
  });

  it('enters the page’s own world only when asked', async () => {
    const p = port();
    await runRuntimeCheck(input(), p);
    expect(p.pageErrors).not.toHaveBeenCalled();
    await runRuntimeCheck(input({ watchPageErrors: true }), p);
    expect(p.pageErrors).toHaveBeenCalledOnce();
  });

  it('gives no sample when the page was left', async () => {
    let calls = 0;
    const moved = port({ tabUrl: vi.fn(async () => (calls++ ? 'https://shop.example.test/next' : PAGE_URL)) });
    for (const p of [port({ observe: async () => null }), port({ observe: async () => capture({ ended: 'left-page' }) }), port({ observe: async () => Promise.reject(new Error('Frame with ID 0 was removed.')) }), moved]) {
      expect(await runRuntimeCheck(input(), p)).toMatchObject({ status: 'interrupted' });
    }
  });

  it('discards observations when a same-path variant or fragment changes during the watch', async () => {
    for (const suffix of ['?variant=other', '#next']) {
      const tabUrl = vi.fn<RuntimePort['tabUrl']>().mockResolvedValueOnce(PAGE_URL).mockResolvedValue(`${PAGE_URL}${suffix}`);
      await expect(runRuntimeCheck(input(), port({ tabUrl }))).resolves.toMatchObject({ status: 'interrupted' });
    }
  });

  it('stops the observer when cancelled or when the page does not answer', async () => {
    vi.useFakeTimers();
    try {
      const silent = () => port({ observe: () => new Promise(() => undefined) });
      const abort = new AbortController();
      const p = silent();
      const cancelled = runRuntimeCheck(input({ signal: abort.signal }), p);
      await vi.advanceTimersByTimeAsync(10);
      abort.abort();
      expect(await cancelled).toMatchObject({ status: 'interrupted', reason: 'The check was cancelled.' });
      expect(p.stop).toHaveBeenCalledOnce();
      const q = silent();
      const late = runRuntimeCheck(input(), q);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await late).toMatchObject({ status: 'interrupted', reason: 'The page did not answer in time.' });
      expect(q.stop).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not repeat Chrome’s message, which can hold the address', async () => {
    const p = port({ observe: async () => Promise.reject(new Error('Cannot access contents of url "https://shop.example.test/private?token=synthetic". Extension manifest must request permission.')) });
    await expect(runRuntimeCheck(input(), p)).rejects.toMatchObject({ code: 'PERMISSION_REQUIRED', message: 'The extension has no access to this page.' });
  });
});
