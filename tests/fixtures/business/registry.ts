/** Synthetic register extracts (#368). Fictional companies and registers, user-assigned country codes. */
import { openExtract, type ExtractInput } from '../../../src/business/registry/extract';
import type { RegistryAdapter, RegistrySource } from '../../../src/business/registry/source';
import { DAY, NOW, ROLE } from './records';

export const SOURCE_A: RegistrySource = { authority: 'example-registry-a', jurisdiction: 'XA', access: 'official_extract', paid: false, approval: { role: ROLE, at: NOW - 30 * DAY } };
export const SOURCE_B: RegistrySource = { ...SOURCE_A, authority: 'example-registry-b', jurisdiction: 'XB' };

/** The director column must never reach a result. */
export const EXTRACT_A = `Entry No;Company;State;Since;Previous name;Country;Director
0012345;Northwind Example Ltd;Registered;2011-04-02;;XA;Alex Sample
0012346;Northwind Example GmbH;Registered;2015-01-10;;XA;Sam Sample
0055555;Harbor Unrelated Works Ltd;Registered;2001-01-01;;XA;Kim Sample
0077777;Southwind Example Ltd;Registered;2010-05-05;Eastwind Example Ltd;XA;Jo Sample
0088888;Dissolved Example Ltd;Struck off;2026-01-31;;XA;Lee Sample
0091111;Twin Example Ltd;Registered;2020-01-01;;XA;Pat Sample
0091111;Twin Example Ltd;Struck off;2021-01-01;;XA;Pat Sample
0092222;Odd Example Ltd;Under review;soon;;Xanadu;Max Sample
0093333;Shifted Example Ltd;Registered
`;
export const EXTRACT_B = `Entry No;Company;State
0012345;Northwind Example Ltd;Registered
`;

export function extract(text = EXTRACT_A, over: Partial<ExtractInput> = {}) {
  return openExtract({
    source: SOURCE_A,
    text,
    columns: { number: 'Entry No', legalName: 'Company', status: 'State', statusSince: 'Since', formerName: 'Previous name', country: 'Country' },
    statuses: { registered: 'active', 'struck off': 'dissolved' },
    sourceVersion: 'edition 2026-06',
    asOf: NOW - 10 * DAY,
    now: NOW,
    ...over,
  });
}

export function adapterOf(r: ReturnType<typeof extract>): RegistryAdapter {
  if (!r.ok) throw new Error(r.error);
  return r.adapter;
}
export const registerA = (over: Partial<ExtractInput> = {}) => adapterOf(extract(EXTRACT_A, over));
export const registerB = () => adapterOf(extract(EXTRACT_B, { source: SOURCE_B, columns: { number: 'Entry No', legalName: 'Company', status: 'State' } }));
