/**
 * Turns page measurements into results. Pure and deterministic. `fail` is kept
 * for defects the numbers prove; layouts that are often meant that way are
 * `uncertain`, and what could not be measured is `untested`.
 */
import type { QaElement, QaOutcome } from '../types';
import type { BarFact, ElementFact, PageMeasure, VisualCheckResult } from './types';

export const CHECKS = {
  overflow: 'visual.overflow',
  clipped: 'visual.clipped',
  spill: 'visual.spill',
  overlap: 'visual.overlap',
  hitTarget: 'visual.hit-target',
  bar: 'visual.sticky-bar',
  modal: 'visual.modal-cutoff',
  shift: 'visual.layout-shift',
  media: 'visual.media',
  coverage: 'visual.coverage',
} as const;

/** The "good" limit of the public layout-shift metric. */
const SHIFT_LIMIT = 0.1;
/** Listed per check, so one broken stylesheet does not produce thousands of results. */
const MAX_PER_CHECK = 25;

type Draft = Omit<VisualCheckResult, 'configId' | 'observedAt'>;

export const toElement = (f: Pick<ElementFact, 'selector' | 'role' | 'name' | 'rect'>): QaElement => ({ selector: f.selector, ...(f.role && { role: f.role }), ...(f.name && { name: f.name }), rect: f.rect });

const label = (f: Pick<ElementFact, 'role' | 'name' | 'selector'>) => (f.name ? `"${f.name}"` : f.selector);
const count = (n: number) => `${Math.round(n)} px`;

/** Whether some scroll position shows `[top, top + height]` (document Y) clear of a fixed box. */
export function canScrollClear(top: number, height: number, bar: { top: number; bottom: number }, view: { height: number; maxY: number }): boolean {
  const need = 20; // a thinner strip shows less than a line of text
  const above = bar.top >= need && top + height - bar.top <= view.maxY;
  const below = view.height - bar.bottom >= need && top >= bar.bottom;
  return above || below;
}

function overflow(m: PageMeasure): Draft[] {
  const extra = m.contentWidth - m.viewport.clientWidth;
  if (extra <= 1 || m.clipsX) return [];
  const w = m.viewport.clientWidth;
  // A long word can stick out of a box that fits.
  const words = m.elements.filter((f) => f.textRect && !f.scroller && !f.clip && (m.rtl ? f.textRect.x + m.scroll.x < -1 : f.textRect.x + f.textRect.width + m.scroll.x > w + 1));
  return [{
    checkId: CHECKS.overflow, outcome: 'fail', method: 'programmatic',
    message: `The page is ${count(extra)} wider than the screen, so people have to scroll sideways to read it.`,
    expected: `content at most ${w} px wide`, actual: `${m.contentWidth} px`,
    elements: [...m.wide, ...words.map(toElement)].slice(0, 5),
  }];
}

function clipping(m: PageMeasure): Draft[] {
  const out: Draft[] = [];
  const reported = new Set<string>();
  // Controls first: a cut label inside a cut button is one defect.
  for (const f of [...m.elements].sort((a, b) => Number(b.kind === 'control') - Number(a.kind === 'control'))) {
    if (f.kind === 'media' || f.behindModal || (f.control && reported.has(f.control))) continue;
    let clip = f.clip;
    const box = f.kind === 'text' ? f.textRect! : f.rect;
    if (!clip && m.clipsX && !f.scroller) {
      const x = Math.max(box.x + box.width - m.viewport.clientWidth, -box.x, 0);
      // Closed menus wait outside the page on purpose.
      if (x > 0 && !(x >= box.width && f.placed)) clip = { x, y: 0, by: 'html', hint: 'page', ...(x >= box.width && { whole: true as const }) };
    }
    if (!clip) continue;
    const lostX = clip.x > Math.max(2, Math.min(4, box.width * 0.05));
    const lostY = clip.y > (f.lineHeight ?? box.height) * 0.3;
    if ((!lostX && !lostY) || f.fullText || clip.hint === 'expandable') continue;
    const knownClipping = clip.hint === 'page' || clip.hint === 'visible-details';
    // Wholly parked text may be behind a closed control or in another slide.
    if (clip.whole && !knownClipping && (f.kind !== 'control' || clip.hint)) continue;
    const meant = clip.hint === 'ellipsis' || clip.hint === 'moving' || clip.hint === 'maybe-expandable' || (clip.whole && !knownClipping);
    reported.add(f.selector);
    out.push({
      checkId: CHECKS.clipped, outcome: meant ? 'uncertain' : 'fail', method: meant ? 'heuristic' : 'programmatic',
      message: clip.whole
        ? `${label(f)} is completely hidden by ${clip.by}, so nobody can see it${f.kind === 'control' ? ', while the keyboard may still reach it' : ''}.`
        : clip.hint === 'ellipsis' ? `${label(f)} is shortened and the full text is not offered anywhere on it. Check that the missing part does not matter.`
          : `${label(f)} is cut off: ${lostX ? `${count(clip.x)} of its width` : `${count(clip.y)} of its height`} cannot be seen or scrolled to.`,
      expected: 'fully visible or scrollable', actual: `${count(clip.x)} × ${count(clip.y)} hidden by ${clip.by}`,
      elements: [toElement(f)],
    });
  }
  return out;
}

function spills(m: PageMeasure): Draft[] {
  return m.elements.filter((f) => f.spill && !f.behindModal && !f.clip && (f.spill.x > 2 || f.spill.y > (f.lineHeight ?? 16) * 0.3)).map((f) => ({
    checkId: CHECKS.spill, outcome: 'fail', method: 'programmatic',
    message: `The text of ${label(f)} runs outside its own box, so it is hard to read or looks broken.`,
    expected: 'text inside its box', actual: `${count(f.spill!.x)} × ${count(f.spill!.y)} outside`,
    elements: [toElement(f)],
  }));
}

function overlaps(m: PageMeasure): Draft[] {
  const by = new Map(m.elements.map((f) => [f.selector, f]));
  return m.textOverlaps.map((o) => {
    const [a, b] = [by.get(o.a)!, by.get(o.b)!];
    return {
      checkId: CHECKS.overlap, outcome: 'fail', method: 'programmatic',
      message: `${label(a)} and ${label(b)} are drawn over each other, so neither can be read there.`,
      expected: 'no shared area', actual: `${count(o.rect.width)} × ${count(o.rect.height)} shared`,
      elements: [toElement(a), toElement(b)],
    };
  });
}

function hitTargets(m: PageMeasure): Draft[] {
  const out: Draft[] = [];
  for (const f of m.elements) {
    const h = f.hit;
    if (!h?.blocked || h.popup) continue;
    if (h.pinned === 'sticky' && !f.pinned) continue; // stays in the flow: scrolling always frees what it covers
    if (h.pinned === 'fixed' && h.barRect && !h.layer && !f.pinned) {
      if (f.scroller) continue;
      const bar = { top: h.barRect.y, bottom: h.barRect.y + h.barRect.height };
      if (canScrollClear(f.rect.y + m.scroll.y, f.rect.height, bar, { height: m.viewport.height, maxY: m.scroll.maxY })) continue;
    }
    const share = h.blocked / h.tested;
    if (share < 1 / 3 && !h.centre) continue;
    // A layer over the whole page is usually a dialog that does not say so.
    const fail = share >= 2 / 3 && !h.layer;
    out.push({
      checkId: CHECKS.hitTarget, outcome: fail ? 'fail' : 'uncertain', method: fail ? 'programmatic' : 'heuristic',
      message: `${label(f)} is covered by ${h.by}, so a click or tap on ${share === 1 ? 'it' : 'part of it'} reaches the wrong element.`,
      expected: 'every tested point reaches the control', actual: `${h.blocked} of ${h.tested} points are covered`,
      elements: [toElement(f), { selector: h.by! }],
    });
  }
  return out;
}

function bars(m: PageMeasure): Draft[] {
  if (m.modalOpen) return [];
  const out: Draft[] = [];
  const view = { height: m.viewport.height, maxY: m.scroll.maxY };
  const isLayer = (b: BarFact) => b.rect.height > m.viewport.height * 0.6;
  for (const b of m.bars) {
    if (b.position !== 'fixed' || !b.opaque || isLayer(b)) continue;
    const covered = m.elements.filter((f) => {
      const r = f.textRect ?? f.rect;
      if (f.pinned || f.scroller || f.clip?.whole || f.kind === 'media') return false;
      if (Math.min(r.x + r.width, b.rect.x + b.rect.width) - Math.max(r.x, b.rect.x) < 4) return false;
      const slack = (f.lineHeight ?? r.height) * 0.3;
      return !canScrollClear(r.y + m.scroll.y + slack, Math.max(1, r.height - 2 * slack), { top: b.rect.y, bottom: b.rect.y + b.rect.height }, view);
    });
    if (!covered.length) continue;
    out.push({
      checkId: CHECKS.bar, outcome: 'fail', method: 'programmatic',
      message: `The fixed bar ${b.selector} covers ${label(covered[0]!)}${covered.length > 1 ? ` and ${covered.length - 1} more` : ''}, and no scroll position uncovers it.`,
      expected: 'space reserved for the bar', actual: `${count(b.rect.height)} high bar over the content`,
      elements: [{ selector: b.selector, rect: b.rect }, ...covered.slice(0, 5).map(toElement)],
    });
  }
  const stuck = m.bars.filter((b) => b.stuckTop !== undefined && b.stuckTop < m.viewport.height / 3 && !isLayer(b));
  for (const a of m.anchors) {
    const landing = Math.max(a.margin, a.y - view.maxY);
    const bar = stuck.find((b) => (b.until === undefined || b.until > a.y + b.rect.height) && b.stuckTop! + b.rect.height > landing + a.textOffset + 4);
    if (!bar) continue;
    out.push({
      checkId: CHECKS.bar, outcome: 'uncertain', method: 'heuristic',
      message: `The link to ${a.target} scrolls its text under the bar ${bar.selector}, unless a script corrects it, so people do not see where they landed.`,
      expected: `scroll margin of at least ${count(bar.stuckTop! + bar.rect.height)}`, actual: count(a.margin),
      elements: [{ selector: a.target }, { selector: a.link }, { selector: bar.selector, rect: bar.rect }],
    });
  }
  const pinned = m.bars.filter((b) => !isLayer(b) && b.rect.width >= m.viewport.clientWidth * 0.9 && (b.position === 'fixed' || b.rect.y <= (b.stuckTop ?? -1) + 1));
  const taken = pinned.reduce((n, b) => n + b.rect.height, 0);
  if (taken > m.viewport.height / 2) {
    out.push({
      checkId: CHECKS.bar, outcome: 'uncertain', method: 'heuristic',
      message: `Fixed bars take ${count(taken)} of the ${count(m.viewport.height)} high screen, which leaves little room to read.`,
      expected: 'less than half of the screen', actual: `${Math.round((taken / m.viewport.height) * 100)}%`,
      elements: pinned.map((b) => ({ selector: b.selector, rect: b.rect })),
    });
  }
  return out;
}

function dialogs(m: PageMeasure): Draft[] {
  return m.dialogs.flatMap((d): Draft[] => {
    const cut = Object.entries(d.cut).filter(([, n]) => n > 2);
    // Outside the screen as a whole: closed and parked, not cut.
    if (!cut.length || d.cut.left >= d.rect.width || d.cut.right >= d.rect.width || d.cut.bottom >= d.rect.height || d.cut.top >= d.rect.height) return [];
    return [{
      checkId: CHECKS.modal, outcome: 'fail', method: 'programmatic',
      message: `The dialog ${label(d)} does not fit on the screen and cannot be scrolled, so its ${cut.map(([side]) => side).join(' and ')} part, with any buttons there, is out of reach.`,
      expected: 'dialog inside the screen or scrollable', actual: cut.map(([side, n]) => `${side} ${count(n)}`).join(', '),
      elements: [{ selector: d.selector, ...(d.name && { name: d.name }), rect: d.rect }],
    }];
  });
}

function shifts(m: PageMeasure): Draft[] {
  if (!m.shift.supported) return [{ checkId: CHECKS.shift, outcome: 'untested', method: 'programmatic', message: 'This browser does not report layout shifts.' }];
  const base = { checkId: CHECKS.shift, method: 'programmatic' as const, expected: `at most ${SHIFT_LIMIT}`, actual: String(m.shift.score) };
  if (m.shift.score <= SHIFT_LIMIT) return [{ ...base, outcome: 'pass', message: `Content stayed in place since the page loaded (watched for ${m.shift.windowMs} ms more).` }];
  return [{ ...base, outcome: 'fail', message: 'Content jumped while the page loaded, so people lose their place or tap the wrong thing.', elements: m.shift.sources.map((selector) => ({ selector })) }];
}

function media(m: PageMeasure): Draft[] {
  const out: Draft[] = [];
  const add = (f: ElementFact, outcome: QaOutcome, message: string, actual: string) =>
    out.push({ checkId: CHECKS.media, outcome, method: outcome === 'fail' ? 'programmatic' : 'heuristic', message, actual, elements: [toElement(f)] });
  for (const f of m.elements) {
    const x = f.media;
    if (!x) continue;
    if (x.state === 'broken') add(f, 'fail', `${label(f)} could not be loaded, so people see an empty or broken picture.`, 'not loaded');
    else if (x.state === 'loading' && f.rect.y < m.viewport.height && f.rect.y + f.rect.height > 0) add(f, 'uncertain', `${label(f)} was still loading when the page was checked.`, 'loading');
    else if (x.distortion >= 1.25) add(f, 'uncertain', `${label(f)} is stretched to ${x.distortion} times its natural proportions, so its content may be hard to recognise.`, `${x.distortion}× distorted`);
    else if (x.upscale >= 2) add(f, 'uncertain', `${label(f)} is enlarged ${x.upscale} times, so it looks blurred and text in it may be unreadable.`, `${x.upscale}× enlarged`);
  }
  return out;
}

const CLEAN: Record<string, string> = {
  [CHECKS.overflow]: 'The page fits the screen width.',
  [CHECKS.clipped]: 'No text or control is cut off.',
  [CHECKS.spill]: 'All button texts stay inside their boxes.',
  [CHECKS.overlap]: 'No texts are drawn over each other.',
  [CHECKS.hitTarget]: 'Every visible control that was tested can be clicked.',
  [CHECKS.bar]: 'No fixed or sticky bar hides content for good.',
  [CHECKS.modal]: 'No open dialog is cut off.',
  [CHECKS.media]: 'All pictures are loaded and keep their proportions.',
};

/** All results for one measurement. Every check appears at least once. */
export function evaluate(m: PageMeasure): Draft[] {
  const out: Draft[] = [];
  for (const [checkId, run] of [[CHECKS.overflow, overflow], [CHECKS.clipped, clipping], [CHECKS.spill, spills], [CHECKS.overlap, overlaps], [CHECKS.hitTarget, hitTargets], [CHECKS.bar, bars], [CHECKS.modal, dialogs], [CHECKS.shift, shifts], [CHECKS.media, media]] as const) {
    let found = run(m);
    if (found.length > MAX_PER_CHECK) {
      const more = found.length - MAX_PER_CHECK;
      found = [...found].sort((a, b) => Number(b.outcome === 'fail') - Number(a.outcome === 'fail')).slice(0, MAX_PER_CHECK);
      found.push({ checkId, outcome: 'uncertain', method: 'programmatic', message: `${more} more results of this check are not listed.` });
    }
    // Text measured in a fallback font may be cut or overlap only until the real font arrives.
    if (!m.fontsReady && checkId !== CHECKS.media) found = found.map((r) => (r.outcome === 'fail' ? { ...r, outcome: 'uncertain', message: `${r.message} Web fonts were still loading, so check again.` } : r));
    if (found.length) out.push(...found);
    else if (checkId === CHECKS.hitTarget && !m.elements.some((f) => f.hit)) out.push({ checkId, outcome: 'untested', method: 'programmatic', message: 'No control was in view to be tested.' });
    else out.push({ checkId, outcome: 'pass', method: 'programmatic', message: CLEAN[checkId]! });
  }
  if (m.truncated) out.push({ checkId: CHECKS.coverage, outcome: 'untested', method: 'programmatic', message: `The page is very large: ${m.truncated} elements were not checked.` });
  if (m.frames) out.push({ checkId: CHECKS.coverage, outcome: 'untested', method: 'programmatic', message: `${m.frames} embedded page(s) were not looked into.` });
  return out;
}

/** Identifies a defect across runs and revisions. */
export const signature = (r: Pick<VisualCheckResult, 'checkId' | 'elements'>): string => `${r.checkId}|${r.elements?.[0]?.selector ?? ''}`;
