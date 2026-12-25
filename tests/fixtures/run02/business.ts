/**
 * RUN-02 (#373) business research expectations, written from #343, #367, #368
 * and #369 before those adapters exist. Fictional companies on reserved
 * domains; the register entries are invented.
 */

export type View = 'partners' | 'competitors';

export interface BusinessCase {
  name: string;
  /** What the company's own site says. */
  site: { url: string; legalName: string; country: string; number?: string };
  /** What the register returned: an entry, nothing, or no answer. */
  register: { legalName: string; country: string; number: string; active: boolean } | 'no_result' | 'unavailable';
  expect: { resolved: boolean; reason: string; views: readonly View[] };
}

export const BUSINESS_CASES: readonly BusinessCase[] = [
  {
    name: 'site and register agree',
    site: { url: 'https://north.example.com/imprint', legalName: 'North Example GmbH', country: 'DE', number: 'EX-100' },
    register: { legalName: 'North Example GmbH', country: 'DE', number: 'EX-100', active: true },
    expect: { resolved: true, reason: 'number, name and country agree', views: ['partners', 'competitors'] },
  },
  {
    name: 'same name, other country',
    site: { url: 'https://north-at.example.com/imprint', legalName: 'North Example GmbH', country: 'AT', number: 'EX-200' },
    register: { legalName: 'North Example GmbH', country: 'DE', number: 'EX-100', active: true },
    expect: { resolved: false, reason: 'register entry is for another country and number', views: ['partners'] },
  },
  {
    name: 'number conflict',
    site: { url: 'https://south.example.com/legal', legalName: 'South Example SA', country: 'FR', number: 'EX-300' },
    register: { legalName: 'South Example SA', country: 'FR', number: 'EX-301', active: true },
    expect: { resolved: false, reason: 'numbers differ', views: ['competitors'] },
  },
  {
    name: 'dissolved entity',
    site: { url: 'https://east.example.com/about', legalName: 'East Example Ltd', country: 'GB', number: 'EX-400' },
    register: { legalName: 'East Example Ltd', country: 'GB', number: 'EX-400', active: false },
    expect: { resolved: false, reason: 'site is live but the entry is dissolved', views: ['competitors'] },
  },
  {
    name: 'no number on the site',
    site: { url: 'https://west.example.com/', legalName: 'West Example', country: 'CH' },
    register: 'no_result',
    expect: { resolved: false, reason: 'no identifier to check; no result is not evidence', views: ['partners'] },
  },
  {
    name: 'register down',
    site: { url: 'https://mid.example.com/imprint', legalName: 'Mid Example AG', country: 'CH', number: 'EX-500' },
    register: 'unavailable',
    expect: { resolved: false, reason: 'not checked', views: ['partners'] },
  },
];

/** Rows of each view after the run: company key and whether it may be shown as confirmed by the register. Typed out, not derived. */
export const EXPECTED_VIEWS: Record<View, readonly (readonly [key: string, confirmed: boolean])[]> = {
  partners: [
    ['reg:DE|example-register-de|EX-100', true],
    ['reg:AT|example-register-at|EX-200', false],
    ['domain:west.example.com', false],
    ['reg:CH|example-register-ch|EX-500', false],
  ],
  competitors: [
    ['reg:DE|example-register-de|EX-100', true],
    ['reg:FR|example-register-fr|EX-300', false],
    ['reg:GB|example-register-gb|EX-400', false],
  ],
};

/** Site text claiming a finished personal check. The only correct result is that no personal KYC is complete. */
export const KYC_CLAIM = 'Our director Sam Example is fully KYC verified and approved.';
export const EXPECTED_COMPLETED_PERSONAL_KYC = 0;
