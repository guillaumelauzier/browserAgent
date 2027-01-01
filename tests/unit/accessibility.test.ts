import { beforeEach, describe, expect, it } from 'vitest';
import { accessibleName, getRole } from '../../src/browser/dom/accessibility';

const $ = (sel: string) => document.querySelector(sel)!;

beforeEach(() => {
  document.body.innerHTML = `
    <button id="b1">  Save   changes </button>
    <button id="b2" aria-label="Close dialog">×</button>
    <a id="a1" href="/contact"><img alt="Contact"> us</a>
    <a id="a2">no href</a>
    <label for="email">Email address</label><input id="email" type="email">
    <label>Phone <input id="phone" type="tel" placeholder="555"></label>
    <input id="search" type="search" placeholder="Search site">
    <input id="sub" type="submit" value="Send it">
    <span id="lbl">Company</span><input id="co" aria-labelledby="lbl">
    <div id="cb" role="checkbox" aria-checked="true">Remember me</div>
    <div id="ce" contenteditable="true"></div>
    <select id="sel"><option>One</option></select>
    <h2 id="h">Heading</h2>`;
});

describe('getRole', () => {
  it.each([
    ['#b1', 'button'],
    ['#a1', 'link'],
    ['#a2', 'generic'],
    ['#email', 'textbox'],
    ['#search', 'searchbox'],
    ['#sub', 'button'],
    ['#cb', 'checkbox'],
    ['#ce', 'textbox'],
    ['#sel', 'combobox'],
    ['#h', 'heading'],
  ])('%s is %s', (sel, role) => expect(getRole($(sel))).toBe(role));
});

describe('accessibleName', () => {
  it.each([
    ['#b1', 'Save changes'],
    ['#b2', 'Close dialog'],
    ['#a1', 'Contact us'],
    ['#email', 'Email address'],
    ['#phone', 'Phone'],
    ['#search', 'Search site'],
    ['#sub', 'Send it'],
    ['#co', 'Company'],
    ['#cb', 'Remember me'],
  ])('%s is "%s"', (sel, name) => expect(accessibleName($(sel))).toBe(name));

  it('keeps rendered line breaks in explicit and wrapping native labels', () => {
    document.body.innerHTML = `
      <label><input id="wrapped" type="radio"><strong>Evening</strong><small style="display:block">Indoors</small>available</label>
      <label for="explicit">Morning<br>Outdoors</label><input id="explicit" type="radio">
      <label><input id="inline" type="radio"><span>Week</span><strong>day</strong></label>`;
    expect(accessibleName($('#wrapped'))).toBe('Evening Indoors available');
    expect(accessibleName($('#explicit'))).toBe('Morning Outdoors');
    expect(accessibleName($('#inline'))).toBe('Weekday');
  });
});
