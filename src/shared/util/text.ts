/** Text helpers for untrusted input that is placed inside prompts. */

/**
 * Invisible format characters: Unicode category Cf (zero-width space and
 * joiners, word joiner, soft hyphen, BOM, bidi embeddings/overrides/isolates,
 * invisible tag characters) and the combining grapheme joiner. Inserted into
 * `</untrusted_page_content>` or `SYSTEM:` they hide a tag break or a forged
 * header from an ASCII pattern while a model may still read it (#13).
 */
const INVISIBLE = '[\\p{Cf}\\u034f]';
const INVISIBLE_RE = new RegExp(INVISIBLE, 'gu');
const isAscii = (ch: string | undefined) => ch !== undefined && ch.charCodeAt(0) < 0x80;

/**
 * Removes invisible format characters. Zero-width (non-)joiners between two
 * non-ASCII characters are kept: emoji sequences and scripts such as Persian
 * or Devanagari need them, and no ASCII marker can be split there.
 */
export function stripInvisibleFormatting(s: string): string {
  return s.replace(INVISIBLE_RE, (ch: string, offset: number, whole: string) => {
    if ((ch === '\u200c' || ch === '\u200d') && offset > 0 && !isAscii(whole[offset - 1]) && whole[offset + 1] !== undefined && !isAscii(whole[offset + 1])) return ch;
    return '';
  });
}

/**
 * Regex source matching `word` with any invisible format characters between
 * its letters, for escaping a tag without rewriting the surrounding text.
 * `word` must be plain ASCII letters, digits or `_`. Use with the `u` flag.
 */
export function invisibleTolerant(word: string): string {
  if (!/^\w+$/.test(word)) throw new Error('invisibleTolerant expects a plain word');
  return [...word].join(`${INVISIBLE}*`);
}

/** Whitespace or invisible format characters, as a regex source (`u` flag). */
export const GAP = `[\\s\\p{Cf}\\u034f]*`;
