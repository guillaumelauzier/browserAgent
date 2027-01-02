/**
 * Checks that need real key presses. The driver sends trusted keys: Playwright does on the fixtures, the extension
 * cannot (it has no debugger permission), so the live path reports these checks as untested.
 */
import type { QaElement, QaOutcome, QaScope, QaScopeAction } from '../types';
import { bareUrl } from './dom';
import { criterionOf, type RuleId } from './criteria';
import type { A11yResult, ElementState, FocusProbe, FocusStop, PageScan } from './types';

export type Key = 'Tab' | 'Shift+Tab' | 'Enter' | 'Space' | 'Escape' | 'ArrowDown';

export interface KeyboardDriver {
  /** Full address: the scope needs its fragment and query. It is not reported. */
  url(): Promise<string>;
  /** Back to the page's first state, with nothing focused. */
  reset(): Promise<void>;
  /** A trusted key press; resolves when the page has reacted to it. */
  press(key: Key): Promise<void>;
  scan(): Promise<PageScan>;
  active(): Promise<FocusProbe | null>;
  state(selector: string): Promise<ElementState>;
  styleOf(selector: string): Promise<string[]>;
  /** A digest of the pixels of the element and a margin around it; equal digests mean it looks the same. Null when it cannot be drawn. */
  appearance(selector: string): Promise<string | null>;
}

export interface OverlayPlan { kind: 'dialog' | 'menu'; opener: string; overlay: string; /** Used when Escape does not close it. */ close?: string }

/** What the tester wants operated. Nothing outside this list is activated. */
export interface KeyboardPlan {
  overlays?: OverlayPlan[];
  skipLink?: { link: string; target: string };
  forms?: { submit: string; fields: string[]; /** Error summary or live region. */ summary?: string }[];
  activations?: { control: string; key: 'Enter' | 'Space'; shows: string }[];
}

export interface KeyboardPorts {
  scope: QaScope;
  driver: KeyboardDriver;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

export interface KeyboardReport {
  results: A11yResult[];
  /** The order real key presses gave. */
  tested: { forward: FocusStop[]; backward: FocusStop[]; overlays: { opener: string; stops: FocusStop[] }[] };
}

const MAX_STOPS = 200;
const WAIT_MS = 1_000;
/** Tab can move inside one element: a date field has several parts, a media player several buttons, a frame its own page. */
const MAX_INNER = 20;

class Stopped extends Error {}

export async function runKeyboardChecks(plan: KeyboardPlan, ports: KeyboardPorts): Promise<KeyboardReport> {
  const run = new KeyboardRun(ports);
  const steps: [string, () => Promise<void>][] = [
    ['the Tab order', () => run.tabOrder()],
    ...(plan.skipLink ? [['the skip link', () => run.skipLink(plan.skipLink!)] as [string, () => Promise<void>]] : []),
    ...(plan.overlays ?? []).map((o): [string, () => Promise<void>] => [`the ${o.kind} ${o.overlay}`, () => run.overlay(o)]),
    ...(plan.activations ?? []).map((a): [string, () => Promise<void>] => [`activating ${a.control}`, () => run.activation(a)]),
    ...(plan.forms ?? []).map((f): [string, () => Promise<void>] => [`the errors after ${f.submit}`, () => run.formErrors(f)]),
  ];
  for (const [what, step] of steps) {
    try {
      await step();
    } catch (err) {
      const why = err instanceof Stopped ? err.message : `the page could not be operated (${err instanceof Error ? err.message.split('\n')[0]!.slice(0, 200) : 'unknown error'})`;
      run.add('a11y.coverage.keyboard', 'untested', `Not finished: ${what}; ${why}.`);
    }
    run.flush();
  }
  return run.report;
}

const stopOf = ({ selector, role, name, rect }: FocusProbe, tabIndex = 0): FocusStop => ({ selector, tabIndex, ...(role && { role }), ...(name && { name }), ...(rect && { rect }) });

class KeyboardRun {
  readonly report: KeyboardReport = { results: [], tested: { forward: [], backward: [], overlays: [] } };
  private startUrl = '';

  constructor(private readonly p: KeyboardPorts) {}

  add(rule: RuleId, outcome: QaOutcome, message: string, el?: QaElement | string, more: Partial<A11yResult> = {}): void {
    const criterion = criterionOf(rule);
    const element: QaElement | undefined = typeof el === 'string' ? { selector: el } : el && stopOf(el as FocusProbe);
    this.report.results.push({
      checkId: rule, outcome, method: outcome === 'uncertain' ? 'heuristic' : 'programmatic', message, ...(criterion && { criterion }), ...(element && { elements: [element] }), observedAt: this.p.now(), ...more,
    });
  }

  /** Stops that passed, as one result per rule. */
  private readonly passed = new Map<RuleId, { message: string; elements: QaElement[] }>();

  private pass(rule: RuleId, message: string, at: FocusProbe): void {
    const p = this.passed.get(rule) ?? { message, elements: [] };
    p.elements.push(stopOf(at));
    this.passed.set(rule, p);
  }

  /** Called when a step ends, finished or not: what was seen stays true. */
  flush(): void {
    for (const [rule, { message, elements }] of this.passed) this.add(rule, 'pass', message, undefined, { elements });
    this.passed.clear();
  }

  private async ask(action: QaScopeAction): Promise<void> {
    if (this.p.signal?.aborted) throw new Stopped('the check was cancelled');
    const url = await this.p.driver.url();
    if (this.startUrl && bareUrl(url) !== this.startUrl) throw new Stopped('the page moved to another address');
    const answer = await this.p.scope.check({ url, action });
    if (!answer.ok) throw new Stopped(`the project scope refused it (${answer.code}: ${answer.reason})`);
    // The answer took time: cancelling meanwhile must still stop the step.
    if (this.p.signal?.aborted) throw new Stopped('the check was cancelled');
  }

  private async press(key: Key, action: QaScopeAction = 'interact'): Promise<void> {
    await this.ask(action);
    await this.p.driver.press(key);
  }

  private async reset(): Promise<void> {
    this.startUrl = '';
    await this.ask('navigate');
    await this.p.driver.reset();
    this.startUrl = bareUrl(await this.p.driver.url());
  }

  private async look(selector: string): Promise<string | null> {
    await this.ask('capture');
    return this.p.driver.appearance(selector);
  }

  private async until(test: () => Promise<boolean>): Promise<boolean> {
    for (let waited = 0; ; waited += 50) {
      if (await test()) return true;
      if (waited >= WAIT_MS) return false;
      await this.p.sleep(50);
    }
  }

  /** Tabs from the start of the page to a control, as a person would. */
  private async tabTo(selector: string): Promise<FocusProbe | null> {
    const seen = new Set<string>();
    let last: string | undefined;
    let inner = 0;
    for (let i = 0; i < MAX_STOPS; i++) {
      await this.press('Tab');
      const at = await this.p.driver.active();
      if (at?.selector === selector) return at;
      if (!at && seen.size) return null;
      if (at && seen.has(at.selector) && (at.selector !== last || ++inner > MAX_INNER)) return null;
      if (at && at.selector !== last) inner = 0;
      if (at) seen.add((last = at.selector));
    }
    return null;
  }

  private async operate(selector: string, key: Key, action: QaScopeAction): Promise<boolean> {
    await this.ask('observe');
    const active = await this.p.driver.active();
    if (active?.selector !== selector && !(await this.tabTo(selector))) {
      this.add('a11y.keyboard.reachable', 'fail', 'Tab never reached this control, so the keyboard cannot operate it.', selector);
      return false;
    }
    await this.press(key, action);
    return true;
  }

  /* ---- Tab and Shift+Tab through the page ---- */

  async tabOrder(): Promise<void> {
    const { driver } = this.p;
    await this.reset();
    await this.ask('observe');
    const { focus } = await driver.scan();
    const expected = focus.stops.map((s) => s.selector);
    // How each stop looks while nothing is focused.
    const before = new Map<string, { style: string[]; look: string | null }>();
    for (const s of expected.slice(0, MAX_STOPS)) {
      const look = await this.look(s);
      // Something that changes by itself cannot prove that focus changed it.
      before.set(s, { style: await driver.styleOf(s), look: look !== null && look === (await this.look(s)) ? look : null });
    }

    const forward = await this.walk('Tab', async (at) => this.judge(at, before.get(at.selector)));
    this.report.tested.forward = forward.stops.map((s) => stopOf(s, focus.stops.find((f) => f.selector === s.selector)?.tabIndex));
    const reached = new Set(forward.stops.map((s) => s.selector));
    const missing = expected.filter((s) => !reached.has(s));
    if (forward.end === 'cycle' && missing.length && !focus.modal) await this.trap(forward.stops.slice(forward.loopStart), missing);
    else {
      if (missing.length) this.add('a11y.keyboard.reachable', 'uncertain', `Tab skipped ${missing.length} control(s) that the page's markup makes reachable.`, missing[0], { actual: missing.slice(0, 10).join(', ') });
      const got = forward.stops.map((s) => s.selector).filter((s) => expected.includes(s));
      const want = expected.filter((s) => reached.has(s));
      if (got.join('\n') !== want.join('\n')) this.add('a11y.keyboard.order', 'uncertain', 'Tab followed another order than the markup gives. Check that it still makes sense.', undefined, { expected: want.slice(0, 20).join(' → '), actual: got.slice(0, 20).join(' → ') });
      this.add('a11y.keyboard.trap', forward.end === 'limit' ? 'uncertain' : 'pass', forward.end === 'limit' ? `Stopped after ${MAX_STOPS} Tab stops.` : `Tab went through ${forward.stops.length} stops and out again.`);

      const backward = await this.walk('Shift+Tab');
      this.report.tested.backward = backward.stops.map((s) => stopOf(s, focus.stops.find((f) => f.selector === s.selector)?.tabIndex));
      // A radio group without a choice is entered at its other end when going back.
      const plain = (list: FocusProbe[]) => list.filter((s) => s.role !== 'radio').map((s) => s.selector);
      const back = plain(backward.stops);
      const lost = plain(forward.stops).filter((s) => !back.includes(s));
      if (backward.end === 'cycle' && lost.length) this.add('a11y.keyboard.trap', 'fail', 'Shift+Tab goes round in this component and never leaves it.', backward.stops[backward.loopStart]);
      else if (lost.length || !sameRing(back, plain(forward.stops).reverse())) this.add('a11y.keyboard.order', 'uncertain', 'Shift+Tab does not follow the Tab order backwards.', undefined, { actual: back.slice(0, 20).join(' → ') });
      else this.add('a11y.keyboard.order', 'pass', `Shift+Tab follows the Tab order backwards (${back.length} stops).`);
    }
  }

  /** Presses the key until focus leaves the page or a stop comes back. */
  private async walk(key: 'Tab' | 'Shift+Tab', visit?: (at: FocusProbe) => Promise<void>): Promise<{ stops: FocusProbe[]; end: 'left' | 'cycle' | 'limit'; loopStart: number }> {
    const stops: FocusProbe[] = [];
    let empty = 0;
    let inner = 0;
    while (stops.length < MAX_STOPS) {
      await this.press(key);
      const at = await this.p.driver.active();
      if (!at) {
        // Focus is on the browser itself: before the first stop that is where the walk starts.
        if (stops.length || ++empty > 2) return { stops, end: 'left', loopStart: 0 };
        continue;
      }
      const again = stops.findIndex((s) => s.selector === at.selector);
      if (again >= 0) {
        if (again === stops.length - 1 && ++inner <= MAX_INNER) continue;
        return { stops, end: 'cycle', loopStart: again };
      }
      inner = 0;
      if (at.opaqueFrame) this.add('a11y.coverage.keyboard', 'untested', 'Focus went into a frame that cannot be read: its Tab stops were not recorded.', at);
      stops.push(at);
      await visit?.(at);
    }
    return { stops, end: 'limit', loopStart: 0 };
  }

  private async trap(loop: FocusProbe[], missing: string[]): Promise<void> {
    const inside = new Set(loop.map((s) => s.selector));
    const out = async (key: Key, times: number) => {
      for (let i = 0; i < times; i++) {
        await this.press(key);
        const at = await this.p.driver.active();
        if (!at || !inside.has(at.selector)) return true;
      }
      return false;
    };
    const first = loop[0];
    const more = { actual: `never reached: ${missing.slice(0, 5).join(', ')}` };
    if (await out('Shift+Tab', loop.length + MAX_INNER)) return this.add('a11y.keyboard.trap', 'uncertain', 'Tab never gets past this component; only Shift+Tab leaves it. What follows is hard to reach.', first, more);
    await this.press('Escape');
    if (await out('Tab', loop.length + MAX_INNER)) return this.add('a11y.keyboard.trap', 'uncertain', 'Only Escape lets the focus leave this component. The page must tell people so.', first, more);
    this.add('a11y.keyboard.trap', 'fail', 'Focus is trapped: neither Tab, Shift+Tab nor Escape leaves this component.', first, more);
  }

  /** Whether the focus can be seen: the pixels must change, and a style of the control or around it must explain why. */
  private async judge(at: FocusProbe, before: { style: string[]; look: string | null } | undefined, late?: { style: string[]; look: string | null; focused: string | null }): Promise<void> {
    if (at.opaqueFrame) return;
    if (at.obscured === 'fully') this.add('a11y.keyboard.focus-obscured', 'fail', 'The focused control is entirely covered or out of view.', at);
    else if (at.obscured === 'partly') this.add('a11y.keyboard.focus-obscured', 'uncertain', 'The focused control is partly covered. That is allowed at level AA.', at, { advice: true });
    else if (at.obscured === 'no') this.pass('a11y.keyboard.focus-obscured', 'These controls are not covered while they have the focus.', at);
    if (!before && !late) return;
    const focused = late ? late.focused : await this.look(at.selector);
    const base = late ?? before!;
    // For a stop seen only after the start, its neighbours may be showing their own focus by now.
    const styled = late ? base.style[0] !== at.style[0] : base.style.join('|') !== at.style.join('|');
    const rule = 'a11y.keyboard.focus-visible' as const;
    if (focused === null || base.look === null) this.add(rule, 'uncertain', styled ? 'Styles change on focus, but the picture could not be compared.' : 'The picture could not be compared, and no focus style was found.', at);
    else if (focused === base.look) this.add(rule, 'fail', 'Nothing on the screen shows that this control has the focus.', at, { expected: 'a visible change', actual: styled ? 'a style changes, but not one pixel' : 'no change' });
    else if (!styled) this.add(rule, 'uncertain', 'Something changes on the screen, but no focus style of this control or its surroundings was found.', at);
    else if (at.outlineContrast !== undefined && at.outlineContrast < 3) this.add(rule, 'uncertain', 'The focus outline has a low contrast with what is around it. Check that people can see it.', at, { expected: 'about 3:1', actual: `${(Math.floor(at.outlineContrast * 100) / 100).toFixed(2)}:1` });
    else this.pass(rule, 'These controls look different while they have the focus.', at);
  }

  /* ---- Dialogs and menus ---- */

  async overlay(plan: OverlayPlan): Promise<void> {
    const { driver } = this.p;
    await this.reset();
    const visible = async () => (await driver.state(plan.overlay)).visible;
    if (await visible()) return this.add('a11y.keyboard.activation', 'untested', `The ${plan.kind} was already open before a key was pressed.`, plan.opener);
    const opened = await this.openOverlay(plan, visible);
    if (opened === undefined) return;
    if (!opened) return this.add('a11y.keyboard.activation', 'fail', `The keyboard does not open this ${plan.kind}.`, plan.opener);
    this.add('a11y.keyboard.activation', 'pass', `The keyboard opens the ${plan.kind}.`, plan.opener);

    const inside = async () => (await driver.state(plan.overlay)).containsFocus;
    let entered = await this.until(inside);
    if (!entered && plan.kind === 'menu') {
      for (const key of ['ArrowDown', 'Tab'] as const) {
        if (entered) break;
        await this.press(key);
        entered = await inside();
      }
    }
    if (!entered) this.add('a11y.keyboard.overlay-focus', 'fail', plan.kind === 'dialog' ? 'The dialog opens but the focus stays behind it.' : 'The keyboard cannot move into the open menu.', plan.overlay);
    if (entered) {
      const stops = await (plan.kind === 'dialog' ? this.around(plan) : this.items(plan));
      this.report.tested.overlays.push({ opener: plan.opener, stops: stops.map((s) => stopOf(s)) });
    }
    await this.dismiss(plan, visible, entered);
    if (plan.kind === 'menu' && entered) await this.tabOutOfMenu(plan, visible);
  }

  private async openOverlay(plan: OverlayPlan, visible: () => Promise<boolean>): Promise<boolean | undefined> {
    const keys: Key[] = plan.kind === 'menu' ? ['Enter', 'Space', 'ArrowDown'] : ['Enter', 'Space'];
    for (const [attempt, key] of keys.entries()) {
      // Enter can move focus without opening the overlay. Every fallback key must target the approved opener.
      if (attempt > 0) await this.reset();
      if (await visible()) return undefined;
      if (!(await this.operate(plan.opener, key, 'interact'))) return undefined;
      if (await this.until(visible)) return true;
    }
    return false;
  }

  /** The entries of an open menu: with the arrow keys, or with Tab when it is a plain list of links. */
  private async items(plan: OverlayPlan): Promise<FocusProbe[]> {
    const { driver } = this.p;
    const first = await driver.active();
    if (!first) return [];
    const stops = [first];
    const looks = [await this.look(first.selector)];
    let key: Key = 'ArrowDown';
    for (let i = 0; i < 50; i++) {
      await this.press(key);
      let at = await driver.active();
      if (i === 0 && at?.selector === first.selector) {
        // Tab may close the menu, or leave a one-entry menu: the next round of the loop sees that.
        key = 'Tab';
        await this.press(key);
        at = await driver.active();
      }
      if (!at || !(await driver.state(plan.overlay)).containsFocus || stops.some((s) => s.selector === at.selector)) break;
      const previous = stops.at(-1)!;
      await this.judge(previous, undefined, { style: await driver.styleOf(previous.selector), look: await this.look(previous.selector), focused: looks.at(-1)! });
      stops.push(at);
      looks.push(await this.look(at.selector));
    }
    return stops;
  }

  /** Leaving a menu with Tab may close it or not, but the focus must land on something. */
  private async tabOutOfMenu(plan: OverlayPlan, visible: () => Promise<boolean>): Promise<void> {
    const { driver } = this.p;
    for (const key of ['Tab', 'Shift+Tab'] as const) {
      await this.reset();
      if (!(await this.openOverlay(plan, visible))) continue;
      await this.press(key);
      const at = await driver.active();
      if (at) this.add('a11y.keyboard.overlay-focus', 'pass', `${key} from the open menu moves to a control.`, at);
      else this.add('a11y.keyboard.overlay-focus', 'uncertain', `${key} from the open menu loses the focus.`, plan.overlay);
    }
  }

  /** Tab and Shift+Tab inside the open dialog. */
  private async around(plan: OverlayPlan): Promise<FocusProbe[]> {
    const { driver } = this.p;
    const stops: FocusProbe[] = [];
    const looks: (string | null)[] = [];
    const first = await driver.active();
    if (first) {
      stops.push(first);
      looks.push(await this.look(first.selector));
    }
    let escaped: FocusProbe | undefined;
    let directions = 0;
    for (const key of ['Tab', 'Shift+Tab'] as const) {
      let outside = 0;
      let inner = 0;
      let last = (await driver.active())?.selector;
      const visited = new Set(last ? [last] : []);
      for (let turns = 0; turns < MAX_STOPS && !escaped; turns++) {
        await this.press(key);
        const state = await driver.state(plan.overlay);
        if (!state.visible) break;
        const at = await driver.active();
        // A native modal lets Tab visit the browser's own buttons, then takes it back.
        if (!at) {
          if (++outside > 3) break;
          continue;
        }
        if (!state.containsFocus) {
          escaped = at;
          break;
        }
        if (visited.has(at.selector) && (at.selector !== last || outside > 0)) {
          directions++;
          break;
        }
        outside = 0;
        if (at.selector === last && ++inner > MAX_INNER) {
          // The only stop so far kept every Tab: a dialog with one control, where the focus has nowhere else to go.
          if (visited.size === 1) directions++;
          break;
        }
        if (key === 'Tab' && !stops.some((s) => s.selector === at.selector)) {
          stops.push(at);
          looks.push(await this.look(at.selector));
        }
        visited.add(at.selector);
        if (at.selector !== last) inner = 0;
        last = at.selector;
      }
    }
    if (escaped) this.add('a11y.keyboard.overlay-focus', 'fail', 'Tab leaves the open dialog and reaches the page behind it.', escaped, { expected: 'focus stays in the dialog' });
    else if (directions === 2) this.add('a11y.keyboard.overlay-focus', 'pass', `Tab and Shift+Tab stay in the dialog (${stops.length} stops).`, plan.overlay);
    else this.add('a11y.keyboard.overlay-focus', 'untested', 'Focus could not be followed around the open dialog in both directions.', plan.overlay);
    if (escaped || !(await driver.state(plan.overlay)).visible) return stops;
    // Each stop once more, now that the focus is elsewhere.
    for (const [i, s] of stops.entries()) {
      if (stops.length < 2) break;
      const now = await driver.active();
      if (now?.selector === s.selector) await this.press('Tab');
      if ((await driver.active())?.selector === s.selector) continue;
      await this.judge(s, undefined, { style: await driver.styleOf(s.selector), look: await this.look(s.selector), focused: looks[i]! });
    }
    return stops;
  }

  private async dismiss(plan: OverlayPlan, visible: () => Promise<boolean>, entered: boolean): Promise<void> {
    const { driver } = this.p;
    if (!(await visible())) {
      if (plan.kind === 'dialog') return this.add('a11y.keyboard.dismiss', 'uncertain', 'The dialog closed by itself while Tab moved through it.', plan.overlay);
      // Tab closed the menu, as many do. Open it again to try Escape.
      await this.reset();
      if (!(await this.openOverlay(plan, visible))) return this.add('a11y.keyboard.dismiss', 'uncertain', 'The menu could not be opened a second time.', plan.overlay);
    }
    const gone = () => this.until(async () => !(await visible()));
    await this.press('Escape');
    let closed = await gone();
    if (closed) this.add('a11y.keyboard.dismiss', 'pass', `Escape closes the ${plan.kind}.`, plan.overlay);
    else {
      if (plan.close) {
        for (let i = 0; i < MAX_STOPS && (await driver.active())?.selector !== plan.close; i++) await this.press('Tab');
        if ((await driver.active())?.selector === plan.close) {
          await this.press('Enter');
          closed = await gone();
        }
      }
      if (!closed) return this.add('a11y.keyboard.dismiss', 'fail', `The keyboard cannot close this ${plan.kind}.`, plan.overlay);
      this.add('a11y.keyboard.dismiss', 'uncertain', `Escape does not close this ${plan.kind}; its close button does.`, plan.overlay, { advice: true });
    }
    if (!entered) return;
    const back = await this.until(async () => (await driver.state(plan.opener)).hasFocus);
    if (back) return this.add('a11y.keyboard.overlay-focus', 'pass', `Closing the ${plan.kind} gives the focus back to the control that opened it.`, plan.opener);
    const at = await driver.active();
    if (at) this.add('a11y.keyboard.overlay-focus', 'uncertain', `Closing the ${plan.kind} moves the focus to another control. Check that this is a sensible place.`, at);
    else this.add('a11y.keyboard.overlay-focus', 'fail', `Closing the ${plan.kind} loses the focus: keyboard users start again at the top.`, plan.opener);
  }

  /* ---- Skip link, activation, form errors ---- */

  async skipLink({ link, target }: { link: string; target: string }): Promise<void> {
    const rule = 'a11y.keyboard.skip-link' as const;
    await this.reset();
    const at = await this.tabTo(link);
    if (!at) return this.add(rule, 'fail', 'Tab never reached the skip link.', link);
    if (!(await this.p.driver.state(link)).visible) this.add('a11y.keyboard.focus-visible', 'fail', 'The skip link stays invisible while it has the focus.', at);
    await this.press('Enter');
    let there = (await this.p.driver.state(target)).containsFocus;
    if (!there) {
      await this.press('Tab');
      const s = await this.p.driver.state(target);
      there = s.containsFocus || s.focusAfter;
    }
    this.add(rule, there ? 'pass' : 'fail', there ? 'After the skip link, Tab continues from its target.' : 'The skip link does not move the focus: Tab continues before the target.', at);
  }

  async activation({ control, key, shows }: { control: string; key: 'Enter' | 'Space'; shows: string }): Promise<void> {
    await this.reset();
    if ((await this.p.driver.state(shows)).visible) return this.add('a11y.keyboard.activation', 'untested', 'What the control should show was already visible, so nothing can be learned from pressing it.', control);
    if (!(await this.operate(control, key, 'mutate'))) return;
    const ok = await this.until(async () => (await this.p.driver.state(shows)).visible);
    this.add('a11y.keyboard.activation', ok ? 'pass' : 'fail', ok ? `${key} operates this control.` : `${key} does nothing on this control.`, control, { expected: `${shows} becomes visible` });
  }

  async formErrors({ submit, fields, summary }: { submit: string; fields: string[]; summary?: string }): Promise<void> {
    const rule = 'a11y.keyboard.error-focus' as const;
    const { driver } = this.p;
    await this.reset();
    if (!(await this.operate(submit, 'Enter', 'mutate'))) return;
    const states = async () => Promise.all(fields.map((f) => driver.state(f)));
    const flagged = await this.until(async () => (await states()).some((s) => s.invalid));
    const shown = !!summary && (await driver.state(summary)).visible;
    if (!flagged) return this.add('a11y.error.text', shown ? 'uncertain' : 'fail', shown ? 'An error is shown, but no field is marked invalid.' : 'The form was refused or sent without marking any field as wrong.', submit, { expected: 'aria-invalid on the fields in error' });
    const led = await this.until(async () => (await states()).some((s) => s.invalid && s.hasFocus) || (!!summary && (await driver.state(summary)).containsFocus));
    if (led) this.add(rule, 'pass', 'After the error, the focus is on a field in error or on the summary.', (await driver.active()) ?? submit);
    else if (shown) this.add(rule, 'uncertain', 'The focus stays where it was and an error summary is shown. Check with a screen reader that it is announced.', submit);
    else this.add(rule, 'fail', 'After the error, nothing leads a keyboard or screen-reader user to it.', submit);
    await this.ask('observe');
    this.report.results.push(...(await driver.scan()).results.filter((r) => r.checkId === 'a11y.error.text'));
  }
}

/** The same cycle, wherever it starts. */
export function sameRing(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  if (!a.length) return true;
  return a.some((_, shift) => a.every((v, i) => a[(i + shift) % a.length] === b[i] && v !== undefined));
}
