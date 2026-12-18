let counter = 0;
/** Short unique id: time-based prefix + counter + randomness. Not cryptographic. */
export function newId(prefix = ''): string {
  counter = (counter + 1) % 1_000_000;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}${rand}`;
}
