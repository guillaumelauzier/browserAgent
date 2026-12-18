/** Structured logger. Records are JSON-serialisable; secrets must be redacted by callers. */
import { scrubSecrets } from '../../security/credentials';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogRecord {
  ts: number;
  level: LogLevel;
  scope: string;
  msg: string;
  data?: Record<string, unknown>;
}

export type LogSink = (record: LogRecord) => void;

const SECRET_KEYS = /(api[-_]?key|token|password|secret|authorization|cookie)/i;

export function redact(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!data) return data;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (SECRET_KEYS.test(k)) out[k] = '[redacted]';
    // Values too: an error message can carry a bearer token or key (#26).
    else if (typeof v === 'string') out[k] = scrubSecrets(v);
    else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = redact(v as Record<string, unknown>);
    else out[k] = v;
  }
  return out;
}

const consoleSink: LogSink = (r) => {
  const line = `[bia:${r.scope}] ${r.msg}`;
  const fn = r.level === 'error' ? console.error : r.level === 'warn' ? console.warn : r.level === 'debug' ? console.debug : console.info;
  if (r.data) fn(line, r.data);
  else fn(line);
};

const ring: LogRecord[] = [];
const RING_SIZE = 200;
let sinks: LogSink[] = [consoleSink];
let minLevel: LogLevel = 'info';

export function configureLogging(opts: { level?: LogLevel; sinks?: LogSink[] }): void {
  if (opts.level) minLevel = opts.level;
  if (opts.sinks) sinks = opts.sinks;
}

export function recentLogs(): readonly LogRecord[] {
  return ring;
}

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

export function createLogger(scope: string): Logger {
  const emit = (level: LogLevel, msg: string, data?: Record<string, unknown>) => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) return;
    const rec: LogRecord = { ts: Date.now(), level, scope, msg };
    const red = redact(data);
    if (red) rec.data = red;
    ring.push(rec);
    if (ring.length > RING_SIZE) ring.shift();
    for (const s of sinks) {
      try {
        s(rec);
      } catch {
        /* a broken sink must never break the caller */
      }
    }
  };
  return {
    debug: (m, d) => emit('debug', m, d),
    info: (m, d) => emit('info', m, d),
    warn: (m, d) => emit('warn', m, d),
    error: (m, d) => emit('error', m, d),
    child: (s) => createLogger(`${scope}:${s}`),
  };
}
