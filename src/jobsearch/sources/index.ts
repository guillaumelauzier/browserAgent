import type { JobSource } from './contract';
import { CANADA_UAE_SOURCES } from './canadaUae';
import { EUROPE_SOURCES } from './europe';

export const JOB_SOURCES: readonly JobSource[] = [...EUROPE_SOURCES, ...CANADA_UAE_SOURCES];
