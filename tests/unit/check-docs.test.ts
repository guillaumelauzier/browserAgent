/** Offline documentation checks (#63) on synthetic documents. */
import { describe, expect, it } from 'vitest';
import { checkCertificationStatus, checkDocs, checkMermaid, checkSchemaDocument, extractLinks, githubSlug, headingAnchors } from '../../scripts/check-docs.mjs';

const files = (entries: Record<string, string | undefined>) => new Map(Object.entries(entries));
const kinds = (r: ReturnType<typeof checkDocs>) => r.problems.map((p) => `${p.path}:${p.line} ${p.kind}`);

describe('GitHub heading anchors', () => {
  it('follows GitHub slug rules', () => {
    expect(githubSlug('Tab ownership and execution budgets (#20)')).toBe('tab-ownership-and-execution-budgets-20');
    expect(githubSlug('M7: `ResearchLoop` & [links](x.md)')).toBe('m7-researchloop--links');
    expect(githubSlug('Snake_case and-dash')).toBe('snake_case-and-dash');
    expect(githubSlug('Données privées')).toBe('données-privées');
  });

  it('suffixes duplicate headings and ignores headings in code fences', () => {
    const a = headingAnchors('# Setup\n## Setup\n```\n# Not a heading\n```\n<a id="custom"></a>\n### Setup ###\n');
    expect([...a]).toEqual(['setup', 'setup-1', 'custom', 'setup-2']);
  });
});

describe('link extraction', () => {
  it('finds inline, image, reference and HTML links outside code', () => {
    const md = '[a](x.md "t") ![i](img.png)\n`[no](skip.md)`\n[ref]: <docs/y.md#z>\n<a href="z.md">z</a>\n```\n[no](fence.md)\n```\n';
    expect(extractLinks(md).map((l) => l.target)).toEqual(['x.md', 'img.png', 'docs/y.md#z', 'z.md']);
  });
});

describe('checkDocs', () => {
  const base = {
    'README.md': '# Project\n\nSee [docs](docs/GUIDE.md#install) and [source](src/a.ts), [folder](docs/) and [top](#project).\n[Site](https://example.com/page)\n',
    'docs/GUIDE.md': '# Guide\n\n## Install\n\nBack to [readme](../README.md).\n',
    'src/a.ts': undefined,
  };

  it('passes valid relative links, anchors and directories; external links are info only', () => {
    const r = checkDocs(files(base));
    expect(r.problems).toEqual([]);
    expect(r.markdownFiles).toBe(2);
    expect([...r.external]).toEqual([['example.com', 1]]);
  });

  it('fails a broken link, a wrong-case path, a missing anchor and a link outside the repository', () => {
    const r = checkDocs(
      files({
        ...base,
        'docs/BAD.md': '# Bad\n[gone](MISSING.md)\n[case](guide.md)\n[anchor](GUIDE.md#uninstall)\n[self](#nope)\n[out](../../issues/1)\n',
      }),
    );
    expect(kinds(r)).toEqual(['docs/BAD.md:2 link', 'docs/BAD.md:3 link', 'docs/BAD.md:4 anchor', 'docs/BAD.md:5 anchor', 'docs/BAD.md:6 link']);
    expect(r.problems[1]!.message).toMatch(/case-sensitive/);
  });

  it('fails a malformed Mermaid diagram and an unclosed fence', () => {
    const r = checkDocs(files({ 'a.md': '# A\n```mermaid\nflowchart LR\n  A[Start --> B\n```\n', 'b.md': '```mermaid\nnotADiagram\n  A --> B\n```\n', 'c.md': '```js\nopen\n' }));
    expect(kinds(r)).toEqual(['a.md:4 mermaid', 'b.md:2 mermaid', 'c.md:1 mermaid']);
  });

  it('validates schema documents under docs/schemas and passes when none exist', () => {
    expect(checkDocs(files(base)).schemas).toBe(0);
    const r = checkDocs(
      files({
        ...base,
        'docs/schemas/ok.json': JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', $id: 'https://example.com/schemas/ok.json', version: '1.0.0', type: 'object' }),
        'docs/schemas/bad.json': '{ "type": ',
        'docs/schemas/partial.json': JSON.stringify({ $schema: 'x', type: 'object' }),
      }),
    );
    expect(r.schemas).toBe(3);
    expect(r.problems.map((p) => `${p.path} ${p.message}`)).toEqual(['docs/schemas/bad.json invalid JSON: ' + r.problems[0]!.message.slice('invalid JSON: '.length), 'docs/schemas/partial.json missing string "$id"', 'docs/schemas/partial.json missing string "version"']);
  });
});

describe('checkMermaid', () => {
  it('accepts the common diagram types and erDiagram cardinality markers', () => {
    expect(checkMermaid(['flowchart TD', '  A["Label (x)"] -->|yes| B{Decide}', '  %% comment'])).toEqual([]);
    expect(checkMermaid(['sequenceDiagram', '  participant U as User', '  U->>S: run(task)'])).toEqual([]);
    expect(checkMermaid(['erDiagram', '  PROJECT ||--o{ TASK : has'])).toEqual([]);
    expect(checkMermaid(['---', 'title: x', '---', 'graph LR', 'A --> B'])).toEqual([]);
  });

  it('reports unknown types, unbalanced quotes and brackets, and empty blocks', () => {
    expect(checkMermaid(['flowhcart LR'])[0]!.message).toMatch(/unknown Mermaid diagram type/);
    expect(checkMermaid(['graph LR', 'A["open] --> B'])[0]!.message).toMatch(/quote/);
    expect(checkMermaid(['graph LR', 'A(x] --> B'])[0]!.message).toMatch(/unbalanced/);
    expect(checkMermaid([''])[0]!.message).toMatch(/empty/);
  });

  it('accepts well-formed edges, messages and blocks (#2)', () => {
    expect(checkMermaid(['flowchart LR', '  subgraph Store', '  S[(IndexedDB)] -.-> T', '  A -- label --> B ==> C', '  end', '  classDef x fill:#fff', '  X --o Y'])).toEqual([]);
    expect(checkMermaid(['stateDiagram-v2', '  [*] --> pending', '  pending --> done: ok', '  state Busy {', '    a --> b', '  }'])).toEqual([]);
    const seq = ['sequenceDiagram', '  participant A as Agent', '  A->>B: ask', '  alt ok', '  B-->>A: yes', '  else no', '  B--xA: no', '  end', '  loop retry', '  A-)B: ping', '  end', '  Note over A,B: text'];
    expect(checkMermaid(seq)).toEqual([]);
  });

  it('reports dangling edges, incomplete messages and unbalanced blocks (#2)', () => {
    const msgs = (body: string[]) => checkMermaid(body).map((p) => `${p.offset} ${p.message}`);
    expect(msgs(['flowchart TD', '  A --> ', '  --> B'])).toEqual(['1 edge without a node on both sides', '2 edge without a node on both sides']);
    expect(msgs(['flowchart TD', '  subgraph One', '  A --> B'])).toEqual(['1 "subgraph" block has no matching "end"']);
    expect(msgs(['graph LR', '  A --> B', '  end'])).toEqual(['2 "end" without an open "subgraph"']);
    expect(msgs(['stateDiagram-v2', '  pending -->'])).toEqual(['1 transition without a state on both sides']);
    expect(msgs(['sequenceDiagram', '  A->>: hi', '  A->>B', '  else x', '  alt y', '  A->>B: ok'])).toEqual([
      '1 message without a sender and a receiver',
      '2 message without ":" text',
      '3 "else" outside a block',
      '4 "alt" block has no matching "end"',
    ]);
  });
});

describe('checkSchemaDocument', () => {
  it('requires an object with $schema, $id and version', () => {
    expect(checkSchemaDocument('[]')).toEqual(['schema must be a JSON object']);
    expect(checkSchemaDocument('{"$schema":"s","$id":"i","version":"1"}')).toEqual([]);
  });
});

describe('certification status', () => {
  it('requires an explicit status on certification documents', () => {
    expect(checkCertificationStatus('# X\n\nStatus: NOT CERTIFIED. Details.\n')).toBeUndefined();
    expect(checkCertificationStatus('# X\n\nStatus: **Not executed**\n')).toBeUndefined();
    expect(checkCertificationStatus('# X\n\nStatus: done\n')).toMatch(/must start with/);
    expect(checkCertificationStatus('# X\n\nAll good.\n')).toMatch(/no "Status:"/);
    const r = checkDocs(files({ 'docs/LIVE-CERTIFICATION.md': '# Live\n\nEverything works.\n', 'docs/OTHER.md': '# Other\n' }));
    expect(r.problems.map((p) => `${p.path} ${p.kind}`)).toEqual(['docs/LIVE-CERTIFICATION.md status']);
  });
});
