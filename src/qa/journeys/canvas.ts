/**
 * What the drawing areas of a page show, for the `canvas` check of a journey (#352, #371): drawn, one colour, or not
 * readable. No picture leaves the page.
 */
export interface CanvasSeen {
  /** aria-label, the text aria-labelledby points to, or title. */
  name: string;
  /** `uniform`: every pixel has the same colour. `empty`: no width or height. `unreadable`: content of another site, or too large. */
  pixels: 'drawn' | 'uniform' | 'empty' | 'unreadable';
}
export interface CanvasReading {
  /** The tab was in the background, where pages stop drawing. */
  hidden: boolean;
  /** Frames are not looked into. */
  frames: boolean;
  /** Visible ones only. */
  canvases: CanvasSeen[];
  /** More were visible than were read. */
  more: boolean;
}

/**
 * Runs in the page, so it uses nothing from this file. Null on another origin.
 *
 * It never calls getContext() on a canvas of the page: that would create a context and break the page's own later call.
 */
export async function readCanvases(origin: string): Promise<CanvasReading | null> {
  if (location.origin !== origin) return null;
  const MAX = 10;
  const MAX_PIXELS = 16_000_000;
  const found: HTMLCanvasElement[] = [];
  let frames = false;
  const look = (root: Document | ShadowRoot): void => {
    for (const el of root.querySelectorAll('*')) {
      if (el instanceof HTMLCanvasElement) found.push(el);
      else if (el instanceof HTMLIFrameElement) frames ||= el.checkVisibility({ visibilityProperty: true });
      if (el.shadowRoot) look(el.shadowRoot);
    }
  };
  look(document);
  const visible = found.filter((c) => {
    const box = c.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && c.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  });
  const nameOf = (c: HTMLCanvasElement): string => {
    const by = (c.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map((id) => (c.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? '').join(' ');
    return (by.trim() || c.getAttribute('aria-label') || c.title).replace(/\s+/g, ' ').trim().slice(0, 200);
  };
  /** One colour in a copy of this size? A small copy is quick; only the full size proves that nothing is there. */
  const oneColour = (c: HTMLCanvasElement, width: number, height: number): boolean => {
    const copy = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })!;
    copy.drawImage(c, 0, 0, width, height);
    const px = new Uint32Array(copy.getImageData(0, 0, width, height).data.buffer);
    return px.every((p) => p === px[0]);
  };
  const pixelsOf = (c: HTMLCanvasElement): CanvasSeen['pixels'] => {
    if (!c.width || !c.height) return 'empty';
    try {
      if (!oneColour(c, 32, 32)) return 'drawn';
      if (c.width * c.height > MAX_PIXELS) return 'unreadable';
      return oneColour(c, c.width, c.height) ? 'uniform' : 'drawn';
    } catch {
      return 'unreadable';
    }
  };
  // A WebGL canvas can only be read in the frame that drew it. A background tab has no frames.
  const frame = () => new Promise<void>((done) => {
    const late = setTimeout(done, 200);
    requestAnimationFrame(() => {
      clearTimeout(late);
      done();
    });
  });
  const canvases: CanvasSeen[] = [];
  for (const c of visible.slice(0, MAX)) {
    let pixels = pixelsOf(c);
    for (let i = 0; i < 2 && pixels === 'uniform'; i++) {
      await frame();
      pixels = pixelsOf(c);
    }
    canvases.push({ name: nameOf(c), pixels });
  }
  return { hidden: document.visibilityState !== 'visible', frames, canvases, more: visible.length > MAX };
}
