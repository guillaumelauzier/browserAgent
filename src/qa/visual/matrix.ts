/** The browser settings of a full visual run, and whether a page really ran with one of them. */
import type { PageMeasure, VisualConfig, VisualEnvironment } from './types';

/** Short side × long side, in CSS pixels. The other orientation swaps them. */
const SCREENS: readonly (readonly [number, number])[] = [[320, 568], [390, 844], [768, 1024], [1024, 1366], [1440, 2560]];

/**
 * Every width in both orientations, plus one setting at a time where layouts
 * usually break. A full cross product would be hundreds of runs for the same defects.
 */
export function visualMatrix(): VisualConfig[] {
  const out: VisualConfig[] = [];
  for (const [w, h] of SCREENS) {
    out.push({ id: `${w}-portrait`, width: w, height: h });
    // The width stays the named one, so all five are checked with a low view too (as with a zoomed or split screen).
    out.push({ id: `${w}-landscape`, width: w, height: Math.round((w * w) / h) });
    out.push({ id: `${w}-long-strings`, width: w, height: h, longStrings: true });
  }
  for (const w of [390, 1440]) out.push({ id: `${w}-dark`, width: w, height: 900, colorScheme: 'dark' }, { id: `${w}-reduced-motion`, width: w, height: 900, reducedMotion: true });
  // 400% of 1280 px is the reflow width WCAG 1.4.10 asks for.
  out.push({ id: 'zoom-200', width: 1280, height: 1024, zoom: 2 }, { id: 'zoom-400', width: 1280, height: 1024, zoom: 4 });
  return out;
}

export function environmentOf(m: PageMeasure, config: 'current' | VisualConfig, revision?: string): VisualEnvironment {
  const { width, height, dpr } = m.viewport;
  return {
    url: m.url, viewport: { width, height, dpr }, browser: m.browser, colorScheme: m.colorScheme, reducedMotion: m.reducedMotion, locale: m.locale,
    orientation: width > height ? 'landscape' : 'portrait', fontsReady: m.fontsReady,
    ...(config !== 'current' && config.zoom && { zoom: config.zoom }),
    ...(config !== 'current' && config.longStrings && { longStrings: true }),
    ...(revision && { revision }),
  };
}

/** What differs between the setting asked for and what the page measured. Undefined: they agree. */
export function configMismatch(c: VisualConfig, m: PageMeasure, applied: boolean): string | undefined {
  const zoom = c.zoom ?? 1;
  const [w, h] = [Math.round(c.width / zoom), Math.round(c.height / zoom)];
  const v = m.viewport;
  const wrong: string[] = [];
  if (Math.abs(v.width - w) > 1 || Math.abs(v.height - h) > 1) wrong.push(`the view is ${v.width}×${v.height}, not ${w}×${h}`);
  if (c.dpr && Math.abs(v.dpr - c.dpr * zoom) > 0.01) wrong.push(`the pixel ratio is ${v.dpr}, not ${c.dpr * zoom}`);
  if (c.colorScheme && c.colorScheme !== m.colorScheme) wrong.push(`the colour scheme is ${m.colorScheme}`);
  if (c.reducedMotion && !m.reducedMotion) wrong.push('reduced motion is off');
  // Neither can be read back from the page, so only a port that set them may claim them.
  if (c.longStrings && !applied) wrong.push('longer texts were not applied');
  if (zoom !== 1 && !applied) wrong.push('the zoom level cannot be read');
  return wrong.length ? wrong.join('; ') : undefined;
}
