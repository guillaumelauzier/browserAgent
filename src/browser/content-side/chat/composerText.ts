/** Serialize plain text from a provider's editor without flattening indentation or blank lines. */
export function composerText(el: Element): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value;
  return editableText(el, isProseMirrorComposer(el), el.matches('.ql-editor[contenteditable="true"]'));
}

/** A provider-owned ProseMirror editing host, not arbitrary markup in a prompt. */
export const isProseMirrorComposer = (el: Element): boolean => el.matches('.ProseMirror[contenteditable="true"]');

/** Gemini can retain its editor's atomic link chip in a posted query. */
export function geminiPostedText(el: Element): string {
  if ([...el.querySelectorAll('span.inline-chip')].some((chip) => chipUrl(chip) !== undefined)) {
    return editableText(el, false, true);
  }
  return (el as HTMLElement).innerText ?? el.textContent ?? '';
}

// Gemini Quill displays a document title in place of its URL. Only decode the
// observed atomic embed, including both Quill caret guards. Never substitute
// arbitrary links, strip invisible characters globally or normalize the URL.
function chipUrl(el: Element): string | undefined {
  if (!el.matches('span.inline-chip') || el.childNodes.length !== 3) return;
  const [left, body, right] = el.childNodes;
  if (left?.nodeValue !== '\ufeff' || right?.nodeValue !== '\ufeff' ||
      !(body instanceof Element) || !body.matches('span[contenteditable="false"]') || body.childNodes.length !== 1) return;
  const link = body.firstElementChild;
  if (!link?.matches('a.inline-chip-pill[href]')) return;
  const href = link.getAttribute('href')!;
  return /^https:\/\/[^\s]+$/i.test(href) ? href : undefined;
}

function editableText(el: Element, proseMirror: boolean, quill: boolean): string {
  if (quill) {
    const url = chipUrl(el);
    if (url !== undefined) return url;
  }
  // Browsers use a lone BR to render the caret in an empty editable line.
  if (el.childNodes.length === 1 && el.firstChild?.nodeName === 'BR') return '';
  let out = '';
  let previousLine = false;
  for (const child of el.childNodes) {
    if (!(child instanceof Element) && child.nodeType !== Node.TEXT_NODE) continue;
    // ProseMirror inserts a terminal BR so the caret can sit after text or a
    // real hard break. It is not a character in the editor document. Only
    // ignore the explicit decoration at the end of a paragraph/editing host.
    if (proseMirror && child === el.lastChild && child instanceof Element &&
        child.matches('br.ProseMirror-trailingBreak') && (el.matches('p, div') || isProseMirrorComposer(el))) continue;
    const line = child instanceof Element && child.matches('div, p');
    if (previousLine || (line && out && !out.endsWith('\n'))) out += '\n';
    out += child instanceof Element ? (child.tagName === 'BR' ? '\n' : editableText(child, proseMirror, quill)) : child.textContent ?? '';
    previousLine = line;
  }
  return out;
}

export function matchesComposerText(el: Element, expected: string): boolean {
  // Textareas canonicalize line endings. Chromium's rich editors can use NBSP
  // to render literal ASCII spaces. Only accept that substitution at the same
  // position, retaining the number of spaces and line breaks.
  const wanted = expected.replace(/\r\n?/g, '\n');
  const actual = composerText(el);
  return actual === wanted || (el.hasAttribute('contenteditable') &&
    actual.replace(/\u00a0/g, (c, offset: number) => wanted[offset] === ' ' ? ' ' : c) === wanted);
}
