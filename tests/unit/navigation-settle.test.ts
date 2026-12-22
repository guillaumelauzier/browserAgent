import { describe, expect, it } from 'vitest';
import { clickThenRead } from '../../src/agent/deterministic/clickThenRead';
import { navigationSignalOf, settleNavigation } from '../../src/agent/orchestrator/navigationSettle';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, TabInfo } from '../../src/shared/types/results';

const A = 'https://a.example.test/';
const B = 'https://a.example.test/b';
const tab = (url: string, title: string, status: TabInfo['status'] = 'complete'): TabInfo => ({ id: 7, windowId: 1, url, title, active: true, status, agentControlled: false });

/** A tab that goes through the given records, one per read, staying on the last. */
function scripted(records: (TabInfo | undefined)[]) {
  let i = 0;
  let clock = 0;
  return {
    getTab: async () => records[Math.min(i++, records.length - 1)],
    sleep: async (ms: number) => void (clock += ms),
    now: () => clock,
    reads: () => i,
  };
}

const click: BrowserAction = { type: 'click', target: { ref: 'e1' } };
const res = (evidence: string[], success = true): ActionResult => ({ success, action: click, verification: { status: 'verified', evidence }, timestamp: 0, durationMs: 1 });

describe('navigationSignalOf', () => {
  it('reads the evidence of a page-changing action', () => {
    expect(navigationSignalOf(click, res(['page started navigating']))).toBe('document');
    expect(navigationSignalOf(click, res([`page navigated to ${B}`]))).toBe('document');
    expect(navigationSignalOf(click, res([`URL changed to ${B}`, 'document title changed']))).toBe('address');
    expect(navigationSignalOf(click, res(['target state changed']))).toBeUndefined();
    expect(navigationSignalOf(click, res(['page started navigating'], false))).toBeUndefined();
    // An embedded frame's navigation does not change the tab's page.
    expect(navigationSignalOf(click, res([`the embedded frame navigated to ${B}`]))).toBeUndefined();
    expect(navigationSignalOf({ type: 'inspectPage' }, res(['page started navigating']))).toBeUndefined();
  });
});

describe('settleNavigation', () => {
  it('waits through the stale record and the load for the new document', async () => {
    const s = scripted([tab(A, 'Start'), tab(A, 'Start'), tab(A, 'Start', 'loading'), tab(B, 'Start', 'loading'), tab(B, 'B page')]);
    const out = await settleNavigation(s, 7, { url: A, title: 'Start' }, 'document');
    expect(out).toMatchObject({ kind: 'committed', tab: { url: B, title: 'B page' } });
    expect(s.reads()).toBe(5);
  });

  it('a new address with the old title is not yet the new page (until the grace period passes)', async () => {
    const s = scripted([tab(B, 'Start')]);
    const out = await settleNavigation(s, 7, { url: A, title: 'Start' }, 'document', { graceMs: 500, pollMs: 100 });
    expect(out.kind).toBe('committed');
    expect(out.waitedMs).toBeGreaterThanOrEqual(500);
  });

  it('a new address and title commit at once, even if the load fell between two reads', async () => {
    const s = scripted([tab(B, 'B page')]);
    expect(await settleNavigation(s, 7, { url: A, title: 'Start' }, 'document')).toMatchObject({ kind: 'committed', waitedMs: 0 });
  });

  it('a reload (same address) is settled once its load was seen', async () => {
    const s = scripted([tab(A, 'Start', 'loading'), tab(A, 'Start')]);
    expect((await settleNavigation(s, 7, { url: A, title: 'Start' }, 'document')).kind).toBe('committed');
  });

  it('a navigation the browser never starts ends after the grace period with the same page', async () => {
    const s = scripted([tab(A, 'Start')]);
    const out = await settleNavigation(s, 7, { url: A, title: 'Start' }, 'document', { graceMs: 1000, pollMs: 100 });
    expect(out).toMatchObject({ kind: 'none', tab: { url: A } });
    expect(out.waitedMs).toBe(1000);
  });

  it('a load that never finishes times out, still loading', async () => {
    const s = scripted([tab(A, 'Start', 'loading')]);
    const out = await settleNavigation(s, 7, { url: A }, 'document', { timeoutMs: 2000, pollMs: 100 });
    expect(out).toMatchObject({ kind: 'timeout', tab: { status: 'loading' }, waitedMs: 2000 });
  });

  it('an in-page address change (history API) is settled without a load', async () => {
    const s = scripted([tab(A, 'Start'), tab(B, 'B view')]);
    expect(await settleNavigation(s, 7, { url: A }, 'address')).toMatchObject({ kind: 'spa', tab: { url: B } });
  });

  it('a closed tab ends the wait', async () => {
    const s = scripted([tab(A, 'Start', 'loading'), undefined]);
    expect((await settleNavigation(s, 7, { url: A }, 'document')).kind).toBe('closed');
  });
});

describe('clickThenRead', () => {
  it.each([
    ['Click the Contact link and report the resulting webpage title.', 'Contact', 'Report the resulting webpage title'],
    ['Click the "Pricing" link, then tell me the new page\'s title and URL', 'Pricing', "Tell me the new page's title and URL"],
    ['Press the Continue button and report the title of the resulting page', 'Continue', 'Report the title of the resulting page'],
    ['click on the About link and what is the resulting page address?', 'About', 'What is the resulting page address?'],
  ])('%s', (instruction, name, read) => {
    expect(clickThenRead(instruction)).toMatchObject({ click: { name, times: 1 }, read });
  });

  it.each([
    'Click the Contact link',
    'Click the Contact link twice and report the resulting page title',
    'Click the Contact link and report the resulting page title, then click Back home',
    'Click the Contact link and summarise the resulting page',
    'Click the Contact link and report the phone number',
    'Follow the Contact link, then report the resulting webpage title',
  ])('not compiled: %s', (instruction) => {
    expect(clickThenRead(instruction)).toBeUndefined();
  });
});
