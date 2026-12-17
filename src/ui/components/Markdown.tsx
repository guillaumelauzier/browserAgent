import type { ReactNode } from 'react';

/**
 * A small, safe Markdown renderer for reports written by AI models.
 * It builds React elements only (never raw HTML), shows any HTML in the text
 * as text, renders no images, and allows only http(s) links. A link whose
 * text differs from its address shows the real host next to it.
 */

const MAX_QUOTE_DEPTH = 4;

export function safeHref(raw: string): string | undefined {
  try {
    const u = new URL(raw.trim());
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

function Link({ href, children, text }: { href: string; children: ReactNode; text: string }) {
  const url = safeHref(href);
  if (!url) return <>{text}</>;
  const host = new URL(url).host;
  const same = text.trim() === href.trim() || text.trim() === url;
  return (
    <>
      <a href={url} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
      {!same && <span className="muted small"> ({host})</span>}
    </>
  );
}

// Order matters: code first, then links, then emphasis, then bare URLs.
const INLINE = /(`+)([\s\S]*?)\1|\[([^\]\n]*)\]\(([^)\s]+)\)|<(https?:\/\/[^>\s]+)>|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|(?<![\w])_([^_\n]+)_(?![\w])|(https?:\/\/[^\s<>()[\]{}"'`]+[^\s<>()[\]{}"'`.,;:!?*_~])/g;

export function inline(text: string, key = 'i'): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const k = `${key}.${n++}`;
    if (m[1] !== undefined) out.push(<code key={k}>{m[2]}</code>);
    else if (m[3] !== undefined) out.push(<Link key={k} href={m[4] ?? ''} text={m[3]}>{m[3]}</Link>);
    else if (m[5] !== undefined) out.push(<Link key={k} href={m[5]} text={m[5]}>{m[5]}</Link>);
    else if (m[6] !== undefined || m[7] !== undefined) out.push(<strong key={k}>{inline(m[6] ?? m[7] ?? '', k)}</strong>);
    else if (m[8] !== undefined || m[9] !== undefined) out.push(<em key={k}>{inline(m[8] ?? m[9] ?? '', k)}</em>);
    else if (m[10] !== undefined) out.push(<Link key={k} href={m[10]} text={m[10]}>{m[10]}</Link>);
    last = at + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,9})[.)]\s+(.*)$/;
const FENCE = /^\s*(```|~~~)/;
const QUOTE = /^\s*>\s?(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

function blocks(source: string[], depth: number, key: string): ReactNode[] {
  const lines = { length: source.length, at: (j: number) => source[j] ?? '' };
  const out: ReactNode[] = [];
  let i = 0;
  let n = 0;
  const k = () => `${key}.${n++}`;
  while (i < lines.length) {
    const line = lines.at(i);
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines.at(i).trim().startsWith(fence[1] ?? '```')) body.push(lines.at(i++));
      i++;
      out.push(<pre key={k()} className="md-code"><code>{body.join('\n')}</code></pre>);
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      const level = Math.min(6, (h[1] ?? '#').length + 1); // the page already has a title
      const Tag = `h${level}` as 'h2';
      out.push(<Tag key={k()} className="md-h">{inline(h[2] ?? '', key)}</Tag>);
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push(<hr key={k()} />);
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines.at(i))) body.push(QUOTE.exec(lines.at(i++))?.[1] ?? '');
      out.push(
        <blockquote key={k()} className="md-quote">
          {depth < MAX_QUOTE_DEPTH ? blocks(body, depth + 1, k()) : <p className="md-p">{body.join('\n')}</p>}
        </blockquote>,
      );
      continue;
    }
    const isBullet = BULLET.test(line);
    const num = NUMBERED.exec(line);
    if (isBullet || num) {
      const re = isBullet ? BULLET : NUMBERED;
      const items: string[] = [];
      while (i < lines.length && lines.at(i).trim()) {
        const m = re.exec(lines.at(i));
        if (m) items.push((isBullet ? m[1] : m[2]) ?? '');
        else if (/^\s{2,}\S/.test(lines.at(i)) && items.length) items[items.length - 1] += ` ${lines.at(i).trim()}`;
        else break;
        i++;
      }
      const li = items.map((t, j) => <li key={j}>{inline(t, `${key}.${n}.${j}`)}</li>);
      out.push(isBullet ? <ul key={k()}>{li}</ul> : <ol key={k()} start={Number(num![1])}>{li}</ol>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines.at(i).trim() && !FENCE.test(lines.at(i)) && !HEADING.test(lines.at(i)) && !QUOTE.test(lines.at(i)) && !BULLET.test(lines.at(i)) && !NUMBERED.test(lines.at(i))) para.push(lines.at(i++));
    if (!para.length) para.push(lines.at(i++)); // never loop on an unmatched line
    const kk = k();
    out.push(
      <p key={kk} className="md-p">
        {para.flatMap((l, j) => (j ? [<br key={`${kk}.br${j}`} />, ...inline(l, `${kk}.${j}`)] : inline(l, `${kk}.${j}`)))}
      </p>,
    );
  }
  return out;
}

export function Markdown({ text, testId }: { text: string; testId?: string }) {
  return (
    <div className="markdown" data-testid={testId}>
      {blocks(text.replace(/\r\n?/g, '\n').split('\n'), 0, 'b')}
    </div>
  );
}
