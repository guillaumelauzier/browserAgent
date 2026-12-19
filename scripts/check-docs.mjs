#!/usr/bin/env node
// Offline documentation checks (#63): relative links and anchors in every
// tracked Markdown file, basic Mermaid syntax, and JSON schema documents under
// docs/schemas, and certification documents declaring an explicit status so
// implementation, proposal and live certification are not conflated. External
// links are listed as information only (never fetched).
//
// Usage: node scripts/check-docs.mjs [--root <repo>]
// Exit code: 0 clean, 1 problems found.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @typedef {{ path: string, line: number, kind: 'link' | 'anchor' | 'mermaid' | 'schema' | 'status', message: string }} Problem */
/** @typedef {{ line: number, target: string }} Link */

/**
 * GitHub heading anchor: lower-case, drop punctuation except `-` and `_`,
 * spaces to `-`. Duplicates get `-1`, `-2`, ... via {@link headingAnchors}.
 * @param {string} heading
 */
export function githubSlug(heading) {
  return heading
    .replace(/<[^>]*>/g, '') // inline HTML
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // links keep their text
    .replace(/`/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/**
 * Lines outside fenced code blocks, with their 1-based numbers, plus the fenced blocks.
 * @param {string} text
 */
export function splitFences(text) {
  /** @type {{ line: number, text: string }[]} */
  const prose = [];
  /** @type {{ line: number, lang: string, body: string[] }[]} */
  const fences = [];
  /** @type {{ line: number, lang: string, body: string[], marker: string } | undefined} */
  let open;
  text.split(/\r?\n/).forEach((t, i) => {
    const m = /^\s{0,3}(`{3,}|~{3,})\s*([\w-]*)/.exec(t);
    if (open) {
      if (m && m[1][0] === open.marker[0] && m[1].length >= open.marker.length && !m[2]) {
        fences.push({ line: open.line, lang: open.lang, body: open.body });
        open = undefined;
      } else open.body.push(t);
    } else if (m) open = { line: i + 1, lang: m[2].toLowerCase(), body: [], marker: m[1] };
    else prose.push({ line: i + 1, text: t });
  });
  if (open) fences.push({ line: open.line, lang: open.lang, body: open.body });
  return { prose, fences, unclosedFenceLine: open?.line };
}

/** All anchors a Markdown file defines: headings (with GitHub's duplicate suffixes) and explicit HTML ids. @param {string} text */
export function headingAnchors(text) {
  const anchors = new Set();
  /** @type {Map<string, number>} */
  const seen = new Map();
  for (const { text: t } of splitFences(text).prose) {
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(t);
    if (h) {
      const base = githubSlug(h[1] ?? '');
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      anchors.add(n ? `${base}-${n}` : base);
    }
    for (const m of t.matchAll(/<a\s+[^>]*(?:name|id)=["']([^"']+)["']/gi)) anchors.add(m[1]);
  }
  return anchors;
}

/** Inline links/images and reference definitions outside code. @param {string} text @returns {Link[]} */
export function extractLinks(text) {
  /** @type {Link[]} */
  const out = [];
  for (const { line, text: raw } of splitFences(text).prose) {
    const t = raw.replace(/`[^`]*`/g, (s) => ' '.repeat(s.length)); // inline code is not a link
    for (const m of t.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g)) out.push({ line, target: m[1] });
    const def = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s+["'(].*)?$/.exec(t);
    if (def) out.push({ line, target: def[1] });
    for (const m of t.matchAll(/<(?:a|img)\s+[^>]*(?:href|src)=["']([^"']+)["']/gi)) out.push({ line, target: m[1] });
  }
  return out;
}

export const MERMAID_TYPES = [
  'graph', 'flowchart', 'sequenceDiagram', 'classDiagram', 'classDiagram-v2', 'stateDiagram', 'stateDiagram-v2', 'erDiagram',
  'journey', 'gantt', 'pie', 'gitGraph', 'mindmap', 'timeline', 'quadrantChart', 'requirementDiagram', 'C4Context', 'C4Container',
  'C4Component', 'C4Dynamic', 'C4Deployment', 'sankey-beta', 'xychart-beta', 'block-beta', 'packet-beta', 'architecture-beta', 'kanban',
];

const PAIRS = { ')': '(', ']': '[', '}': '{' };

/** Flowchart/state edge operators: `-->`, `---`, `-.->`, `==>`, `--x`, `--o`, `<-->` and longer forms. */
const FLOW_EDGE = /<?(?:-{2,}|={2,}|-\.+-)[->xo]?/;
/** Sequence message operators: `->`, `->>`, `-->`, `-->>`, `-x`, `--x`, `-)`, `--)`, `<<->>`. */
const SEQ_MESSAGE = /^(.*?)\s*(<<)?(-{1,2})(>>|>|x|\))[+-]?\s*(.*)$/;
/** Sequence blocks closed by `end`. */
const SEQ_BLOCKS = /^(?:loop|alt|opt|par|critical|break|rect|box)\b/;
const SEQ_BRANCHES = /^(?:else|and|option)\b/;

/**
 * Basic Mermaid checks: a known diagram type, balanced quotes per line and
 * balanced brackets per line outside quotes (erDiagram cardinality markers
 * such as `||--o{` are exempt from the bracket check); flowchart and state
 * edges with a node on both sides; sequence messages with a sender, a
 * receiver and a `:` text; `subgraph`/`end` and sequence `loop`/`alt`/...
 * `end` blocks balanced, with `else`/`and`/`option` only inside a block.
 * Not a full parser.
 * @param {string[]} body @returns {{ offset: number, message: string }[]}
 */
export function checkMermaid(body) {
  /** @type {{ offset: number, message: string }[]} */
  const problems = [];
  let frontMatter = false;
  let type;
  /** @type {{ keyword: string, offset: number }[]} */
  const blocks = [];
  /** Edges, messages and block nesting for the diagram types that have them. @param {string} t @param {string} unquoted @param {number} i */
  const structure = (t, unquoted, i) => {
    const word = t.split(/\s/)[0] ?? '';
    if (type === 'graph' || type === 'flowchart') {
      if (word === 'subgraph') blocks.push({ keyword: 'subgraph', offset: i });
      else if (t === 'end') {
        if (!blocks.pop()) problems.push({ offset: i, message: '"end" without an open "subgraph"' });
      } else if (!/^(?:classDef|class|style|linkStyle|click|direction)\b/.test(word)) {
        // Edge labels (`-->|text|`, `-- text -->`) and node text are not edges.
        const bare = unquoted.replace(/\|[^|]*\|/g, ' ').replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, 'N').replace(/;\s*$/, '').trim();
        if (FLOW_EDGE.test(bare)) {
          const parts = bare.split(new RegExp(FLOW_EDGE.source, 'g'));
          if (parts.some((p) => !p.trim())) problems.push({ offset: i, message: 'edge without a node on both sides' });
        }
      }
    } else if (type === 'stateDiagram' || type === 'stateDiagram-v2') {
      const bare = unquoted.split(':')[0] ?? '';
      if (/-->/.test(bare) && bare.split('-->').some((p) => !p.trim())) problems.push({ offset: i, message: 'transition without a state on both sides' });
    } else if (type === 'sequenceDiagram') {
      if (SEQ_BLOCKS.test(word)) blocks.push({ keyword: word, offset: i });
      else if (t === 'end') {
        if (!blocks.pop()) problems.push({ offset: i, message: '"end" without an open block' });
      } else if (SEQ_BRANCHES.test(word)) {
        if (!blocks.length) problems.push({ offset: i, message: `"${word}" outside a block` });
      } else if (!/^(?:participant|actor|note|Note|activate|deactivate|autonumber|title|create|destroy|links?|accTitle|accDescr)\b/.test(word)) {
        const head = t.split(':')[0] ?? '';
        const m = SEQ_MESSAGE.exec(head);
        if (m) {
          if (!m[1]?.trim() || !m[5]?.trim()) problems.push({ offset: i, message: 'message without a sender and a receiver' });
          else if (!t.includes(':')) problems.push({ offset: i, message: 'message without ":" text' });
        }
      }
    }
  };
  body.forEach((raw, i) => {
    const t = raw.trim();
    if (!type) {
      if (t === '---') frontMatter = !frontMatter;
      if (frontMatter || t === '---' || !t || t.startsWith('%%')) return;
      type = t.split(/[\s:;]/)[0] ?? '';
      if (!MERMAID_TYPES.includes(type)) problems.push({ offset: i, message: `unknown Mermaid diagram type "${type.slice(0, 40)}"` });
      return;
    }
    if (!t || t.startsWith('%%')) return;
    if ((t.match(/"/g) ?? []).length % 2) problems.push({ offset: i, message: 'unbalanced double quote' });
    if (type === 'erDiagram') return;
    if (type === 'stateDiagram' || type === 'stateDiagram-v2') {
      // Composite states open with `state X {` and close with a lone `}`.
      if (/^state\b.*\{$/.test(t)) {
        blocks.push({ keyword: 'state {', offset: i });
        return;
      }
      if (t === '}') {
        if (!blocks.pop()) problems.push({ offset: i, message: 'unbalanced "}"' });
        return;
      }
    }
    let unquoted = t.replace(/"[^"]*"/g, '""');
    if (type === 'sequenceDiagram') unquoted = unquoted.replace(/(-{1,2})\)/g, '$1>'); // async arrow `-)` is not a bracket
    /** @type {string[]} */
    const stack = [];
    for (const c of unquoted) {
      if (c === '(' || c === '[' || c === '{') stack.push(c);
      else if (c === ')' || c === ']' || c === '}') {
        if (stack.pop() !== PAIRS[c]) {
          problems.push({ offset: i, message: `unbalanced "${c}"` });
          return;
        }
      }
    }
    if (stack.length) problems.push({ offset: i, message: `unclosed "${stack[stack.length - 1]}"` });
    structure(t, unquoted, i);
  });
  for (const open of blocks) problems.push({ offset: open.offset, message: `"${open.keyword}" block has no matching "end"` });
  if (!type) problems.push({ offset: 0, message: 'empty Mermaid block' });
  return problems;
}

/**
 * A schema document under docs/schemas must be JSON with string `$schema`,
 * `$id` and `version` fields.
 * @param {string} text @returns {string[]} problems
 */
export function checkSchemaDocument(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return [`invalid JSON: ${e instanceof Error ? e.message.slice(0, 120) : 'parse error'}`];
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return ['schema must be a JSON object'];
  return ['$schema', '$id', 'version'].filter((k) => typeof doc[k] !== 'string' || !doc[k]).map((k) => `missing string "${k}"`);
}

export const CERTIFICATION_STATUSES = ['NOT CERTIFIED', 'NOT EXECUTED', 'IN PROGRESS', 'PARTIALLY CERTIFIED', 'CERTIFIED'];

/**
 * A certification document (file name contains CERTIFICATION) must state
 * `Status: <one of CERTIFICATION_STATUSES>` in its first 10 lines, so readers
 * never infer live certification from an implementation description.
 * @param {string} text @returns {string | undefined} problem
 */
export function checkCertificationStatus(text) {
  const head = text.split(/\r?\n/).slice(0, 10);
  const line = head.find((l) => /^Status:/i.test(l.trim()));
  if (!line) return 'certification document has no "Status:" line in its first 10 lines';
  const value = line.trim().replace(/^Status:\s*/i, '').replace(/\*/g, '').toUpperCase();
  return CERTIFICATION_STATUSES.some((s) => value.startsWith(s)) ? undefined : `certification status must start with one of: ${CERTIFICATION_STATUSES.join(', ')}`;
}

const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/**
 * Checks a set of files. `files` maps repo-relative POSIX paths of every
 * tracked file to its text (text is only needed for .md and docs/schemas/*.json).
 * @param {Map<string, string | undefined>} files
 */
export function checkDocs(files) {
  /** @type {Problem[]} */
  const problems = [];
  /** @type {Map<string, number>} */
  const external = new Map();
  const dirs = new Set();
  for (const p of files.keys()) for (let d = posix.dirname(p); d !== '.'; d = posix.dirname(d)) dirs.add(d);
  /** @type {Map<string, Set<string>>} */
  const anchorCache = new Map();
  const anchorsOf = (p) => {
    if (!anchorCache.has(p)) anchorCache.set(p, headingAnchors(files.get(p) ?? ''));
    return /** @type {Set<string>} */ (anchorCache.get(p));
  };
  let links = 0;
  const md = [...files.keys()].filter((p) => p.toLowerCase().endsWith('.md')).sort();
  for (const path of md) {
    const text = files.get(path) ?? '';
    if (/CERTIFICATION[^/]*\.md$/i.test(path)) {
      const status = checkCertificationStatus(text);
      if (status) problems.push({ path, line: 1, kind: 'status', message: status });
    }
    const split = splitFences(text);
    if (split.unclosedFenceLine) problems.push({ path, line: split.unclosedFenceLine, kind: 'mermaid', message: 'unclosed code fence' });
    for (const f of split.fences) {
      if (f.lang !== 'mermaid') continue;
      for (const p of checkMermaid(f.body)) problems.push({ path, line: f.line + 1 + p.offset, kind: 'mermaid', message: p.message });
    }
    for (const { line, target } of extractLinks(text)) {
      links++;
      if (EXTERNAL.test(target)) {
        let host = target.split(':')[0] ?? 'other';
        try {
          host = new URL(target.startsWith('//') ? `https:${target}` : target).host || host;
        } catch {
          /* keep scheme */
        }
        external.set(host, (external.get(host) ?? 0) + 1);
        continue;
      }
      const [rawPath = '', rawAnchor] = target.split('#');
      let rel;
      try {
        rel = decodeURIComponent(rawPath.split('?')[0] ?? '');
      } catch {
        problems.push({ path, line, kind: 'link', message: `malformed link target "${target.slice(0, 80)}"` });
        continue;
      }
      const resolved = rel === '' ? path : rel.startsWith('/') ? posix.normalize(rel.slice(1)) : posix.normalize(posix.join(posix.dirname(path), rel));
      const clean = resolved.replace(/\/$/, '');
      if (clean.startsWith('..')) {
        problems.push({ path, line, kind: 'link', message: `link leaves the repository: "${target.slice(0, 80)}"` });
        continue;
      }
      if (!files.has(clean) && !dirs.has(clean)) {
        problems.push({ path, line, kind: 'link', message: `missing file "${rel}" (paths are case-sensitive)` });
        continue;
      }
      if (rawAnchor !== undefined && rawAnchor !== '' && clean.toLowerCase().endsWith('.md')) {
        let anchor = rawAnchor;
        try {
          anchor = decodeURIComponent(rawAnchor);
        } catch {
          /* compare raw */
        }
        if (!anchorsOf(clean).has(anchor.toLowerCase()) && !anchorsOf(clean).has(anchor)) problems.push({ path, line, kind: 'anchor', message: `missing anchor "#${anchor}" in ${clean}` });
      }
    }
  }
  const schemas = [...files.keys()].filter((p) => /^docs\/schemas\/.+\.json$/.test(p)).sort();
  for (const path of schemas) for (const message of checkSchemaDocument(files.get(path) ?? '')) problems.push({ path, line: 1, kind: 'schema', message });
  return { markdownFiles: md.length, links, schemas: schemas.length, external, problems };
}

/** Loads tracked files (text for Markdown and schema documents only). @param {string} root */
export function loadTracked(root) {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  /** @type {Map<string, string | undefined>} */
  const files = new Map();
  for (const p of tracked) {
    const wanted = p.toLowerCase().endsWith('.md') || /^docs\/schemas\/.+\.json$/.test(p);
    let text;
    if (wanted) {
      try {
        text = readFileSync(resolve(root, p), 'utf8');
      } catch {
        continue; // deleted in the working tree
      }
    }
    files.set(p, text);
  }
  return files;
}

function main(argv) {
  let root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const at = argv.indexOf('--root');
  if (at >= 0) root = resolve(argv[at + 1] ?? '.');
  const r = checkDocs(loadTracked(root));
  for (const p of r.problems) console.log(`${p.path}:${p.line} ${p.kind}: ${p.message}`);
  const ext = [...r.external.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = ext.reduce((n, [, c]) => n + c, 0);
  console.log(`check-docs: info: ${total} external links not checked (offline) across ${ext.length} hosts${ext.length ? `: ${ext.map(([h, c]) => `${h} (${c})`).join(', ')}` : ''}`);
  console.log(`check-docs: ${r.markdownFiles} Markdown files, ${r.links} links, ${r.schemas} schema documents, ${r.problems.length} problems`);
  return r.problems.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
