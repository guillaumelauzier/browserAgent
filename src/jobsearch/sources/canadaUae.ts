/** Canadian and UAE sources (#366); Indeed and LinkedIn are in `europe.ts`. Domains were not opened to check them. */
import { NO_REVIEW, type JobSource } from './contract';

const row = (market: 'canada' | 'uae', id: string, name: string, hosts: string[], over: Partial<JobSource> = {}): JobSource => ({ id, name, markets: [market], locale: market === 'canada' ? 'en-CA' : 'en-AE', hosts, priority: false, discovery: 'manual', import: 'untested', reason: NO_REVIEW, ...over });
const first = { priority: true, import: 'tested' as const };

export const CANADA_UAE_SOURCES: readonly JobSource[] = [
  row('canada', 'job-bank', 'Job Bank', ['jobbank.gc.ca', 'guichetemplois.gc.ca'], first),
  row('canada', 'jobillico', 'Jobillico', ['jobillico.com'], { ...first, locale: 'fr-CA' }),
  row('canada', 'eluta', 'Eluta', ['eluta.ca'], first),
  row('uae', 'bayt', 'Bayt', ['bayt.com'], first),
  row('uae', 'naukrigulf', 'Naukrigulf', ['naukrigulf.com'], first),
  row('uae', 'gulftalent', 'GulfTalent', ['gulftalent.com'], first),
  row('canada', 'workopolis', 'Workopolis', ['workopolis.com'], { aliasOf: 'indeed', reason: 'No longer an independent board: Indeed took it over. Use Indeed.' }),
  row('canada', 'ziprecruiter', 'ZipRecruiter', ['ziprecruiter.com', 'ziprecruiter.ca']),
  row('canada', 'gc-jobs', 'GC Jobs', ['emploisfp-psjobs.cfp-psc.gc.ca']),
  row('uae', 'dubizzle', 'Dubizzle Jobs', ['dubizzle.com']),
  row('uae', 'foundit-gulf', 'Foundit Gulf', ['founditgulf.com']),
  row('uae', 'monster-gulf', 'Monster Gulf', ['monstergulf.com'], { aliasOf: 'foundit-gulf', reason: 'Former name of Foundit in the Gulf. Use Foundit Gulf.' }),
  row('uae', 'michael-page', 'Michael Page', ['michaelpage.ae']),
  row('uae', 'tanqeeb', 'Tanqeeb', ['tanqeeb.com']),
  row('canada', 'glassdoor', 'Glassdoor', ['glassdoor.com', 'glassdoor.ca'], { markets: ['canada', 'uae'] }),
];
