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

  it('uses rendered name text in native labels, buttons and referenced labels', () => {
    document.body.innerHTML = `
      <label for="choice">Near<span hidden>Internal</span><em style="display:none">draft</em><span aria-hidden="true">decoration</span><wbr><span>window</span><img alt="priority"></label><input id="choice" type="radio">
      <button id="guest"><strong>Continue</strong><small style="display:block">as guest</small><span style="visibility:hidden">debug</span></button>
      <div id="visible">Street<br><small>address</small><span hidden>debug</span></div><input id="location" aria-labelledby="visible">
      <div id="private-label" hidden>Backup<br><em>address</em></div><input id="explicit" aria-labelledby="private-label">
      <span id="label-name" aria-label="Account holder">icon</span><input id="holder" aria-labelledby="label-name">
      <label for="declared">Submit booking</label><input id="declared" type="submit" value="Send">
      <label for="unrelated" hidden>Not a visible label</label><input id="unrelated" placeholder="Public address">
      <label for="nested">Year<input type="password" value="synthetic-secret"> filter</label><input id="nested">`;
    for (const [id, name] of [
      ['choice', 'Near window priority'], ['guest', 'Continue as guest'], ['location', 'Street address'],
      ['explicit', 'Backup address'], ['holder', 'Account holder'], ['declared', 'Submit booking'],
      ['unrelated', 'Public address'], ['nested', 'Year filter'],
    ]) expect(accessibleName($(`#${id}`)), id).toBe(name);
  });
});
