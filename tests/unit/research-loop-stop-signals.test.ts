import { describe, expect, it, vi } from 'vitest';
import type { ChatDriver } from '../../src/research/loop/ChatDriver';
import { StopRequestedError, StopSignals, isStopRequested, stoppableChat, stoppedInFlight, untilStopped } from '../../src/research/loop/stopSignals';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('StopSignals (#265)', () => {
  it('records a stop once per project, independently of other projects', () => {
    const s = new StopSignals();
    expect(s.requested('a')).toBe(false);
    expect(s.request('a')).toBe(true);
    expect(s.request('a')).toBe(false);
    expect(s.requested('a')).toBe(true);
    expect(s.requested('b')).toBe(false);
    expect(() => s.checkpoint('b')).not.toThrow();
    expect(() => s.checkpoint('a')).toThrow(StopRequestedError);
  });

  it('classifies stop errors: before the operation started, or while it ran', () => {
    expect(isStopRequested(new StopRequestedError(false))).toBe(true);
    expect(stoppedInFlight(new StopRequestedError(false))).toBe(false);
    expect(stoppedInFlight(new StopRequestedError(true))).toBe(true);
    expect(isStopRequested(new Error('other'))).toBe(false);
    // As it crosses a message boundary (plain object with details).
    expect(isStopRequested({ code: 'INVALID_STATE', message: 'x', retryable: false, details: { stopRequested: true, inFlight: true } })).toBe(true);
  });
});

describe('untilStopped', () => {
  it('never starts an operation once the stop was requested', async () => {
    const s = new StopSignals();
    s.request('p');
    const op = vi.fn(async () => 1);
    await expect(untilStopped(s.signal('p'), op)).rejects.toMatchObject({ details: { inFlight: false } });
    expect(op).not.toHaveBeenCalled();
  });

  it('stops waiting for an operation in flight, and reports it as in flight', async () => {
    const s = new StopSignals();
    const d = deferred<number>();
    const waiting = untilStopped(s.signal('p'), () => d.promise);
    s.request('p');
    await expect(waiting).rejects.toMatchObject({ details: { stopRequested: true, inFlight: true } });
    // A late outcome (or failure) of the page operation is absorbed, never unhandled.
    d.reject(new Error('late'));
    await Promise.resolve();
  });

  it('passes results and errors through when no stop comes', async () => {
    const s = new StopSignals();
    await expect(untilStopped(s.signal('p'), async () => 7)).resolves.toBe(7);
    await expect(untilStopped(s.signal('p'), async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });
});

describe('stoppableChat', () => {
  const driver = (): ChatDriver & { calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      open: async () => (calls.push('open'), 1),
      inspect: async () => (calls.push('inspect'), {}) as never,
      insert: async () => (calls.push('insert'), { verified: true, method: 'insertText', length: 1, expected: 1 }),
      submit: async () => (calls.push('submit'), { sent: 'verified', evidence: [], userCount: 1 }),
      confirm: async () => (calls.push('confirm'), { outcome: 'answered' }),
      show: async () => (calls.push('show'), 1),
    };
  };

  it('refuses every loop side effect after the stop; the owner can still open a conversation', async () => {
    const s = new StopSignals();
    const raw = driver();
    const chat = stoppableChat(raw, s.signal('p'));
    await chat.insert(1, 'chatgpt', 'x');
    s.request('p');
    await expect(chat.insert(1, 'chatgpt', 'x')).rejects.toBeInstanceOf(StopRequestedError);
    await expect(chat.submit(1, 'chatgpt', 'x')).rejects.toBeInstanceOf(StopRequestedError);
    await expect(chat.confirm!(1, 'perplexity', 'x')).rejects.toBeInstanceOf(StopRequestedError);
    await expect(chat.open('u')).rejects.toBeInstanceOf(StopRequestedError);
    await expect(chat.show('u')).resolves.toBe(1);
    expect(raw.calls).toEqual(['insert', 'show']);
  });

  it('keeps a driver without confirm without one', () => {
    const raw = driver();
    delete (raw as Partial<ChatDriver>).confirm;
    expect(stoppableChat(raw, new StopSignals().signal('p')).confirm).toBeUndefined();
  });
});
