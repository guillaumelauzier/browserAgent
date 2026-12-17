import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const root = resolve(import.meta.dirname);
export const outDirFor = (mode: string) => resolve(root, mode === 'e2e' ? 'dist-e2e' : 'dist');
export const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string };
