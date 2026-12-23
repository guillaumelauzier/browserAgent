/** Checks shared by the two records the reports add to a snapshot: run facts and owner notes (#355). */
import { scrubSecrets } from '../../security/credentials';
import type { RedactionResult } from '../findings/redact';
import { WITHHELD_TEXT } from '../findings/text';

const sealed = new WeakSet<object>();

/** Freezes a record and remembers that it was redacted. A copy or a cast is not. */
export function seal<T extends object>(data: T): T {
  const freeze = (v: unknown): void => {
    if (!v || typeof v !== 'object' || Object.isFrozen(v)) return;
    Object.values(v).forEach(freeze);
    Object.freeze(v);
  };
  freeze(data);
  sealed.add(data);
  return data;
}
export const isSealed = (value: object): boolean => sealed.has(value);

class Refusal extends Error {}
export const refuse = (reason: string): never => {
  throw new Refusal(reason);
};

export function attempt<T>(build: () => T): RedactionResult<T> {
  try {
    return { ok: true, value: build() };
  } catch (e) {
    // Any other error may quote the data, so it is not passed on.
    return { ok: false, reason: e instanceof Refusal ? e.message : 'The record is malformed.' };
  }
}

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** An ID made by our own code: short, plain, and not a token or a phone number. */
export function isRunId(v: unknown): v is string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v)) return false;
  return UUID_RE.test(v) || (scrubSecrets(v) === v && !/\d(?:[-_]?\d){6,}/.test(v));
}

export const oneOf = <T extends string>(v: unknown, allowed: readonly T[], what: string): T =>
  allowed.includes(v as T) ? (v as T) : refuse(`The ${what} is not one of: ${allowed.join(', ')}.`);
/** A time that a Date can hold. */
export const time = (v: unknown, what: string): number => (Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 8.64e15 ? (v as number) : refuse(`The ${what} is not a valid time.`));
export const required = (v: string, what: string): string => (v && v !== WITHHELD_TEXT ? v : refuse(`The ${what} is missing or could not be redacted.`));
