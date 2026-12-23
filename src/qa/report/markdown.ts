/** The report as GitHub-flavoured Markdown (#355). */
import { buildDocument, type Block, type Cell, type Inline } from './document';
import type { ReportView } from './view';

/**
 * Invisible, and not a word character. Mentions, issue numbers, commits and
 * bare addresses are looked for in the finished text, where a backslash no
 * longer helps.
 */
const BREAK = '\u2060';

/** Text that Markdown shows as it is: no link, image, HTML, mention, reference, table cell or code. */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[\\`*_[\]<>|~&$#!]/g, '\\$&')
    .replace(/:(?=\/\/)/g, `:${BREAK}`)
    .replace(/\bwww(?=\.)/gi, `$&${BREAK}`)
    .replace(/@/g, `@${BREAK}`)
    .replace(/#(?=\d)/g, `#${BREAK}`)
    .replace(/\b(GH)-(?=\d)/gi, `$1-${BREAK}`)
    .replace(/\b(?=[0-9a-f]*\d)([0-9a-f])(?=[0-9a-f]{6,39}\b)/gi, `$1${BREAK}`)
    // List, heading and rule markers count only at the start of a line.
    .replace(/^(\s*)([-+=]|\d+(?=[.)]))/, (_m, space: string, mark: string) => (/\d/.test(mark) ? `${space}${mark}\\` : `${space}\\${mark}`));
}

function inline(part: Inline): string {
  if (typeof part === 'string') return escapeMarkdown(part);
  if ('to' in part) return escapeMarkdown(part.text);
  // Inside a code span nothing is escaped, so only plain identifiers go there.
  return /^[\w./-]+$/.test(part.code) ? `\`${part.code}\`` : escapeMarkdown(part.code);
}
const cell = (c: Cell): string => (Array.isArray(c) ? (c as readonly Inline[]) : [c as Inline]).map(inline).join('');
const row = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;

function block(b: Block): string[] {
  switch (b.kind) {
    case 'heading':
      return [`${'#'.repeat(b.level)} ${escapeMarkdown(b.text)}`];
    case 'text':
      return [escapeMarkdown(b.text)];
    case 'notice':
      return [`> **${escapeMarkdown(b.label)}.** ${escapeMarkdown(b.text)}`];
    case 'facts':
      return [b.rows.map(([label, value]) => `- **${escapeMarkdown(label)}:** ${cell(value)}`).join('\n')];
    case 'list':
      return [b.items.map((item, i) => `${b.ordered ? `${i + 1}.` : '-'} ${cell(item)}`).join('\n')];
    case 'table':
      return [[row(b.head.map(escapeMarkdown)), row(b.head.map(() => '---')), ...b.rows.map((r) => row(r.map(cell)))].join('\n')];
    case 'group':
      return b.blocks.flatMap(block);
  }
}

export const renderMarkdown = (view: ReportView): string => `${buildDocument(view).flatMap(block).join('\n\n')}\n`;
