/**
 * Round-deadline wake-ups that survive the MV3 service worker being stopped
 * (issue #6).
 *
 * A wake-up is armed twice: a `setTimeout` (precise while the worker is
 * alive) and a `chrome.alarms` alarm named after the project (which Chrome
 * keeps when the worker stops, and which starts the worker again). Whichever
 * fires first wakes the project; the orchestrator's step is idempotent, so a
 * second wake-up is harmless. Chrome may deliver an alarm up to about 30 s
 * late; the deadline itself is always judged from the clock, so a late alarm
 * only delays noticing it.
 *
 * Without `chrome.alarms` (unit tests, or a browser without the API) only the
 * `setTimeout` is used, as before.
 */

export const DEADLINE_ALARM_PREFIX = 'bia-research-deadline:';

/** The parts of `chrome.alarms` used here. */
export interface DeadlineAlarmsPort {
  create(name: string, info: { when: number }): unknown;
  clear(name: string): unknown;
}

export interface DeadlineSchedulerDeps {
  alarms?: DeadlineAlarmsPort;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

interface DeadlineHandle {
  alarm?: string;
  timeout: unknown;
}

export function deadlineAlarmName(projectId: string): string {
  return `${DEADLINE_ALARM_PREFIX}${projectId}`;
}

/** The project a deadline alarm is for; undefined for any other alarm. */
export function deadlineAlarmProject(alarmName: string): string | undefined {
  if (!alarmName.startsWith(DEADLINE_ALARM_PREFIX)) return undefined;
  return alarmName.slice(DEADLINE_ALARM_PREFIX.length) || undefined;
}

/** `setTimer`/`clearTimer` for `ResearchOrchestrator`, backed by chrome.alarms when available. */
export function deadlineScheduler(d: DeadlineSchedulerDeps = {}): {
  setTimer: (fn: () => void, ms: number, key: string) => unknown;
  clearTimer: (handle: unknown) => void;
} {
  const now = d.now ?? Date.now;
  const set = d.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clear = d.clearTimeout ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const quiet = (fn: () => unknown): void => {
    try {
      const r = fn();
      if (r instanceof Promise) r.catch(() => undefined);
    } catch {
      /* the setTimeout still fires; the deadline is also enforced at the next start */
    }
  };
  return {
    setTimer(fn, ms, key) {
      const handle: DeadlineHandle = { timeout: undefined };
      if (d.alarms) {
        const name = deadlineAlarmName(key);
        // Re-arming replaces an alarm of the same name.
        quiet(() => d.alarms!.create(name, { when: now() + Math.max(0, ms) }));
        handle.alarm = name;
      }
      handle.timeout = set(() => {
        if (handle.alarm) quiet(() => d.alarms!.clear(handle.alarm!));
        fn();
      }, ms);
      return handle;
    },
    clearTimer(h) {
      const handle = h as DeadlineHandle | undefined;
      if (!handle) return;
      clear(handle.timeout);
      if (handle.alarm && d.alarms) quiet(() => d.alarms!.clear(handle.alarm!));
    },
  };
}
