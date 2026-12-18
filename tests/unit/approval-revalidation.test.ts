import { describe, expect, it } from 'vitest';
import { staleReason } from '../../src/security/approval/revalidation';
import type { ResolvedElement } from '../../src/shared/types/results';

const el = (p: Partial<ResolvedElement> = {}): ResolvedElement => ({ ref: 'e3', role: 'button', name: 'Delete', tag: 'button', type: 'submit', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 1, height: 1 }, inForm: true, ...p });
const tab = { id: 1, url: 'https://a.test/page' };
const click = { type: 'click' as const, target: { ref: 'e3' } };
const approved = { tab, documentId: 'd1', target: el() };
const same = { tab: { ...tab, status: 'complete' as const }, documentId: 'd1', target: el() };

describe('staleReason', () => {
  it('accepts unchanged context, position/viewport changes and fragment changes', () => {
    expect(staleReason(click, approved, same)).toBeUndefined();
    expect(staleReason(click, approved, { ...same, target: el({ box: { x: 9, y: 9, width: 1, height: 1 }, inViewport: false }) })).toBeUndefined();
    expect(staleReason(click, approved, { ...same, tab: { ...same.tab, url: 'https://a.test/page#x' } })).toBeUndefined();
  });

  it('rejects navigation, loading, reload and missing tab', () => {
    expect(staleReason(click, approved, { ...same, tab: { ...same.tab, url: 'https://a.test/other' } })).toMatch(/page changed/);
    expect(staleReason(click, approved, { ...same, tab: { ...same.tab, status: 'loading' } })).toMatch(/started loading/);
    expect(staleReason(click, approved, { ...same, documentId: 'd2' })).toMatch(/reloaded/);
    expect(staleReason(click, approved, { ...same, documentId: undefined })).toMatch(/reloaded/);
    expect(staleReason(click, approved, {})).toMatch(/tab was closed/);
  });

  it('rejects a different, missing, hidden or newly disabled element', () => {
    expect(staleReason(click, approved, { ...same, target: undefined, targetError: 'gone' })).toMatch(/no longer on the page \(gone\)/);
    expect(staleReason(click, approved, { ...same, target: el({ ref: 'e4' }) })).toMatch(/different element/);
    for (const [k, v] of [['name', 'Cancel'], ['role', 'link'], ['tag', 'a'], ['href', 'https://x.test'], ['type', 'button'], ['inForm', false], ['sensitiveField', 'payment']] as const) {
      expect(staleReason(click, approved, { ...same, target: el({ [k]: v }) }), k).toMatch(new RegExp(`changed \\(${k}`));
    }
    expect(staleReason(click, approved, { ...same, target: el({ visible: false }) })).toMatch(/not visible|no longer visible/);
    expect(staleReason(click, approved, { ...same, target: el({ disabled: true }) })).toMatch(/disabled/);
  });

  it('page-independent actions only need the tab', () => {
    expect(staleReason({ type: 'navigate', url: 'https://b.test' }, { tab }, { tab: { ...tab, url: 'https://a.test/other', status: 'complete' } })).toBeUndefined();
    expect(staleReason({ type: 'navigate', url: 'https://b.test' }, { tab }, {})).toMatch(/closed/);
    expect(staleReason({ type: 'openTab', url: 'https://b.test' }, {}, {})).toBeUndefined();
    // Closing a tab is approved for the page shown.
    expect(staleReason({ type: 'closeTab' }, { tab }, { tab: { ...tab, url: 'https://a.test/other', status: 'complete' } })).toMatch(/page changed/);
  });

  it('skips the document check when the id could not be read before approval', () => {
    expect(staleReason(click, { tab, target: el() }, { ...same, documentId: 'anything' })).toBeUndefined();
  });
});
