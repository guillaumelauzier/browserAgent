import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compose, contrastRatio, isLargeText, meets, parseColor, showRatio, type Rgba } from '@/qa/a11y/contrast';
import { RULES } from '@/qa/a11y/criteria';
import { createPageApi } from '@/qa/a11y/page';
import { spaced, type Box } from '@/qa/a11y/targetSize';
import type { A11yResult, PageScan, ScanOptions } from '@/qa/a11y/types';

const c = (css: string): Rgba => parseColor(css)!;
const WHITE = c('rgb(255, 255, 255)');

function scan(html: string, options: Partial<ScanOptions> = {}): PageScan {
  document.body.innerHTML = html;
  const s = createPageApi(document).scan({ frames: [], ...options });
  if ('moved' in s) throw new Error('moved');
  return s;
}
const of = (s: PageScan, rule: string, outcome?: string): A11yResult[] => s.results.filter((r) => r.checkId === rule && (!outcome || r.outcome === outcome));
const where = (rs: A11yResult[]) => rs.flatMap((r) => r.elements ?? []).map((e) => e.selector);

afterEach(() => {
  document.title = '';
  document.body.innerHTML = '';
  document.body.removeAttribute('style');
});

it('checks the document title and the accessible name of exposed dialogs', () => {
  const html = '<dialog open id="request"><p>Review the request</p></dialog><div role="dialog" id="hidden" hidden></div>';
  expect(where(of(scan(html), 'a11y.title.page', 'fail'))).toEqual(['html']);
  expect(where(of(scan(html), 'a11y.name.dialog', 'fail'))).toEqual(['#request']);
  document.title = 'Request review';
  const named = scan('<h2 id="heading">Request review</h2><dialog open aria-labelledby="heading"><p>Review the request</p></dialog>');
  expect(of(named, 'a11y.title.page', 'pass')).toHaveLength(1);
  expect(of(named, 'a11y.name.dialog', 'pass')).toHaveLength(1);
});

describe('contrast arithmetic', () => {
  it('compares the exact ratio: 4.499 fails and is not shown as 4.5', () => {
    expect(meets(4.499, 4.5)).toBe(false);
    expect(meets(4.5, 4.5)).toBe(true);
    expect(showRatio(4.499)).toBe('4.49:1');
    expect(contrastRatio(c('rgb(119, 119, 119)'), WHITE)).toBeCloseTo(4.478, 2); // #777, the classic near miss
    expect(contrastRatio(c('rgb(118, 118, 118)'), WHITE)).toBeGreaterThan(4.5);
    expect(contrastRatio(c('rgb(0, 0, 0)'), WHITE)).toBeCloseTo(21, 10);
  });

  it('composites alpha and group opacity', () => {
    const { fg, bg } = compose([{ background: c('rgb(0, 0, 0)'), opacity: 1 }], c('rgba(255, 255, 255, 0.5)'), WHITE);
    expect([fg.r, bg.r]).toEqual([127.5, 0]);
    // A black box with white text at 50% over white: the box turns grey and the text stays white.
    const faded = compose([{ background: c('rgb(0, 0, 0)'), opacity: 0.5 }], WHITE, WHITE);
    expect([faded.fg.r, faded.bg.r]).toEqual([255, 127.5]);
    // Nested groups multiply.
    expect(compose([{ background: c('transparent'), opacity: 0.5 }, { background: c('transparent'), opacity: 0.5 }], c('rgb(0, 0, 0)'), WHITE).fg.r).toBe(191.25);
  });

  it('large text starts at 24px, or 14pt bold', () => {
    expect([isLargeText(24, 400), isLargeText(23.99, 400), isLargeText(18.6667, 700), isLargeText(18.66, 700), isLargeText(18.6667, 600)]).toEqual([true, false, true, false, false]);
  });

  it('refuses colours it cannot convert', () => {
    expect(parseColor('oklch(0.5 0.2 100)')).toBeUndefined();
    expect(parseColor('color(display-p3 1 0 0)')).toBeUndefined();
    expect(parseColor('color(srgb 1 0.5 0 / 0.5)')).toEqual({ r: 255, g: 127.5, b: 0, a: 0.5 });
  });
});

describe('target spacing', () => {
  const box = (left: number, top: number, w: number, h = w): Box => ({ left, top, right: left + w, bottom: top + h });
  it('a small target needs a free 24px circle', () => {
    expect(spaced(box(0, 0, 16), [box(24, 0, 16)])).toBe(true); // centres exactly 24 apart
    expect(spaced(box(0, 0, 16), [box(23.9, 0, 16)])).toBe(false);
    expect(spaced(box(0, 0, 16), [box(20, -10, 100)])).toBe(true); // a large neighbour 12px from the centre
    expect(spaced(box(0, 0, 16), [box(19.9, -10, 100)])).toBe(false);
  });
});

describe('names, roles and labels', () => {
  it('finds nameless controls, and accepts names from content, hidden text and alternatives', () => {
    const s = scan(`<main><h1>x</h1><button id="none"></button><button id="hidden"><span style="display:none">Close</span></button>
      <button id="aria"><span aria-label="Close"></span></button><a href="/x" id="img"><img alt="Home"></a><button id="svg"><svg><title>Menu</title></svg></button>
      <button id="silent"><svg aria-hidden="true"><title>Menu</title></svg></button><div role="button" tabindex="0" id="div"></div></main>`);
    expect(where(of(s, 'a11y.name.control', 'fail'))).toEqual(['#none', '#hidden', '#silent', '#div']);
    expect(of(s, 'a11y.name.control')[0]!.criterion).toBe('WCAG 2.2 SC 4.1.2');
    // No pass is claimed for a rule that failed somewhere.
    expect(of(s, 'a11y.name.control', 'pass')).toEqual([]);
  });

  it('a field needs a linked label; a placeholder alone is a doubt, a label that names something else a failure', () => {
    const s = scan(`<main><h1>x</h1><span>Mail</span><input id="loose"><input id="ph" placeholder="Mail"><label for="ok">Mail</label><input id="ok">
      <label>Wrapped <input id="wrap"></label><label for="gone" id="orphan">Phone</label><label for="mis">Name</label><input id="mis" aria-label="City">
      <label for="part">First name</label><input id="part" aria-label="Name"><label for="more">Mail</label><input id="more" aria-label="Mail (required)"></main>`);
    expect(where(of(s, 'a11y.label.field', 'fail'))).toEqual(['#loose']);
    expect(where(of(s, 'a11y.label.field', 'uncertain'))).toEqual(['#ph']);
    expect(where(of(s, 'a11y.label.association', 'fail'))).toEqual(['#orphan']);
    expect(where(of(s, 'a11y.label.in-name', 'fail'))).toEqual(['#mis']);
    expect(where(of(s, 'a11y.label.in-name', 'uncertain'))).toEqual(['#part']);
  });

  it('never repeats what someone typed', () => {
    document.body.innerHTML = '<main><h1>x</h1><input id="a"><textarea id="b"></textarea><div contenteditable="true" id="c">private words</div></main>';
    (document.getElementById('a') as HTMLInputElement).value = 'private words';
    (document.getElementById('b') as HTMLTextAreaElement).value = 'private words';
    const s = createPageApi(document).scan({ frames: [] });
    expect(JSON.stringify(s)).not.toContain('private words');
  });

  it('errors need text linked to the field', () => {
    const s = scan(`<main><h1>x</h1><div><label for="a">A</label><input id="a" aria-invalid="true" aria-describedby="e"><p id="e">Too short</p></div>
      <div><label for="b">B</label><input id="b" aria-invalid="true"></div><div><label for="c">C</label><input id="c" aria-invalid="true"> Too long</div>
      <div><label for="d">D</label><input id="d" aria-invalid="true" aria-describedby="none"></div></main>`);
    expect(where(of(s, 'a11y.error.text', 'fail'))).toEqual(['#b', '#d']);
    expect(where(of(s, 'a11y.error.text', 'uncertain'))).toEqual(['#c']);
  });

  it('custom controls need a state and a way in; items of a composite do not need their own Tab stop', () => {
    const s = scan(`<main><h1>x</h1><div role="checkbox" tabindex="0" id="stateless">Water</div><div role="button" id="mouse">Save</div>
      <div role="menu"><div role="menuitem" id="item">Copy</div></div><div onclick="void 0" id="clicky">Go</div><div role="buton" tabindex="0" id="typo">Go</div>
      <div aria-hidden="true"><a href="/x" id="ghost">Ghost</a><button tabindex="-1">Not a stop</button></div><button tabindex="-1" id="skipped">Extra</button></main>`);
    expect(where(of(s, 'a11y.role.control', 'fail'))).toEqual(['#stateless']);
    expect(where(of(s, 'a11y.role.control', 'uncertain'))).toEqual(expect.arrayContaining(['#clicky', '#typo']));
    expect(where(of(s, 'a11y.keyboard.reachable', 'fail'))).toEqual(['#mouse']);
    expect(where(of(s, 'a11y.keyboard.reachable', 'uncertain'))).toEqual(['#skipped']);
    expect(where(of(s, 'a11y.role.hidden-focus', 'fail'))).toEqual(['#ghost']);
  });
});

describe('lists that do not take the focus themselves', () => {
  it('are fine when a combobox or an option has it, and a failure otherwise', () => {
    const s = scan(`<main><h1>x</h1><button role="combobox" aria-expanded="true" aria-controls="owned" aria-label="A">x</button><div role="listbox" id="owned" aria-label="A"><div role="option">1</div></div>
      <div role="listbox" id="roving" aria-label="B"><div role="option" tabindex="0">1</div></div><div role="listbox" id="dead" aria-label="C"><div role="option">1</div></div></main>`);
    expect(where(of(s, 'a11y.keyboard.reachable', 'fail'))).toEqual(['#dead']);
  });
});

describe('structure', () => {
  it('a skipped heading level is advice, never a failure', () => {
    const s = scan('<main><h1>A</h1><h3 id="skip">B</h3><h2>C</h2></main>');
    const [r] = of(s, 'a11y.heading.order');
    expect(r).toMatchObject({ outcome: 'uncertain', advice: true });
    expect(where([r!])).toEqual(['#skip']);
    expect(of(s, 'a11y.heading.order')).toHaveLength(1); // no pass next to the advice
  });

  it('checks the way past repeated blocks and says when one page cannot tell', () => {
    expect(where(of(scan('<a href="#gone" id="s">Skip to content</a><main>x</main>'), 'a11y.landmark.bypass', 'fail'))).toEqual(['#s']);
    expect(of(scan('<a href="#m">Skip to content</a><div id="m">x</div>'), 'a11y.landmark.bypass')[0]!.outcome).toBe('pass');
    expect(of(scan('<p>x</p>'), 'a11y.landmark.bypass')[0]!.outcome).toBe('uncertain');
  });

  it('images: missing alternatives fail, decorative ones pass, file names are a doubt', () => {
    const s = scan('<main><h1>x</h1><img id="none"><img alt="" id="deco"><img role="presentation" id="pres"><img alt="IMG_1.jpg" id="file"><div role="img" id="role"></div><input type="image" id="btn"><svg id="svg"></svg><canvas id="c"></canvas></main>');
    expect(where(of(s, 'a11y.image.alternative', 'fail'))).toEqual(['#none', '#role', '#btn']);
    expect(where(of(s, 'a11y.image.alternative', 'uncertain'))).toEqual(['#file', '#svg']);
    expect(of(s, 'a11y.coverage.canvas')[0]!.outcome).toBe('untested');
  });

  it('every rule that runs names its criterion, and what found nothing is listed as not applicable', () => {
    const s = scan('<p>x</p>');
    expect(s.notApplicable).toEqual(expect.arrayContaining(['a11y.image.alternative', 'a11y.label.field']));
    for (const [id, r] of Object.entries(RULES)) if (!id.startsWith('a11y.coverage')) expect(r.sc, id).toMatch(/^\d\.\d\.\d+$/);
  });
});

describe('contrast on the page', () => {
  beforeEach(() => {
    document.body.style.backgroundColor = 'rgb(255, 255, 255)';
  });
  const text = (s: PageScan, outcome: string) => where(of(s, 'a11y.contrast.text', outcome));

  it('applies thresholds and exceptions; images behind text are a doubt', () => {
    const s = scan(`<main><h1>x</h1><p id="near" style="color:#777">a</p><p id="ok" style="color:#767676">a</p><p id="big" style="color:#949494;font-size:24px">a</p>
      <button disabled style="color:#ddd">a</button><p id="image" style="background-image:url(x.png);color:#ddd">a</p><p class="site-logo" id="brand" style="color:#ccc">Acme</p><p id="declared" style="color:#ccc">Acme</p>
      <p id="zero" style="opacity:0;color:#eee">a</p><p id="odd" style="color:oklch(0.9 0 0)">a</p></main>`, { exceptions: { logo: ['#declared'] } });
    expect(text(s, 'fail')).toEqual(['#near']);
    expect(of(s, 'a11y.contrast.text', 'fail')[0]).toMatchObject({ expected: 'at least 4.5:1', actual: '4.47:1', criterion: 'WCAG 2.2 SC 1.4.3' });
    expect(text(s, 'uncertain')).toEqual(expect.arrayContaining(['#image', '#brand', '#declared']));
    expect(text(s, 'uncertain')).not.toContain('#ok');
  });
});

describe('focus order from the markup', () => {
  const order = (html: string) => scan(html).focus.stops.map((s) => s.selector);
  it('positive tabindex first, then page order; disabled, hidden and inert are out', () => {
    expect(order(`<button id="a">a</button><button id="b" tabindex="2">b</button><button id="c" tabindex="1">c</button><button disabled>d</button><button tabindex="-1">e</button>
      <div hidden><button>f</button></div><div inert><button>g</button></div><input type="hidden"><a>no href</a><a href="/x" id="h">h</a><button aria-disabled="true" id="i">i</button>
      <fieldset disabled><legend><button id="j">j</button></legend><button>k</button></fieldset>`)).toEqual(['#c', '#b', '#a', '#h', '#i', '#j']);
  });
  it('a radio group is one stop: the choice, or the first', () => {
    expect(order('<input type="radio" name="x" id="a"><input type="radio" name="x" id="b" checked><form><input type="radio" name="x" id="c"><input type="radio" name="x" id="d"></form>')).toEqual(['#b', '#c']);
  });
  it('goes through open shadow roots and slots in the order they are drawn', () => {
    document.body.innerHTML = '<button id="z">z</button><div id="host"><button id="light">l</button></div><button id="end" tabindex="1">e</button>';
    document.getElementById('host')!.attachShadow({ mode: 'open' }).innerHTML = '<button id="in2">2</button><slot></slot><button id="in1" tabindex="5">1</button>';
    const s = createPageApi(document).scan({ frames: [] }) as PageScan;
    // The positive tabindex counts inside its own tree only.
    expect(s.focus.stops.map((x) => x.selector)).toEqual(['#end', '#z', '#host >>> #in1', '#host >>> #in2', '#light']);
  });
  it('says that containment by script needs real keys', () => {
    expect(scan('<div role="dialog" aria-modal="true" aria-label="x"><button>a</button></div>').focus.caveats.join()).toMatch(/real key presses/);
  });
});
