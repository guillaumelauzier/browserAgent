/** Component inventory (#2): discovery, coverage check and table round trip on synthetic trees. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BEGIN,
  END,
  HEADER,
  checkInventory,
  discoverComponents,
  importSpecifiers,
  measure,
  ownerOf,
  parseInventory,
  renderTable,
  resolveSpecifier,
  splitRow,
  vitestCounts,
} from '../../scripts/component-inventory.mjs';

const tracked = [
  'src/agent/types.ts',
  'src/agent/tools/browserTools.ts',
  'src/agent/tools/extra/deep.ts',
  'src/vite-env.d.ts',
  'extension/manifest.json',
  'extension/background/index.ts',
  'scripts/synthetic-tool.mjs',
  'tests/unit/tools.test.ts',
  'tests/setup.ts',
  'README.md',
];

const texts: Record<string, string> = {
  'src/agent/types.ts': 'export type A = 1;\n',
  'src/agent/tools/browserTools.ts': "import type { A } from '../types';\nexport const t = 1;\n",
  'src/agent/tools/extra/deep.ts': 'export const d = 1;',
  'tests/unit/tools.test.ts': "import { t } from '../../src/agent/tools/browserTools';\nimport x from '@/agent/types';\nconst m = await import('../../scripts/synthetic-tool.mjs');\n",
};
const read = (p: string) => texts[p];

function doc(rows: string[]): string {
  return `# Inventory\n\n${BEGIN}\n| ${HEADER.join(' | ')} |\n|${HEADER.map(() => '---').join('|')}|\n${rows.join('\n')}\n${END}\n`;
}

describe('component discovery', () => {
  it('lists src at two levels and direct children elsewhere, ignoring other roots', () => {
    expect(discoverComponents(tracked)).toEqual([
      { path: 'extension/background', kind: 'dir' },
      { path: 'extension/manifest.json', kind: 'file' },
      { path: 'scripts/synthetic-tool.mjs', kind: 'file' },
      { path: 'src/agent', kind: 'dir' },
      { path: 'src/agent/tools', kind: 'dir' },
      { path: 'src/vite-env.d.ts', kind: 'file' },
      { path: 'tests/setup.ts', kind: 'file' },
      { path: 'tests/unit', kind: 'dir' },
    ]);
  });

  it('assigns a file to its deepest component', () => {
    const paths = new Set(discoverComponents(tracked).map((c) => c.path));
    expect(ownerOf('src/agent/tools/extra/deep.ts', paths)).toBe('src/agent/tools');
    expect(ownerOf('src/agent/types.ts', paths)).toBe('src/agent');
    expect(ownerOf('README.md', paths)).toBeUndefined();
  });
});

describe('imports', () => {
  it('finds static, dynamic, side-effect and vi.mock specifiers', () => {
    const text = "import a from './a';\nimport './side';\nexport { b } from \"../b\";\nconst c = await import('./c');\nvi.mock('./d', () => ({}));\n";
    expect(importSpecifiers(text).sort()).toEqual(['../b', './a', './c', './d', './side']);
  });

  it('resolves relative and @/ specifiers and ignores packages', () => {
    expect(resolveSpecifier('tests/unit/x.test.ts', '../../src/agent/types')).toBe('src/agent/types');
    expect(resolveSpecifier('tests/unit/x.test.ts', '@/agent/types')).toBe('src/agent/types');
    expect(resolveSpecifier('tests/unit/x.test.ts', 'vitest')).toBeUndefined();
  });
});

describe('measure', () => {
  it('counts own files and lines, importing test files and Vitest cases', () => {
    const vitest = new Map([['tests/unit/tools.test.ts', 4]]);
    const m = measure({ tracked, read, vitest });
    expect(m.get('src/agent/tools')).toMatchObject({ files: 2, lines: 3, testCases: 4 });
    expect([...m.get('src/agent/tools')!.testFiles]).toEqual(['tests/unit/tools.test.ts']);
    expect(m.get('src/agent')).toMatchObject({ files: 1, lines: 1, testCases: 4 });
    expect(m.get('scripts/synthetic-tool.mjs')!.testFiles.size).toBe(1);
    expect(m.get('tests/unit')).toMatchObject({ files: 1, testCases: 4 });
    expect(m.get('extension/background')).toMatchObject({ files: 1, testCases: undefined });
  });

  it('reads per-file case counts from a Vitest JSON report', () => {
    const report = { testResults: [{ name: '/repo/tests/unit/a.test.ts', assertionResults: [{}, {}] }, { name: 'tests/unit/b.test.ts', assertionResults: [] }] };
    expect([...vitestCounts(report, '/repo')]).toEqual([
      ['tests/unit/a.test.ts', 2],
      ['tests/unit/b.test.ts', 0],
    ]);
  });
});

describe('inventory table', () => {
  const components = discoverComponents(['src/a/x.ts', 'src/b/y.ts']);
  const row = (path: string, status: string, evidence = 'Tested.', issues = 'no open issue') => `| \`${path}\` | ${status} | 1 | 1 | 0 | - | ${evidence} | ${issues} |`;

  it('accepts a complete, valid table', () => {
    const { rows, problems } = parseInventory(doc([row('src/a', 'COMPLETE'), row('src/b', 'NEEDS VERIFICATION', 'Mocks only.', '#5')]));
    expect(problems).toEqual([]);
    expect(checkInventory(rows, components)).toEqual([]);
  });

  it('fails on a removed path, a missing component, a bad status, empty evidence and a gap without an issue (#2)', () => {
    const { rows } = parseInventory(doc([row('src/a', 'DONE', '-'), row('src/gone', 'PARTIAL', 'Half.', 'later')]));
    expect(checkInventory(rows, components)).toEqual([
      'src/a: status "DONE" must be one of COMPLETE, PARTIAL, PLANNED, BLOCKED, NEEDS VERIFICATION',
      'src/a: evidence cell is empty',
      'src/gone: listed but no longer exists (or is not a component); remove the row',
      'src/gone: status PARTIAL needs an open issue (#N) or "no open issue" in the issues cell',
      'src/b: new component missing from docs/COMPONENT-INVENTORY.md; run node scripts/component-inventory.mjs --write and set its status',
    ]);
  });

  it('reports missing markers, a wrong header and malformed rows', () => {
    expect(parseInventory('# none').problems[0]).toMatch(/missing/);
    const bad = `${BEGIN}\n| Component | Status |\n|---|---|\n| src/a | COMPLETE |\n${END}`;
    expect(parseInventory(bad).problems).toEqual([expect.stringMatching(/table header/), 'row 2: expected 8 cells, found 2']);
    expect(parseInventory(doc(['| src/a | COMPLETE | 1 | 1 | 0 | - | x | y |'])).problems).toEqual(['row 2: component cell must be a single code span path']);
  });

  it('keeps curated cells (escaped pipes included) and adds new components for review', () => {
    const { rows } = parseInventory(doc([row('src/a', 'PARTIAL', 'Uses a \\| b.', '#9')]));
    expect(rows[0]!.evidence).toBe('Uses a \\| b.');
    const metrics = measure({ tracked: ['src/a/x.ts', 'src/b/y.ts'], read: () => 'x\n' });
    const table = renderTable(components, rows, metrics);
    expect(table.split('\n').slice(2)).toEqual([
      '| `src/a` | PARTIAL | 1 | 1 | 0 | - | Uses a \\| b. | #9 |',
      '| `src/b` | NEEDS VERIFICATION | 1 | 1 | 0 | - | New component: not yet reviewed. | no open issue |',
    ]);
    const again = parseInventory(doc(table.split('\n').slice(2)));
    expect(again.rows.map((r) => [r.path, r.evidence])).toEqual([
      ['src/a', 'Uses a \\| b.'],
      ['src/b', 'New component: not yet reviewed.'],
    ]);
  });

  it('splits rows on unescaped pipes only', () => {
    expect(splitRow('| a | b \\| c | d |')).toEqual(['a', 'b \\| c', 'd']);
    expect(splitRow('no table')).toBeUndefined();
  });
});

describe('repository wiring', () => {
  const root = resolve(__dirname, '../..');
  it('runs the inventory check in CI and in check:gates', () => {
    const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['check:inventory']).toBe('node scripts/component-inventory.mjs --check');
    expect(pkg.scripts['check:gates']).toContain('npm run check:inventory');
    expect(readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8')).toContain('run: npm run check:inventory');
  });
});
