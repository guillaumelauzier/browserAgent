/**
 * #44: the EventHub port accepts only the extension's own pages. Pure helper
 * plus a static check that the background's onConnect handler uses it and
 * disconnects anything else before attaching. Synthetic ids and URLs only.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isExtensionPageSender } from '../../src/background/portSender';

const ID = 'syntheticextensionid0000';
const ORIGIN = `chrome-extension://${ID}/`;

describe('isExtensionPageSender', () => {
  it('accepts an extension page (side panel, and an extension page in a tab)', () => {
    expect(isExtensionPageSender({ id: ID, url: `${ORIGIN}sidepanel.html` }, ID, ORIGIN)).toBe(true);
    expect(isExtensionPageSender({ id: ID, url: `${ORIGIN}sidepanel.html`, tab: { id: 1 } }, ID, ORIGIN)).toBe(true);
  });

  it('refuses a content script: tab set and a web-page URL', () => {
    expect(isExtensionPageSender({ id: ID, url: 'https://www.example.test/page', tab: { id: 7 } }, ID, ORIGIN)).toBe(false);
  });

  it('refuses another extension, even with a matching-looking URL', () => {
    expect(isExtensionPageSender({ id: 'otherextensionid0000', url: `${ORIGIN}sidepanel.html` }, ID, ORIGIN)).toBe(false);
    expect(isExtensionPageSender({ id: 'otherextensionid0000', url: 'chrome-extension://otherextensionid0000/page.html' }, ID, ORIGIN)).toBe(false);
  });

  it('refuses a sender without a URL, without an id, or no sender at all', () => {
    expect(isExtensionPageSender({ id: ID }, ID, ORIGIN)).toBe(false);
    expect(isExtensionPageSender({ url: `${ORIGIN}sidepanel.html` }, ID, ORIGIN)).toBe(false);
    expect(isExtensionPageSender(undefined, ID, ORIGIN)).toBe(false);
  });

  it('refuses when the runtime id or origin is empty (never matches everything)', () => {
    expect(isExtensionPageSender({ id: '', url: 'x' }, '', '')).toBe(false);
    expect(isExtensionPageSender({ id: ID, url: 'https://www.example.test/' }, ID, '')).toBe(false);
  });
});

describe('background onConnect uses the sender check (regression)', () => {
  const bg = readFileSync(join(__dirname, '../../extension/background/index.ts'), 'utf8');
  const start = bg.indexOf('chrome.runtime.onConnect.addListener');
  const handler = bg.slice(start, bg.indexOf('});', start));

  it('checks the sender with the extension id and origin, and disconnects before attaching', () => {
    expect(start).toBeGreaterThan(-1);
    expect(handler).toMatch(/isExtensionPageSender\(port\.sender,\s*chrome\.runtime\.id,\s*chrome\.runtime\.getURL\(''\)\)/);
    const check = handler.indexOf('isExtensionPageSender');
    expect(handler.indexOf('port.disconnect()')).toBeGreaterThan(check);
    expect(handler.indexOf('hub.attach(port)')).toBeGreaterThan(handler.indexOf('port.disconnect()'));
  });

  it('logs a refused storage.local access restriction without data', () => {
    expect(bg).toMatch(/r\.area === 'local' && !r\.restricted\)\) log\.warn\('could not restrict local storage to trusted contexts'\)/);
  });
});
