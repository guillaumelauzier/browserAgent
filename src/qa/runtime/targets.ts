import { LIMITS, type RuntimeTarget } from './contract';

const KINDS: readonly RuntimeTarget['kind'][] = ['canvas', 'image', 'video', 'other'];
const FLAGS = ['webgl', 'playing', 'captions', 'stillWithReducedMotion', 'critical'] as const;
const KEYS = new Set(['component', 'selector', 'kind', 'signal', ...FLAGS]);
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function target(value: unknown): value is RuntimeTarget {
  if (!record(value) || Object.keys(value).some((key) => !KEYS.has(key))) return false;
  const { component, selector, kind, signal } = value;
  if (!text(component, 60) || !/^[a-z][a-z0-9_-]*$/i.test(component) || !text(selector, 200) || !KINDS.includes(kind as RuntimeTarget['kind'])) return false;
  if (FLAGS.some((key) => value[key] !== undefined && typeof value[key] !== 'boolean')) return false;
  if ((value.webgl && kind !== 'canvas') || ((value.playing || value.captions) && kind !== 'video')) return false;
  return signal === undefined || (record(signal) &&
    Object.keys(signal).every((key) => ['attribute', 'ready', 'failed'].includes(key)) &&
    text(signal.attribute, 60) && /^data-[a-z][a-z0-9_-]*$/i.test(signal.attribute) &&
    text(signal.ready, 60) && text(signal.failed, 60) && signal.ready !== signal.failed);
}

export function readRuntimeTargets(value: unknown): RuntimeTarget[] | undefined {
  if (!Array.isArray(value) || value.length > LIMITS.targets || !value.every(target)) return undefined;
  if (new Set(value.map(({ component }) => component.toLowerCase())).size !== value.length) return undefined;
  return structuredClone(value);
}
