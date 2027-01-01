import { expect, FIXTURE, test } from './fixtures';
import type { PageSnapshot } from '../../src/shared/types/results';
import type { ElementTarget } from '../../src/shared/types/actions';
import { evaluate } from '../../src/qa/journeys/checks';

/**
 * #371: two kinds of page the second set of test sites showed the extension could not use. Real Chromium only: jsdom
 * has no form named properties on `children` and does no layout.
 */
const PAGE = `<!doctype html><html lang="en"><title>Hidden controls</title><style>
  label{display:inline-block;padding:8px;border:1px solid #333;position:relative}
  .clear{position:absolute;inset:0;width:100%;height:100%;opacity:0}
  .none{display:none}
</style><body>
<form id="tickets">
  <label>Adults <select name="adults"><option>1</option><option>2</option></select></label>
  <label>Children <select name="children"><option>0</option><option>1</option></select></label>
  <label>Date <select id="date"><option>Monday</option><option>Tuesday</option></select></label>
  <button type="button" onclick="document.title='searched'">Search trains</button>
</form>
<fieldset><legend>Time</legend>
  <label><input class="clear" type="radio" name="time" value="9"><span>09:00</span></label>
  <label><input class="clear" type="radio" name="time" value="10"><span>10:00</span></label>
  <label><input class="clear" type="radio" name="time" value="11" disabled><span>11:00</span></label>
</fieldset>
<input class="none" type="checkbox" id="news"><label for="news">Newsletter</label>
<input class="none" type="checkbox" id="gone"><label for="gone" class="none">Unseen terms</label>
<span style="position:relative;display:inline-block;width:20px;height:20px"><input class="clear" type="checkbox" id="bare" aria-label="Unlabelled trap"></span>
<div style="opacity:0"><label><input type="checkbox" id="faded">Faded offer</label></div>
<span style="position:relative;display:inline-block;width:90px;height:20px"><button class="clear" id="trap">Transparent button</button></span>
<div style="height:40px"></div>
<div style="position:relative"><input class="none" type="checkbox" id="covered"><label for="covered">Covered choice</label><div style="position:absolute;inset:0;background:#ddd">Notice</div></div>
<fieldset><legend>Venue</legend>
  <label><input type="radio" name="venue" value="hall"><strong>Assembly Hall</strong><small style="display:block">Step-free access</small></label>
</fieldset>
</body></html>`;

test.describe('controls a page hides from a simple reader', () => {
  test.beforeEach(async ({ context }) => {
    await context.route(`${FIXTURE}/hidden-controls.html`, (route) => route.fulfill({ body: PAGE, contentType: 'text/html; charset=utf-8' }));
  });

  test('a form with a field named "children" is read and filled in', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/hidden-controls.html');
    const snap = await exec({ type: 'snapshot', tabId });
    const names = (snap.result as PageSnapshot).elements.map((e) => e.name);
    for (const name of ['Adults', 'Children', 'Date', 'Search trains']) expect(names).toContain(name);
    expect((await exec({ type: 'select', tabId, target: { label: 'Date' }, value: 'Tuesday' })).success).toBe(true);
    expect((await exec({ type: 'click', tabId, target: { role: 'button', name: 'Search trains' } })).success).toBe(true);
    expect(await page.locator('#date').inputValue()).toBe('Tuesday');
    expect(await page.title()).toBe('searched');
  });

  test('QA readback distinguishes an enabled radio from a disabled one and from missing evidence', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/hidden-controls.html');
    const read = async () => {
      const result = await exec({ type: 'snapshot', tabId });
      expect(result.success).toBe(true);
      return result.result as PageSnapshot;
    };
    const check = { kind: 'element' as const, target: { role: 'radio', name: '10:00' }, disabled: true };
    const initial = await read();
    expect(evaluate([check], { snapshot: initial })).toMatchObject({ state: 'unmet', actual: expect.stringContaining('enabled') });
    const incomplete = { ...initial, elements: initial.elements.map((el) => {
      if (el.role !== 'radio' || el.name !== '10:00') return el;
      const copy = { ...el };
      delete copy.disabled;
      return copy;
    }) };
    expect(evaluate([check], { snapshot: incomplete }).state).toBe('unknown');
    await page.locator('input[value="10"]').evaluate((el) => { (el as HTMLInputElement).disabled = true; });
    expect(evaluate([check], { snapshot: await read() }).state).toBe('met');
    await page.reload();
    expect(evaluate([check], { snapshot: await read() }).state).toBe('unmet');
  });

  test('a radio button or checkbox drawn by its label can be used; what nobody can see still cannot', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/hidden-controls.html');
    const listed = ((await exec({ type: 'snapshot', tabId })).result as PageSnapshot).elements;
    expect(listed.find((e) => e.role === 'radio' && e.name === '10:00')).toMatchObject({ visible: true, checked: false, disabled: false });
    expect(listed.find((e) => e.role === 'radio' && e.name === '11:00')).toMatchObject({ visible: true, disabled: true });
    const news = listed.find((e) => e.role === 'checkbox' && e.name === 'Newsletter')!;
    expect(news.box.width).toBeGreaterThan(0);
    for (const name of ['Unseen terms', 'Unlabelled trap', 'Faded offer', 'Transparent button']) expect(listed.map((e) => e.name)).not.toContain(name);

    expect((await exec({ type: 'click', tabId, target: { role: 'radio', name: '10:00' } })).success).toBe(true);
    expect(await page.locator('input[value="10"]').isChecked()).toBe(true);
    expect((await exec({ type: 'click', tabId, target: { name: '09:00' } })).success).toBe(true);
    expect(await page.locator('input[value="9"]').isChecked()).toBe(true);
    expect((await exec({ type: 'check', tabId, target: { label: 'Newsletter' }, checked: true })).success).toBe(true);
    expect(await page.locator('#news').isChecked()).toBe(true);

    const refused = async (target: ElementTarget, code: string) => {
      const r = await exec({ type: 'click', tabId, target });
      expect(r.success, JSON.stringify(target)).toBe(false);
      expect(r.error?.code, JSON.stringify(target)).toBe(code);
    };
    await refused({ role: 'radio', name: '11:00' }, 'TARGET_NOT_INTERACTABLE');
    for (const id of ['gone', 'bare', 'faded', 'trap']) await refused({ selector: `#${id}` }, 'TARGET_NOT_INTERACTABLE');
    await refused({ selector: '#covered' }, 'TARGET_OCCLUDED');
    for (const id of ['gone', 'bare', 'faded', 'covered']) expect(await page.locator(`#${id}`).isChecked(), id).toBe(false);
  });

  test('a radio with a structured label uses Chromium’s full name for snapshots and exact actions', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/hidden-controls.html');
    const name = 'Assembly Hall Step-free access';
    const radio = page.getByRole('radio', { name, exact: true });
    await expect(radio).toBeVisible();
    const snapshot = (await exec({ type: 'snapshot', tabId })).result as PageSnapshot;
    expect(snapshot.elements.find((element) => element.role === 'radio' && element.name === name)).toMatchObject({ checked: false });
    expect((await exec({ type: 'click', tabId, target: { role: 'radio', name, exact: true } })).success).toBe(true);
    await expect(radio).toBeChecked();
  });

  test('Chromium names drive exact actions across hidden text, referenced labels and asynchronous replacement', async ({ context, exec, openFixture }) => {
    const path = '/native-names.html';
    await context.route(`${FIXTURE}${path}`, (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <style>.detail{display:block}.hidden{display:none}.transparent{opacity:0;width:20px;height:20px}.tag::before{content:'New '}</style>
      <label for="seat"><strong>Week</strong><em>day</em><small class="detail">Balcony</small><span class="hidden">Unavailable</span><span aria-hidden="true">icon</span></label>
      <input id="seat" type="radio" name="seat">
      <label for="guest"><span class="tag">guest</span><wbr><img alt="ticket"></label><input id="guest" type="checkbox">
      <span id="caption" hidden>Contact<br>email</span><input id="email" aria-labelledby="caption" autocomplete="off">
      <button id="queue"><span>Check</span><small class="detail">availability</small><strong class="hidden">old</strong></button>
      <section id="options"><label for="late">Late <em>slot</em></label><input id="late" type="radio" name="slot" disabled></section>
      <input id="gone" hidden type="checkbox" aria-label="Hidden option">
      <script>
        document.getElementById('queue').onclick = () => setTimeout(() => {
          document.getElementById('options').innerHTML = '<label for="late">Late <em>slot</em></label><input id="late" type="radio" name="slot" data-ready>';
        }, 120);
      </script>` }));
    const { page, tabId } = await openFixture(path);
    const session = await context.newCDPSession(page);
    const { root } = await session.send('DOM.getDocument');
    const oracleName = async (id: string) => {
      const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${id}` });
      const { node } = await session.send('DOM.describeNode', { nodeId });
      const { nodes } = await session.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
      return String(nodes.find((ax) => ax.backendDOMNodeId === node.backendNodeId)?.name?.value ?? '').replace(/\s+/g, ' ').trim();
    };
    const snapshot = async () => {
      const action = await exec({ type: 'snapshot', tabId });
      expect(action.success).toBe(true);
      return (action.result as PageSnapshot).elements;
    };
    const names = new Map<string, string>();
    const initial = await snapshot();
    for (const [id, name, role] of [
      ['seat', 'Weekday Balcony', 'radio'], ['guest', 'New guest ticket', 'checkbox'],
      ['email', 'Contact email', 'textbox'], ['queue', 'Check availability', 'button'], ['late', 'Late slot', 'radio'],
    ]) {
      const browserName = await oracleName(id!);
      expect(browserName).toBe(name);
      expect(initial.find((control) => control.role === role && control.name === browserName)).toBeDefined();
      names.set(id!, browserName);
    }
    expect(initial.some((control) => control.name === 'Hidden option')).toBe(false);
    expect((await exec({ type: 'click', tabId, target: { role: 'radio', name: names.get('seat'), exact: true } })).success).toBe(true);
    await expect(page.locator('#seat')).toBeChecked();
    expect((await exec({ type: 'check', tabId, target: { role: 'checkbox', name: names.get('guest'), exact: true }, checked: true })).success).toBe(true);
    await expect(page.locator('#guest')).toBeChecked();
    expect((await exec({ type: 'type', tabId, target: { role: 'textbox', name: names.get('email'), exact: true }, text: 'reviewer@example.test' })).success).toBe(true);
    await expect(page.locator('#email')).toHaveValue('reviewer@example.test');
    const old = initial.find((control) => control.name === 'Late slot')!;
    expect(old.disabled).toBe(true);
    const refused = await exec({ type: 'click', tabId, target: { role: 'radio', name: names.get('late'), exact: true } });
    expect(refused.error?.code).toBe('TARGET_NOT_INTERACTABLE');
    expect((await exec({ type: 'click', tabId, target: { role: 'button', name: names.get('queue'), exact: true } })).success).toBe(true);
    expect((await exec({ type: 'waitFor', tabId, condition: { kind: 'selector', selector: '#late[data-ready]' } })).success).toBe(true);
    expect((await exec({ type: 'click', tabId, target: { ref: old.ref, noRebind: true } })).error?.code).toBe('STALE_REF');
    expect((await snapshot()).find((control) => control.name === 'Late slot')).toMatchObject({ disabled: false, name: await oracleName('late') });
    expect((await exec({ type: 'click', tabId, target: { role: 'radio', name: names.get('late'), exact: true } })).success).toBe(true);
    await expect(page.locator('#late')).toBeChecked();
    await expect(page.locator('#gone')).not.toBeChecked();
  });

  test('native and inherited disabled states agree with actionability and checked readback', async ({ context, exec, openFixture }) => {
    const path = '/native-disabled-state.html';
    await context.route(`${FIXTURE}${path}`, (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <fieldset disabled style="padding:16px">
        <div><legend><input id="nested-legend" aria-label="Nested legend field"></legend></div>
        <legend><input id="first-legend" aria-label="First direct legend field"></legend>
        <legend><input id="second-legend" aria-label="Second direct legend field"></legend>
        <a id="fieldset-info" href="#details">Fieldset information</a>
      </fieldset>
      <div aria-disabled="true"><button>Temporarily unavailable</button><button aria-disabled="false" onclick="document.title='override clicked'">Available override</button></div>
      <div aria-disabled="true"><input id="aria-check" type="checkbox"></div><label id="aria-label" for="aria-check">Unavailable filter</label>
      <label><input id="reverts" type="checkbox" onchange="queueMicrotask(() => { this.checked = false; })">Reverting choice</label>
      <label><input id="replaced" type="checkbox" onchange="queueMicrotask(() => { this.replaceWith(this.cloneNode()); })">Re-rendered choice</label>
      <div id="details">Explanation</div>` }));
    const { page, tabId } = await openFixture(path);
    const initial = await exec({ type: 'snapshot', tabId });
    expect(initial.success).toBe(true);
    const byName = (name: string) => (initial.result as PageSnapshot).elements.find((el) => el.name === name);
    for (const [name, disabled] of [
      ['Nested legend field', true], ['First direct legend field', false], ['Second direct legend field', true],
      ['Fieldset information', false], ['Temporarily unavailable', true], ['Available override', false],
    ] as const) expect(byName(name), name).toMatchObject({ disabled });
    for (const target of [
      { role: 'button', name: 'Temporarily unavailable', exact: true }, { selector: '#aria-label' },
    ]) expect((await exec({ type: 'click', tabId, target })).error?.code).toBe('TARGET_NOT_INTERACTABLE');
    await expect(page.locator('#aria-check')).not.toBeChecked();
    expect((await exec({ type: 'click', tabId, target: { role: 'link', name: 'Fieldset information', exact: true } })).success).toBe(true);
    await expect(page).toHaveURL(/#details$/);
    expect((await exec({ type: 'click', tabId, target: { role: 'button', name: 'Available override', exact: true } })).success).toBe(true);
    await expect(page).toHaveTitle('override clicked');
    const reverted = await exec({ type: 'check', tabId, target: { role: 'checkbox', name: 'Reverting choice', exact: true }, checked: true });
    expect(reverted).toMatchObject({ success: true, verification: { status: 'failed' }, result: { checked: false, clicked: true } });
    const replaced = await exec({ type: 'check', tabId, target: { role: 'checkbox', name: 'Re-rendered choice', exact: true }, checked: true });
    expect(replaced).toMatchObject({ success: true, verification: { status: 'no_observable_change' }, result: { clicked: true } });
  });
});
