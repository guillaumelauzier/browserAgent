/**
 * The report as one HTML file for reading and printing (#355). No script, no
 * remote resource and no address in it: the policy below blocks them all, and
 * the only links jump inside the page.
 */
import { buildDocument, type Block, type Cell, type Inline } from './document';
import type { ReportView } from './view';

export const REPORT_CSS = `
:root { color-scheme: light; }
body { font: 14px/1.5 system-ui, sans-serif; color: #1a1a1a; background: #fff; max-width: 60rem; margin: 2rem auto; padding: 0 1rem; overflow-wrap: anywhere; }
h1 { font-size: 1.8rem; margin: 0 0 1rem; }
h2 { font-size: 1.35rem; margin: 2rem 0 .5rem; border-bottom: 2px solid #1a1a1a; }
h3 { font-size: 1.1rem; margin: 1.5rem 0 .5rem; }
h4 { font-size: 1rem; margin: .75rem 0 .25rem; }
h5 { font-size: .9rem; margin: .5rem 0 .25rem; }
p, ul, ol, dl { margin: .25rem 0 .75rem; }
a { color: #0b4f9e; }
code { font: .85em ui-monospace, monospace; }
table { width: 100%; border-collapse: collapse; margin: .5rem 0 1rem; font-size: .85rem; }
th, td { border: 1px solid #8a8a8a; padding: .3rem .4rem; text-align: left; vertical-align: top; min-width: 5.2em; box-sizing: border-box; }
th { background: #efefef; overflow-wrap: normal; }
dl { display: grid; grid-template-columns: 8.5rem 1fr; gap: .15rem .75rem; }
dt { font-weight: 600; }
dd { margin: 0; }
.notice { border: 1px solid #8a8a8a; border-left-width: 6px; padding: .5rem .75rem; margin: .5rem 0; }
.warning { border-color: #a33a00; background: #fff4ec; }
.finding { border-top: 1px solid #8a8a8a; margin: 1rem 0; }
.observed, .suggested { padding: .25rem .75rem; margin: .5rem 0; }
.observed { border-left: 4px solid #1a1a1a; }
.suggested { border: 1px dashed #0b4f9e; background: #f2f7fd; }
main { padding-right: 1px; }
@page { margin: 15mm; }
@media print {
  body { max-width: none; margin: 0; padding: 0; font-size: 10pt; }
  a { color: inherit; text-decoration: none; }
  h2, h3, h4, h5 { break-after: avoid; }
  tr, dl, .notice, .suggested { break-inside: avoid; }
  thead { display: table-header-group; }
  .notice, .suggested, th { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
}
`;
/** SHA-256 of {@link REPORT_CSS}, so that no other style runs. A test compares the two. */
const CSS_HASH = '+B2zyVBGtM+MUG2/j0srsiNPEZhBBWuZ426JGCPC2dk=';
const POLICY = `default-src 'none'; style-src 'sha256-${CSS_HASH}'; base-uri 'none'; form-action 'none'`;

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

function inline(part: Inline): string {
  if (typeof part === 'string') return escapeHtml(part);
  if ('to' in part) return `<a href="#${escapeHtml(part.to)}">${escapeHtml(part.text)}</a>`;
  return `<code>${escapeHtml(part.code)}</code>`;
}
const cell = (c: Cell): string => (Array.isArray(c) ? (c as readonly Inline[]) : [c as Inline]).map(inline).join('');

function block(b: Block): string {
  switch (b.kind) {
    case 'heading':
      return `<h${b.level}${b.id ? ` id="${escapeHtml(b.id)}"` : ''}>${escapeHtml(b.text)}</h${b.level}>`;
    case 'text':
      return `<p>${escapeHtml(b.text)}</p>`;
    case 'notice':
      return `<p class="notice ${b.tone}"><strong>${escapeHtml(b.label)}.</strong> ${escapeHtml(b.text)}</p>`;
    case 'facts':
      return `<dl>${b.rows.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${cell(value)}</dd>`).join('')}</dl>`;
    case 'list': {
      const tag = b.ordered ? 'ol' : 'ul';
      return `<${tag}>${b.items.map((item) => `<li>${cell(item)}</li>`).join('')}</${tag}>`;
    }
    case 'table':
      return `<table><thead><tr>${b.head.map((h) => `<th scope="col">${escapeHtml(h)}</th>`).join('')}</tr></thead><tbody>${b.rows.map((r) => `<tr>${r.map((c) => `<td>${cell(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    case 'group':
      return `<${b.role === 'finding' ? 'article' : 'section'} class="${b.role}">${b.blocks.map(block).join('\n')}</${b.role === 'finding' ? 'article' : 'section'}>`;
  }
}

export function renderHtml(view: ReportView): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(POLICY)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>QA report</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<main>
${buildDocument(view).map(block).join('\n')}
</main>
</body>
</html>
`;
}
