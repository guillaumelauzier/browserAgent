/**
 * Structured logger. Records are JSON-serialisable. Every message and data
 * object is redacted before it reaches the ring buffer or a sink: secret keys
 * and token-like strings (#26), private conversation/Drive URLs and private
 * configuration or prompt values (#44, see src/shared/privacy/redaction.ts),
 * LinkedIn profile links, Sheets/Drive API URLs, emails and phone numbers
 * (#44 G2/G4). Records are diagnostic, so over-masking is acceptable.
 */
import { scrubSecrets } from '../../security/credentials';
import { redactContactData, redactPrivate, redactValue } from '../privacy/redaction';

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
  // Values too: an error message can carry a bearer token or key (#26) or a private URL (#44).
  return redactValue(data, { secretKeys: SECRET_KEYS, scrub: (s) => scrubSecrets(s), contactData: true });
}

/** A log message with secrets, private URLs and contact data removed. */
export function redactMessage(msg: string): string {
  return redactContactData(scrubSecrets(redactPrivate(msg)));
}

/** The default sink: the extension's own console. */
export const consoleSink: LogSink = (r) => {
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
    const rec: LogRecord = { ts: Date.now(), level, scope, msg: redactMessage(msg) };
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
