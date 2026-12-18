/**
 * Frame-qualified refs (phase 4.3). Elements of the top document keep refs
 * like "e12"; elements inside an embedded frame are "f<frameId>:e<n>", where
 * frameId is Chrome's id for the frame and "e<n>" the frame document's own ref.
 */
const QUALIFIED = /^f(\d+):(e\d+)$/;
export const REF_PATTERN = /^(?:f\d+:)?e\d+$/;

export function frameRefPrefix(frameId: number): string {
  return `f${frameId}`;
}

export function qualifyRef(frameId: number, local: string): string {
  return frameId === 0 ? local : `${frameRefPrefix(frameId)}:${local}`;
}

/** The frame a ref belongs to (0 = top document) and its local ref. */
export function splitRef(ref: string): { frameId: number; local: string } {
  const m = QUALIFIED.exec(ref);
  if (!m) return { frameId: 0, local: ref };
  return { frameId: Number(m[1]), local: m[2]! };
}
