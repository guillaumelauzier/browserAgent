/** Contrast arithmetic (WCAG 2.2, 1.4.3 and 1.4.11). Pure; ratios are never rounded before a comparison. */

export interface Rgba { r: number; g: number; b: number; a: number }

/** One element's contribution to a pixel: its own background, and the opacity of the group it forms. */
export interface PaintStep { background: Rgba; opacity: number }

const alpha = (v: string | undefined): number => (v === undefined ? 1 : Math.min(1, Math.max(0, v.endsWith('%') ? parseFloat(v) / 100 : Number(v))));

/** Reads the two forms computed styles use for sRGB colours. Anything else (oklch, lab, display-p3) is undefined. */
export function parseColor(css: string): Rgba | undefined {
  const s = css.trim().toLowerCase();
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  const m = /^(rgba?|color)\(([^()]*)\)$/.exec(s);
  if (!m) return undefined;
  const parts = m[2]!.split(/[\s,/]+/).filter(Boolean);
  if (m[1] === 'color' && parts.shift() !== 'srgb') return undefined;
  const scale = m[1] === 'color' ? 255 : 1;
  const nums = parts.slice(0, 3).map((p) => (p === 'none' ? 0 : Number(p) * scale));
  const a = alpha(parts[3] === 'none' ? '0' : parts[3]);
  if (nums.length !== 3 || nums.some((n) => !Number.isFinite(n)) || !Number.isFinite(a)) return undefined;
  // color(srgb …) may leave the sRGB range: what the screen shows is then unknown.
  if (nums.some((n) => n < -0.01 || n > 255.01)) return undefined;
  return { r: nums[0]!, g: nums[1]!, b: nums[2]!, a };
}

const mix = (top: Rgba, below: Rgba, a: number): Rgba => ({
  r: top.r * a + below.r * (1 - a), g: top.g * a + below.g * (1 - a), b: top.b * a + below.b * (1 - a), a: 1,
});

/** `top` painted over an opaque colour. */
export const over = (top: Rgba, below: Rgba): Rgba => mix(top, below, top.a);

/**
 * The text pixel and the pixel next to it. `steps` runs from the outermost element to the text's own element.
 * An element's opacity applies to its background and everything inside it as one group.
 */
export function compose(steps: PaintStep[], text: Rgba, canvas: Rgba): { fg: Rgba; bg: Rgba } {
  const pixel = (i: number, below: Rgba, ink: Rgba | undefined): Rgba => {
    const step = steps[i];
    if (!step) return ink ? over(ink, below) : below;
    return mix(pixel(i + 1, over(step.background, below), ink), below, step.opacity);
  };
  return { fg: pixel(0, canvas, text), bg: pixel(0, canvas, undefined) };
}

export function luminance({ r, g, b }: Rgba): number {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Large text: 18pt (24px), or 14pt (18.667px) bold. The tolerance only covers how browsers print 18.6667. */
export const isLargeText = (px: number, weight: number): boolean => px >= 24 || (weight >= 700 && px >= 56 / 3 - 0.0005);

export const meets = (ratio: number, needed: number): boolean => ratio >= needed;

/** Cut, not rounded: 4.499 is shown as 4.49, so a failing value never reads as 4.5. */
export const showRatio = (ratio: number): string => `${(Math.floor(ratio * 100) / 100).toFixed(2)}:1`;
