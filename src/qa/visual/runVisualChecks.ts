/**
 * Runs the visual checks (#350) for one page: layout measurements in every
 * asked browser setting and, only with the owner's permission for this run, a
 * comparison with an approved picture. It never changes a baseline. The
 * project scope is asked before every read, change of setting and capture.
 */
import type { QaCheckResult, QaScopeAction } from '../types';
import { explainMissing, keyId, type Baseline, type StoredShot } from './baselines';
import { captureRedacted, digestOf, type RedactedShot, type ShotResult } from './capture';
import { compareImages, elementsAt } from './diff';
import { configMismatch, environmentOf } from './matrix';
import { CHECKS, evaluate, signature, toElement } from './rules';
import type { BaselineKey, MeasureOptions, PageMeasure, Rect, VisualCheckResult, VisualConfig, VisualConfigReport, VisualReport, VisualRunPorts, VisualRunRequest } from './types';

const DEFAULT_OBSERVE_MS = 500;
const MAX_SCROLL_STEPS = 12;
const MAX_REGIONS = 25;
/** With more than this hidden, an unchanged picture says little. */
const MASK_LIMIT = 0.5;

const CONFIG = 'visual.configuration';
const BASELINE = 'visual.baseline';
const REGION = 'visual.changed-region';
const GONE = 'visual.missing-control';

class Refused extends Error {}

export async function runVisualChecks(request: VisualRunRequest, ports: VisualRunPorts): Promise<VisualReport> {
  const { browser, scope, signal } = ports;
  const report: VisualReport = { runId: request.runId, results: [], configs: [] };
  const wanted = request.configs?.length ? request.configs : (['current'] as const);
  const idOf = (c: 'current' | VisualConfig) => (c === 'current' ? c : c.id);
  const observedMs = request.measure?.observeMs ?? DEFAULT_OBSERVE_MS;
  const options = (observeMs: number): MeasureOptions => ({ ...request.measure, observeMs });

  const allow = async (action: QaScopeAction, url?: string) => {
    if (signal?.aborted) throw new Refused('The run was stopped.');
    if (!scope) throw new Refused('No project scope was given, so nothing was checked.');
    const r = await scope.check({ url: url ?? (await browser.url()), action });
    if (!r.ok) throw new Refused(`Not allowed by the project scope: ${r.reason}`);
    if (signal?.aborted) throw new Refused('The run was stopped.');
  };
  const measure = async (observeMs: number) => {
    await allow('observe');
    const m = await browser.measure(options(observeMs));
    // The page may have moved elsewhere while it was watched; what was read there is dropped.
    await allow('observe', m.url);
    return m;
  };

  for (const config of wanted) {
    const configId = idOf(config);
    const entry: VisualConfigReport = { configId, masks: [] };
    report.configs.push(entry);
    const add = (...rs: Omit<VisualCheckResult, 'configId' | 'observedAt'>[]) => report.results.push(...rs.map((r) => ({ ...r, configId, observedAt: ports.now() })));
    const untested = (checkId: string, message: string) => add({ checkId, outcome: 'untested', method: 'programmatic', message });
    if (signal?.aborted) {
      report.stopped = 'The run was stopped.';
      untested(CONFIG, report.stopped);
      continue;
    }
    try {
      let applied = false;
      let first: PageMeasure | undefined;
      if (config !== 'current') {
        if (browser.configure) {
          await allow('interact');
          const r = await browser.configure(config);
          if (!r.ok) { untested(CONFIG, `This setting could not be applied: ${r.reason}`); continue; }
          applied = true;
        }
        first = await measure(applied ? observedMs : 0);
        const wrong = configMismatch(config, first, applied);
        entry.environment = environmentOf(first, applied ? config : 'current', request.baseline?.revision);
        if (wrong) {
          untested(CONFIG, `Not checked in this setting: ${wrong}.${applied ? '' : ' The extension does not resize or restyle your browser.'}`);
          continue;
        }
        if (!applied) first = undefined;
      }
      const m = first ?? (await measure(observedMs));
      entry.environment = environmentOf(m, config, request.baseline?.revision);

      const picture = request.baseline ? await takePicture(m) : undefined;
      const found = await layout(m);
      const compared = picture && (await compare(picture, m, found));
      if (compared?.baseline) for (const r of found) if (r.outcome === 'fail' || r.outcome === 'uncertain') r.isNew = !compared.baseline.defects.includes(signature(r));
      add(...found, ...(compared?.results ?? []));

      // --- helpers of one setting -------------------------------------
      async function layout(at: PageMeasure): Promise<Omit<VisualCheckResult, 'configId' | 'observedAt'>[]> {
        const all = evaluate(at);
        const controls = new Set<string>();
        const tested = new Set<string>();
        const note = (x: PageMeasure) => x.elements.forEach((f) => { if (f.kind === 'control' && !f.behindModal) { controls.add(f.selector); if (f.hit) tested.add(f.selector); } });
        note(at);
        if (request.scroll && browser.scrollTo && at.scroll.maxY > 0) {
          const step = Math.max(100, Math.round(at.viewport.height * 0.8));
          let scrolled = false;
          try {
            for (let i = 0, y = 0; i < MAX_SCROLL_STEPS; i++, y += step) {
              const to = Math.min(y, at.scroll.maxY);
              await allow('interact');
              await browser.scrollTo(to);
              scrolled = true;
              const next = await measure(0);
              if (next.documentId !== at.documentId) break;
              note(next);
              all.push(...evaluate(next));
              if (to >= at.scroll.maxY) break;
            }
          } catch (e) {
            // What was measured before the refusal still counts.
            if (!(e instanceof Refused) || signal?.aborted) throw e;
            untested(CHECKS.coverage, `The page was not scrolled through. ${e.message}`);
          } finally {
            if (scrolled) await browser.scrollTo(at.scroll.y);
          }
        }
        const merged = merge(all);
        const missed = controls.size - [...controls].filter((s) => tested.has(s)).length;
        if (missed) merged.push({ checkId: CHECKS.hitTarget, outcome: 'untested', method: 'programmatic', message: `${missed} control(s) outside the visible part of the page were not tested for being covered.` });
        return merged;
      }

      async function takePicture(at: PageMeasure): Promise<RedactedShot | undefined> {
        const { capture } = request;
        const no = (why: string) => { untested(BASELINE, why); return undefined; };
        // `allowed` for another run does not count: permission is given run by run.
        if (capture?.allowed !== true || capture.runId !== request.runId) return no('Pictures were not compared: taking screenshots was not allowed for this run.');
        if (!browser.capture || !ports.pixels || !ports.baselines) return no('Pictures were not compared: this browser connection cannot take them.');
        if (!at.fontsReady) return no('Pictures were not compared: web fonts were still loading.');
        let r: ShotResult;
        try {
          await allow('capture');
          r = await captureRedacted(browser, ports.pixels, at, () => measure(0));
        } catch (e) {
          if (signal?.aborted) throw e;
          return no(`Pictures were not compared: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (!r.ok) return no(r.reason);
        entry.masks = r.shot.masks;
        entry.maskedShare = Math.round(r.shot.maskedShare * 1000) / 1000;
        return r.shot;
      }

      async function compare(shot: RedactedShot, at: PageMeasure, layoutResults: Omit<VisualCheckResult, 'configId' | 'observedAt'>[]): Promise<{ baseline?: Baseline; results: Omit<VisualCheckResult, 'configId' | 'observedAt'>[] }> {
        const repo = ports.baselines!;
        const b = request.baseline!;
        const env = entry.environment!;
        const key = (revision: string): BaselineKey => ({
          environment: b.environment, page: at.url, revision, state: b.state, width: at.viewport.width, height: at.viewport.height, dpr: at.viewport.dpr,
          browser: at.browser, colorScheme: at.colorScheme, reducedMotion: at.reducedMotion, locale: at.locale, longStrings: !!env.longStrings,
        });
        const now = ports.now();
        await repo.prune(now);
        const own = key(b.revision);
        const visible = at.elements.filter((f) => f.rect.y < at.viewport.height && f.rect.y + f.rect.height > 0).slice(0, 500);
        const stored: StoredShot = {
          id: keyId(own), key: own, digest: shot.digest, image: shot.dataUrl, masks: shot.masks, painted: shot.painted,
          elements: visible.map(({ selector, kind, role, name, rect }) => ({ selector, kind, ...(role && { role }), ...(name && { name }), rect })),
          defects: layoutResults.filter((r) => r.outcome === 'fail' || r.outcome === 'uncertain').map(signature), capturedAt: now,
        };
        await repo.saveCandidate(stored, now);
        entry.candidate = { key: own, digest: shot.digest, image: shot.dataUrl };

        const no = (message: string) => ({ results: [{ checkId: BASELINE, outcome: 'untested' as const, method: 'programmatic' as const, message }] });
        const reference = key(b.against);
        const baseline = await repo.load(reference);
        if (!baseline) return no(`Not compared: no approved picture matches this page, state and browser setting. ${explainMissing(reference, await repo.keys())} The new picture waits for your approval on the QA page.`);
        const old = await ports.pixels!.decode(baseline.image).catch(() => undefined);
        if (!old || (await digestOf(old)) !== baseline.digest) return no('Not compared: the approved picture is damaged. Approve a new one.');
        if (old.width !== shot.pixels.width || old.height !== shot.pixels.height) return no('Not compared: the approved picture has another size.');
        entry.comparedWith = baseline.digest;

        const diff = compareImages(old, shot.pixels, { scale: shot.scale, masks: [...baseline.painted, ...shot.painted] });
        // Old places too: what moved or shrank left a change where it used to be.
        const elements = [...at.elements, ...baseline.elements];
        const defects = layoutResults.filter((r) => r.outcome === 'fail' && !baseline.defects.includes(signature(r)));
        const css = (r: Rect): Rect => ({ x: r.x / shot.scale, y: r.y / shot.scale, width: r.width / shot.scale, height: r.height / shot.scale });
        const results: Omit<VisualCheckResult, 'configId' | 'observedAt'>[] = diff.regions.slice(0, MAX_REGIONS).map((region) => {
          const rect = css(region.rect);
          // A cut or moved element rarely fills the area it changed, so a small shared part links it to its defect.
          const cause = defects.find((d) => elementsAt(rect, elements.filter((e) => d.elements?.[0]?.selector === e.selector), 1, 0.1).length);
          const near = [...(cause ? elements.filter((e) => e.selector === cause.elements![0]!.selector) : []), ...elementsAt(rect, elements)].filter((e, i, l) => l.findIndex((o) => o.selector === e.selector) === i).slice(0, 3);
          const where = near[0] ? (near[0].name ? `"${near[0].name}"` : near[0].selector) : `the area at ${Math.round(rect.x)}, ${Math.round(rect.y)}`;
          return {
            checkId: REGION, method: cause ? 'programmatic' : 'heuristic', outcome: cause ? 'fail' : 'uncertain',
            message: cause ? `${where} looks different and has a new layout defect: ${cause.message}` : `${where} looks different from the approved picture. Decide whether this change is meant.`,
            actual: `${region.pixels} pixels changed`, isNew: true,
            elements: [...near.map(toElement), ...(near.length ? [] : [{ selector: 'body', rect }])],
          };
        });
        if (diff.regions.length > MAX_REGIONS) results.push({ checkId: REGION, outcome: 'uncertain', method: 'heuristic', message: `${diff.regions.length - MAX_REGIONS} more changed areas are not listed.` });
        for (const e of baseline.elements) {
          if (e.kind !== 'control' || at.elements.some((f) => f.kind === 'control' && (f.selector === e.selector || (!!e.name && f.name === e.name && f.role === e.role)))) continue;
          results.push({ checkId: GONE, outcome: 'uncertain', method: 'heuristic', isNew: true, message: `${e.name ? `"${e.name}"` : e.selector} was there in the approved version and is not there now. Decide whether it was removed on purpose.`, elements: [toElement(e)] });
        }
        if (!results.length) {
          results.push(shot.maskedShare > MASK_LIMIT
            ? { checkId: BASELINE, outcome: 'uncertain', method: 'heuristic', message: `Nothing changed in the visible part, but ${Math.round(shot.maskedShare * 100)}% of the picture is hidden.` }
            : { checkId: BASELINE, outcome: 'pass', method: 'programmatic', message: `The page looks like the approved picture${diff.changed ? ` (${diff.noise} stray pixels ignored)` : ''}.` });
        } else if (shot.maskedShare > MASK_LIMIT) results.push({ checkId: BASELINE, outcome: 'uncertain', method: 'heuristic', message: `${Math.round(shot.maskedShare * 100)}% of the picture is hidden, so more may have changed.` });
        return { baseline, results };
      }
    } catch (e) {
      untested(CONFIG, e instanceof Refused ? e.message : `The page could not be checked: ${e instanceof Error ? e.message : String(e)}`);
      if (signal?.aborted || !scope) report.stopped = (e as Error).message;
    }
  }
  return report;
}

/** One entry per defect over all scroll positions; a `pass` only stays when nothing else was found by that check. */
function merge<T extends Pick<QaCheckResult, 'checkId' | 'outcome' | 'elements'>>(all: readonly T[]): T[] {
  const rank = { fail: 0, uncertain: 1, untested: 2, pass: 3 };
  const best = new Map<string, T>();
  for (const r of all) {
    const id = r.outcome === 'pass' || r.outcome === 'untested' ? `${r.checkId}|${r.outcome}` : signature(r);
    const had = best.get(id);
    if (!had || rank[r.outcome] < rank[had.outcome]) best.set(id, r);
  }
  const out = [...best.values()];
  const found = new Set(out.filter((r) => r.outcome === 'fail' || r.outcome === 'uncertain').map((r) => r.checkId));
  const passed = new Set(out.filter((r) => r.outcome === 'pass').map((r) => r.checkId));
  return out.filter((r) => (r.outcome === 'pass' ? !found.has(r.checkId) : r.outcome === 'untested' ? r.checkId === CHECKS.coverage || (!found.has(r.checkId) && !passed.has(r.checkId)) : true));
}
