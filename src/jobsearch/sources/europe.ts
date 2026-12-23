/** European and Swiss sources (#365). Domains are from general knowledge and were not opened to check them. */
import { NO_REVIEW, type JobSource } from './contract';

const row = (id: string, name: string, locale: string, hosts: string[], over: Partial<JobSource> = {}): JobSource => ({ id, name, markets: ['europe'], locale, hosts, priority: false, discovery: 'manual', import: 'untested', reason: NO_REVIEW, ...over });
const first = { priority: true, import: 'tested' as const };
const swiss = { markets: ['switzerland'] as const };

export const EUROPE_SOURCES: readonly JobSource[] = [
  row('indeed', 'Indeed', 'en-GB', ['indeed.com'], { ...first, markets: ['europe', 'switzerland', 'canada', 'uae'] }),
  row('linkedin', 'LinkedIn Jobs', 'en-GB', ['linkedin.com'], { ...first, markets: ['europe', 'canada', 'uae'] }),
  row('stepstone', 'StepStone', 'de-DE', ['stepstone.de', 'stepstone.at', 'stepstone.be', 'stepstone.nl'], first),
  row('eures', 'EURES', 'en-GB', ['eures.europa.eu', 'europa.eu/eures'], first),
  row('wttj', 'Welcome to the Jungle', 'fr-FR', ['welcometothejungle.com'], first),
  row('jobs-ch', 'jobs.ch', 'de-CH', ['jobs.ch'], { ...first, ...swiss }),
  row('jobup', 'jobup.ch', 'fr-CH', ['jobup.ch'], { ...first, ...swiss }),
  row('jobscout24', 'JobScout24', 'de-CH', ['jobscout24.ch'], { ...first, ...swiss }),
  row('job-room', 'Job-Room', 'de-CH', ['job-room.ch'], { ...first, ...swiss }),
  row('xing', 'XING', 'de-DE', ['xing.com']),
  row('arbeitsagentur', 'Arbeitsagentur', 'de-DE', ['arbeitsagentur.de']),
  row('france-travail', 'France Travail', 'fr-FR', ['francetravail.fr', 'pole-emploi.fr']),
  row('hellowork', 'Hellowork', 'fr-FR', ['hellowork.com']),
  row('reed', 'Reed', 'en-GB', ['reed.co.uk']),
  row('totaljobs', 'Totaljobs', 'en-GB', ['totaljobs.com']),
  row('cv-library', 'CV-Library', 'en-GB', ['cv-library.co.uk']),
  row('infojobs-es', 'InfoJobs Spain', 'es-ES', ['infojobs.net']),
  row('infojobs-it', 'InfoJobs Italy', 'it-IT', ['infojobs.it']),
  row('nvb', 'Nationale Vacaturebank', 'nl-NL', ['nationalevacaturebank.nl']),
  row('pracuj', 'Pracuj.pl', 'pl-PL', ['pracuj.pl']),
  row('net-empregos', 'Net-Empregos', 'pt-PT', ['net-empregos.com']),
  row('finn', 'FINN', 'nb-NO', ['finn.no']),
  row('jobindex', 'Jobindex', 'da-DK', ['jobindex.dk']),
  row('duunitori', 'Duunitori', 'fi-FI', ['duunitori.fi']),
  row('jobs-admin', 'jobs.admin.ch', 'de-CH', ['jobs.admin.ch'], swiss),
  row('jobagent', 'Jobagent', 'de-CH', ['jobagent.ch'], swiss),
  row('swissdevjobs', 'SwissDevJobs', 'en-CH', ['swissdevjobs.ch'], swiss),
  row('jobteaser', 'JobTeaser', 'en-GB', ['jobteaser.com'], { markets: ['europe', 'switzerland'] }),
  row('arbeit-swiss', 'arbeit.swiss', 'de-CH', ['arbeit.swiss', 'travail.swiss', 'lavoro.swiss'], swiss),
];
