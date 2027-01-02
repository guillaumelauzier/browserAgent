/**
 * Browser action contracts. These are the only shapes the BrowserController
 * accepts. Every action is plain JSON so it can cross extension contexts and be
 * produced by a model via tool-calling.
 */

/** Describes an element semantically. At least one field must be provided. */
import type { ApplicationFormGuard } from './results';

export interface ElementTarget {
  /** Reference returned by a previous `snapshot` of the same document. */
  ref?: string;
  /** ARIA role, explicit or implicit (e.g. "button", "link", "textbox"). */
  role?: string;
  /** Accessible name (aria-label, label, text content, title, alt...). */
  name?: string;
  /** Visible text content. */
  text?: string;
  /** Text of an associated <label>. */
  label?: string;
  placeholder?: string;
  /** CSS selector escape hatch. */
  selector?: string;
  /** Exact (trimmed, whitespace-collapsed, case-sensitive) match instead of case-insensitive substring. */
  exact?: boolean;
  /** Zero-based index used to disambiguate among equally good candidates. */
  nth?: number;
  /**
   * Internal (#144): the ref must name exactly the element it names now, never
   * a re-rendered copy. Set by the controller once policy and approval have
   * judged a resolved element; not offered to the model.
   */
  noRebind?: boolean;
}

export type ScrollDirection = 'up' | 'down' | 'left' | 'right' | 'top' | 'bottom';

export type WaitCondition =
  | { kind: 'selector'; selector: string; state?: 'attached' | 'visible' | 'detached' }
  | { kind: 'text'; text: string }
  | { kind: 'urlIncludes'; value: string }
  | { kind: 'loadComplete' }
  | { kind: 'idle'; quietMs?: number };

interface ActionBase {
  /** Target tab. When omitted the controller uses the agent's current working tab. */
  tabId?: number;
  /** Per-action timeout override (ms). */
  timeoutMs?: number;
}

export interface NavigateAction extends ActionBase { type: 'navigate'; url: string }
export interface BackAction extends ActionBase { type: 'back' }
export interface ForwardAction extends ActionBase { type: 'forward' }
export interface ReloadAction extends ActionBase {
  type: 'reload';
  /** Fetches the files of the page again instead of using the browser's stored ones. */
  bypassCache?: boolean;
}
export interface OpenTabAction extends ActionBase { type: 'openTab'; url: string; active?: boolean }
export interface CloseTabAction extends ActionBase { type: 'closeTab' }
export interface SwitchTabAction extends ActionBase { type: 'switchTab' }
export interface ListTabsAction extends ActionBase { type: 'listTabs' }
export interface SnapshotAction extends ActionBase {
  type: 'snapshot';
  /** Only include elements intersecting the viewport. */
  viewportOnly?: boolean;
  maxElements?: number;
  /**
   * Every interactive element in document order, hidden ones included (marked `visible: false`), for deterministic
   * read-only DOM queries (#238). Default: visible elements only, those in the viewport first.
   */
  includeHidden?: boolean;
  /** Internal owner application review; read native form evidence in the top frame only. */
  applicationForms?: boolean;
}
export interface ClickAction extends ActionBase {
  type: 'click';
  target: ElementTarget;
  /** Answers at once instead of waiting for the page to become quiet. The effect is then not verified; the result is `{ at }`, the time of the click. */
  noWait?: boolean;
  /** Internal owner application review; recheck the native destination and reviewed form state before clicking. */
  expectedApplication?: ApplicationFormGuard;
}
export interface TypeAction extends ActionBase {
  type: 'type';
  target: ElementTarget;
  text: string;
  /** Replace existing content (default true). */
  clear?: boolean;
  /** Press Enter after typing. Classified as sensitive (may submit a form). */
  pressEnter?: boolean;
}
export interface PressKeyAction extends ActionBase {
  type: 'pressKey';
  key: string;
  target?: ElementTarget;
}
export interface ScrollAction extends ActionBase {
  type: 'scroll';
  direction?: ScrollDirection;
  /** Pixels; default ~80% of the viewport. */
  amount?: number;
  /** Scroll this element into view instead of scrolling the page. With a direction, and in view: scroll the list or panel it is in. */
  target?: ElementTarget;
}
export interface SelectAction extends ActionBase {
  type: 'select';
  target: ElementTarget;
  /** Option value or visible label. */
  value: string;
}
export interface CheckAction extends ActionBase { type: 'check'; target: ElementTarget; checked: boolean }
export interface ExtractTextAction extends ActionBase {
  type: 'extractText';
  target?: ElementTarget;
  maxLength?: number;
}
export interface WaitForAction extends ActionBase { type: 'waitFor'; condition: WaitCondition }
/** Parts of a read-only page inspection (#144). */
export type InspectPart = 'meta' | 'headings' | 'links' | 'text';
export const INSPECT_PARTS: readonly InspectPart[] = ['meta', 'headings', 'links', 'text'];
export const DEFAULT_INSPECT_PARTS: InspectPart[] = ['meta', 'headings', 'links'];
/**
 * Read-only, deterministic inspection of the current page: address, title,
 * selected metadata, headings, link labels and destinations, visible text.
 */
export interface InspectPageAction extends ActionBase {
  type: 'inspectPage';
  /** Default: meta, headings and links (text only when asked: it is the largest part). */
  include?: InspectPart[];
  maxLinks?: number;
  maxTextLength?: number;
  /** Read headings, links and text from the page's main content only, when it marks one (#144). */
  mainOnly?: boolean;
}
/**
 * Click at a point in the viewport (CSS pixels), for content without DOM
 * elements such as a canvas (Milestone 4.2). The point comes from a screenshot;
 * `expect` describes the view it was taken in, and the click is refused if the
 * page no longer matches it. Always needs the user's approval.
 */
export interface ClickAtAction extends ActionBase {
  type: 'clickAt';
  x: number;
  y: number;
  /** What the agent says is at the point (model text, shown to the user). */
  description: string;
  expect: { documentId: string; scrollX: number; scrollY: number; viewportWidth: number; viewportHeight: number };
}
export interface ScreenshotAction extends ActionBase { type: 'screenshot'; format?: 'png' | 'jpeg'; quality?: number }

export type BrowserAction =
  | NavigateAction
  | BackAction
  | ForwardAction
  | ReloadAction
  | OpenTabAction
  | CloseTabAction
  | SwitchTabAction
  | ListTabsAction
  | SnapshotAction
  | ClickAction
  | TypeAction
  | PressKeyAction
  | ScrollAction
  | SelectAction
  | CheckAction
  | ExtractTextAction
  | InspectPageAction
  | WaitForAction
  | ScreenshotAction
  | ClickAtAction;

export type ActionType = BrowserAction['type'];

/** Actions performed inside the page by the content script. */
export type PageAction = ClickAction | TypeAction | PressKeyAction | ScrollAction | SelectAction | CheckAction | ClickAtAction;
export const PAGE_ACTION_TYPES = ['click', 'type', 'pressKey', 'scroll', 'select', 'check', 'clickAt'] as const satisfies readonly PageAction['type'][];

export function isPageAction(a: BrowserAction): a is PageAction {
  return (PAGE_ACTION_TYPES as readonly string[]).includes(a.type);
}

/** Element-targeting page actions (have a required or optional target). */
export function actionTarget(a: BrowserAction): ElementTarget | undefined {
  return 'target' in a ? a.target : undefined;
}
