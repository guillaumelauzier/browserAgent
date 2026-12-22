import { parseClickIntent, type ClickIntent } from '../orchestrator/clickVerify';

/**
 * #279: "Click the Contact link and report the resulting webpage title". This is a click on a named link or button,
 * then a read of the page's title and/or address after it. Both steps run without the model: the click through
 * the click primitive (which waits for the navigation it starts), and the read from the browser's record of the
 * settled tab. Undefined for anything else, including any third clause or a condition, which the model plans.
 *
 * Kept apart from the instruction compiler (`primitives.ts`): the read is a plan step of its own (a metadata step),
 * not a primitive.
 */
export interface ClickThenRead {
  click: ClickIntent;
  /** The read clause, as a plan step description ("Report the resulting webpage title"). */
  read: string;
}

const READ_VERB = String.raw`(?:report|tell\s+me|give\s+me|return|read|show\s+me|say|state|print|what\s+is|what's|get)`;
const PAGE = String.raw`(?:resulting|new|destination|loaded|opened|next|current)\s+(?:web\s?page|page|site|tab)`;
const PART = String.raw`(?:title|address|url|web\s+address)`;
const PARTS = String.raw`${PART}(?:\s+and\s+(?:its\s+|the\s+)?${PART})?`;
/** "report the resulting webpage title", "tell me the new page's title and URL", "what is the title of the resulting page". */
const READ = new RegExp(
  String.raw`^${READ_VERB}\s+(?:the\s+)?(?:${PAGE}(?:'s|’s)?\s+${PARTS}|${PARTS}\s+of\s+the\s+${PAGE})\s*[?.!]?$`,
  'i',
);
const SPLIT = /^(.*?\b(?:link|button)\b(?:\s+(?:once|exactly\s+once))?)\s*(?:,\s*|\s+)(?:and\s+)?(?:then\s+)?(.+)$/i;

export function clickThenRead(instruction: string): ClickThenRead | undefined {
  const text = instruction.trim();
  if (!text || text.length > 300 || /\n/.test(text)) return undefined;
  const m = SPLIT.exec(text);
  if (!m) return undefined;
  const click = parseClickIntent(m[1]!);
  // One click: a repeated click has no single "resulting page".
  if (!click || click.times !== 1) return undefined;
  const read = m[2]!.trim();
  if (!READ.test(read)) return undefined;
  return { click, read: read.replace(/[.!]$/, '').replace(/^./, (c) => c.toUpperCase()) };
}
