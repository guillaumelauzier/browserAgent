// Playwright reporter for the synthetic QA lane only. Never writes raw errors,
// test titles, stdout, attachments, URLs or absolute paths to the progress file.
import { writeFileSync, renameSync } from 'node:fs';
import { basename } from 'node:path';

const statuses = ['passed', 'failed', 'timedOut', 'skipped', 'interrupted'];
const duration = (value) => Number.isFinite(value) && value >= 0 ? Math.round(Math.min(value, 20 * 60_000)) : 0;
const location = (test, result) => {
  const name = basename(test.location?.file ?? '');
  return {
    file: /^[a-z0-9-]+\.spec\.ts$/.test(name) ? name : null,
    line: Number.isSafeInteger(test.location?.line) && test.location.line > 0 ? test.location.line : null,
    attempt: Number.isSafeInteger(result.retry) && result.retry >= 0 && result.retry <= 1 ? result.retry + 1 : null,
  };
};

export default class QaProgressReporter {
  constructor() {
    this.path = process.env.BIA_QA_PROGRESS_FILE;
    this.started = Date.now();
    this.finished = new Set();
    this.attemptsFinished = 0;
    this.total = 0;
    this.current = null;
    this.lastCompleted = null;
  }
  printsToStdio() { return false; }
  publish() {
    if (!this.path) return;
    const snapshot = {
      total: this.total, testsFinished: this.finished.size, attemptsFinished: this.attemptsFinished,
      elapsedMs: duration(Date.now() - this.started), current: this.current, lastCompleted: this.lastCompleted,
    };
    // A reader never observes a partially written JSON document.
    try {
      writeFileSync(this.path + '.new', JSON.stringify(snapshot), { mode: 0o600 });
      renameSync(this.path + '.new', this.path);
    } catch { /* optional progress must not change the Playwright outcome */ }
  }
  onBegin(_config, suite) { this.total = suite.allTests().length; this.publish(); }
  onTestBegin(test, result) { this.current = location(test, result); this.publish(); }
  onTestEnd(test, result) {
    this.finished.add(test.id);
    this.attemptsFinished++;
    this.current = null;
    this.lastCompleted = { ...location(test, result), durationMs: duration(result.duration),
      status: statuses.includes(result.status) ? result.status : 'unknown' };
    this.publish();
  }
  onEnd() { this.current = null; this.publish(); }
}
