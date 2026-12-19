import { describe, expect, it } from 'vitest';
import { DEADLINE_ALARM_PREFIX, deadlineAlarmName, deadlineAlarmProject, deadlineScheduler } from '../../src/research/deadlineAlarms';
import { roundDeadlineRemaining, roundPausedMs } from '../../src/research/limits';

/* Issue #6 follow-up: paused time excluded from the round deadline; chrome.alarms wake-ups. Fake clock, fake alarms. */

class FakeAlarms {
  readonly alarms = new Map<string, number>();
  readonly calls: string[] = [];
  create(name: string, info: { when: number }) {
    this.calls.push(`create ${name} @${info.when}`);
    this.alarms.set(name, info.when);
  }
  async clear(name: string) {
    this.calls.push(`clear ${name}`);
    return this.alarms.delete(name);
  }
}

class FakeTimeouts {
  t = 5_000;
  readonly q: { at: number; fn: () => void; cleared: boolean }[] = [];
  setTimeout = (fn: () => void, ms: number) => {
    const h = { at: this.t + ms, fn, cleared: false };
    this.q.push(h);
    return h;
  };
  clearTimeout = (h: unknown) => {
    (h as { cleared: boolean }).cleared = true;
  };
  advance(ms: number) {
    this.t += ms;
    for (const h of this.q) if (!h.cleared && h.at <= this.t) (h.cleared = true), h.fn();
  }
}

describe('round deadline excludes paused time (#6)', () => {
  it('adds finished pauses and the pause still going on', () => {
    expect(roundPausedMs({}, 100)).toBe(0);
    expect(roundPausedMs({ pausedMs: 7_000 }, 100)).toBe(7_000);
    expect(roundPausedMs({ pausedMs: 7_000, pausedAt: 50_000 }, 60_000)).toBe(17_000);
    // A clock that went backwards never makes paused time negative.
    expect(roundPausedMs({ pausedAt: 60_000 }, 50_000)).toBe(0);
  });

  it('freezes the time left while paused and resumes it afterwards', () => {
    const run = { startedAt: 0, collectingAt: 0 };
    expect(roundDeadlineRemaining(run, 60_000, 20_000)).toBe(40_000);
    // Paused at 20 s: the time left stays 40 s however long the pause lasts.
    expect(roundDeadlineRemaining({ ...run, pausedAt: 20_000 }, 60_000, 20_000)).toBe(40_000);
    expect(roundDeadlineRemaining({ ...run, pausedAt: 20_000 }, 60_000, 3_600_000)).toBe(40_000);
    // Resumed after a 30 s pause: 10 s later, 30 s are left.
    expect(roundDeadlineRemaining({ ...run, pausedMs: 30_000 }, 60_000, 60_000)).toBe(30_000);
    expect(roundDeadlineRemaining({ ...run, pausedMs: 30_000 }, 60_000, 90_000)).toBe(0);
  });
});

describe('deadline wake-ups with chrome.alarms (#6)', () => {
  it('names alarms per project and recognises only its own', () => {
    expect(deadlineAlarmName('p-0000')).toBe(`${DEADLINE_ALARM_PREFIX}p-0000`);
    expect(deadlineAlarmProject(deadlineAlarmName('p-0000'))).toBe('p-0000');
    expect(deadlineAlarmProject('bia-research-loop')).toBeUndefined();
    expect(deadlineAlarmProject(DEADLINE_ALARM_PREFIX)).toBeUndefined();
  });

  it('arms an alarm at the deadline and a setTimeout; the timeout fires and clears the alarm', () => {
    const alarms = new FakeAlarms();
    const clock = new FakeTimeouts();
    const s = deadlineScheduler({ alarms, now: () => clock.t, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
    let fired = 0;
    s.setTimer(() => fired++, 60_000, 'p-0000');
    expect(alarms.alarms.get(deadlineAlarmName('p-0000'))).toBe(65_000);
    clock.advance(59_999);
    expect(fired).toBe(0);
    clock.advance(1);
    expect(fired).toBe(1);
    expect(alarms.alarms.size).toBe(0);
  });

  it('clearing removes both the timeout and the alarm', () => {
    const alarms = new FakeAlarms();
    const clock = new FakeTimeouts();
    const s = deadlineScheduler({ alarms, now: () => clock.t, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
    let fired = 0;
    const h = s.setTimer(() => fired++, 1_000, 'p-0000');
    s.clearTimer(h);
    clock.advance(10_000);
    expect(fired).toBe(0);
    expect(alarms.alarms.size).toBe(0);
    s.clearTimer(undefined); // harmless
  });

  it('the alarm outlives the in-memory timeout (worker stopped): it stays armed for the deadline', () => {
    const alarms = new FakeAlarms();
    const clock = new FakeTimeouts();
    const s = deadlineScheduler({ alarms, now: () => clock.t, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
    s.setTimer(() => undefined, 30 * 60_000, 'p-0000');
    // The worker stops: its timeouts are gone, Chrome keeps the alarm.
    clock.q.length = 0;
    expect([...alarms.alarms]).toEqual([[deadlineAlarmName('p-0000'), 5_000 + 30 * 60_000]]);
  });

  it('falls back to setTimeout alone without chrome.alarms, and survives an alarms API that throws', () => {
    const clock = new FakeTimeouts();
    let fired = 0;
    deadlineScheduler({ now: () => clock.t, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout }).setTimer(() => fired++, 10, 'p-0000');
    const broken = {
      create: () => {
        throw new Error('synthetic failure');
      },
      clear: () => Promise.reject(new Error('synthetic failure')),
    };
    const s = deadlineScheduler({ alarms: broken, now: () => clock.t, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
    s.setTimer(() => fired++, 10, 'p-0001');
    clock.advance(10);
    expect(fired).toBe(2);
  });
});
