/** Serialize plain text from a provider's editor without flattening indentation or blank lines. */
export function composerText(el: Element): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value;
  return editableText(el);
}

function editableText(el: Element): string {
  // Browsers use a lone BR to render the caret in an empty editable line.
  if (el.childNodes.length === 1 && el.firstChild?.nodeName === 'BR') return '';
  let out = '';
  let previousLine = false;
  for (const child of el.childNodes) {
    if (!(child instanceof Element) && child.nodeType !== Node.TEXT_NODE) continue;
    const line = child instanceof Element && child.matches('div, p');
    if (previousLine || (line && out && !out.endsWith('\n'))) out += '\n';
    out += child instanceof Element ? (child.tagName === 'BR' ? '\n' : editableText(child)) : child.textContent ?? '';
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
