import { AgentError, type BoundingBox, type FrameInfo, type PageSnapshot, type ResolvedElement } from '../../shared/types/results';
import type { SnapshotOptions } from '../../shared/types/messages';
import { LIMITS } from '../../shared/constants';
import type { ContentPort, FramePort } from '../content-bridge/ContentBridge';
import { frameRefPrefix, qualifyRef } from './frameRefs';

/** Whether the agent may read a frame whose document is at `url`. */
export type FramePolicy = (url: string) => { allowed: true } | { allowed: false; reason: string; restricted?: boolean };

export interface FrameLimits {
  /** Frames read per snapshot, all depths together. */
  maxFrames: number;
  /** 1 = frames of the top document only. */
  maxDepth: number;
  /** Frames smaller than this (either side, CSS px) are skipped: trackers, hidden helpers. */
  minSize: number;
  /** Per request to a frame. */
  timeoutMs: number;
}

export const DEFAULT_FRAME_LIMITS: FrameLimits = { maxFrames: 10, maxDepth: 3, minSize: 8, timeoutMs: 3_000 };

/** The document a frame held when it was last read: refs into it are valid only while it is the same. */
export interface FrameDocument {
  documentId: string;
  url: string;
}

interface Pending {
  frame: FrameInfo;
  /** Top-level position of the parent document's viewport origin. */
  offset: { x: number; y: number };
  /** Part of the top-level viewport the parent document is visible in. */
  clip: BoundingBox;
  depth: number;
}

function translate(b: BoundingBox, o: { x: number; y: number }): BoundingBox {
  return { x: b.x + o.x, y: b.y + o.y, width: b.width, height: b.height };
}

export function intersect(a: BoundingBox, b: BoundingBox): BoundingBox | undefined {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const r = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return r > x && bottom > y ? { x, y, width: r - x, height: bottom - y } : undefined;
}

/**
 * Reads the embedded frames of a page through their own content scripts and
 * merges them into the top document's snapshot (phase 4.3).
 *
 * Which frame is drawn in which <iframe>: the parent's content script posts a
 * random token into each frame element's window, and each frame's content
 * script keeps the tokens its parent sent. A frame is matched to an element
 * only when exactly one frame claims the element's token and claims nothing
 * else, and its viewport has the element's size. Anything else (a page
 * replaying tokens, a frame that did not answer) leaves the frame unread,
 * and screenshots black out unread frames whole.
 *
 * Then, per matched frame: its URL is checked against the policy before
 * anything is read; its elements get refs "f<frameId>:e<n>" and boxes in
 * top-level px; its sensitive fields join the snapshot's list. It never
 * throws for a frame: a failure only changes that frame's access.
 */
export class FrameReader {
  private readonly docs = new Map<number, Map<number, FrameDocument>>();

  constructor(
    private readonly content: ContentPort,
    private readonly port: FramePort | undefined,
    private readonly limits: FrameLimits = DEFAULT_FRAME_LIMITS,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  /** The document a frame held when last read in this tab. */
  known(tabId: number, frameId: number): FrameDocument | undefined {
    return this.docs.get(tabId)?.get(frameId);
  }

  forgetTab(tabId: number): void {
    this.docs.delete(tabId);
  }

  /** Tokens each frame reports from its parent; asked again (briefly) until the wanted ones arrive. */
  private async claimsFor(tabId: number, ids: number[], wanted: string[], claims: Map<number, string[]>): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt++) {
      await Promise.all(
        ids.map(async (frameId) => {
          const got = await this.content.request(tabId, { type: 'frameTokens' }, this.limits.timeoutMs, { frameId }).catch(() => [] as string[]);
          claims.set(frameId, Array.isArray(got) ? got : []);
        }),
      );
      const seen = new Set([...claims.values()].flat());
      if (wanted.every((t) => seen.has(t))) return;
      await this.sleep(40); // the token is delivered as a message: give it a moment
    }
  }

  /**
   * Snapshot of a page and its frames. The frames' content scripts are
   * injected first, so they are listening when the page's snapshot posts
   * their tokens.
   */
  async snapshot(tabId: number, takeTop: () => Promise<PageSnapshot>, opts: SnapshotOptions, policy: FramePolicy): Promise<PageSnapshot> {
    const ids = this.port ? await this.port.injectAllFrames(tabId).catch(() => [] as number[]) : [];
    return this.expand(tabId, await takeTop(), opts, policy, ids);
  }

  /** Merges the frames into a page snapshot taken after their content scripts were injected (`ids`). */
  async expand(tabId: number, top: PageSnapshot, opts: SnapshotOptions, policy: FramePolicy, ids: number[]): Promise<PageSnapshot> {
    if (!top.frames.length) return top;
    const viewport: BoundingBox = { x: 0, y: 0, width: top.viewport.width, height: top.viewport.height };
    const frames: FrameInfo[] = [];
    const elements: ResolvedElement[] = [...top.elements];
    const sensitive = top.sensitive ? [...top.sensitive] : undefined;
    let truncated = top.truncated;
    let budget = this.limits.maxFrames;
    const read = this.docs.get(tabId) ?? new Map<number, FrameDocument>();
    const claims = new Map<number, string[]>();

    let queue: Pending[] = top.frames.map((frame) => ({ frame, offset: { x: 0, y: 0 }, clip: viewport, depth: 1 }));
    while (queue.length) {
      // One depth at a time: a level's tokens were posted by the snapshots of the level above.
      const level = queue;
      queue = [];
      const todo: { item: Pending; out: FrameInfo; visible: BoundingBox | undefined }[] = [];
      for (const item of level) {
        const { token: _token, frameId: _id, ...rest } = item.frame;
        const box = translate(item.frame.box, item.offset);
        const visible = intersect(box, item.clip);
        const out: FrameInfo = { ...rest, box, depth: item.depth };
        frames.push(out);
        if (box.width < this.limits.minSize || box.height < this.limits.minSize) skip(out, 'Too small to matter.');
        else if (opts.viewportOnly && !visible) skip(out, 'Outside the visible part of the page.');
        else if (item.depth > this.limits.maxDepth) skip(out, `Nested more than ${this.limits.maxDepth} frames deep.`);
        else if (budget <= 0) skip(out, `Only ${this.limits.maxFrames} frames are read per snapshot.`);
        else {
          budget--;
          todo.push({ item, out, visible });
        }
      }
      if (!todo.length) continue;
      const wanted = todo.map((t) => t.item.frame.token).filter((t): t is string => !!t);
      if (wanted.length && ids.length) await this.claimsFor(tabId, ids, wanted, claims);

      for (const { item, out, visible } of todo) {
        const frameId = this.match(item.frame.token, claims, out);
        if (frameId === undefined) {
          if (!out.access) await this.explainUnmatched(item.frame, out);
          continue;
        }
        out.frameId = frameId;
        out.ref = frameRefPrefix(frameId);
        const target = { frameId, ...(item.frame.src && { urlHint: item.frame.src }) };
        try {
          // Check the frame's own URL before reading anything from it.
          const info = await this.content.request(tabId, { type: 'pageInfo' }, this.limits.timeoutMs, target);
          out.url = info.url;
          out.title = info.title;
          const verdict = policy(info.url);
          if (!verdict.allowed) {
            skip(out, verdict.reason, verdict.restricted ? 'restricted' : 'blocked');
            continue;
          }
          const snap = await this.content.request(tabId, { type: 'snapshot', options: opts }, this.limits.timeoutMs, target);
          if (!snap.sensitive) {
            skip(out, 'The frame did not report its sensitive fields.', 'unavailable');
            continue;
          }
          // The document must fill the element it was matched to; otherwise its boxes would land elsewhere.
          if (Math.abs(snap.viewport.width - out.box.width) > 2 || Math.abs(snap.viewport.height - out.box.height) > 2) {
            skip(out, 'The frame\'s size does not match its place on the page (scaled, or not the frame it seemed).', 'unavailable');
            continue;
          }
          out.access = 'read';
          out.url = snap.url;
          read.set(frameId, { documentId: snap.documentId, url: snap.url });
          const origin = { x: out.box.x, y: out.box.y };
          const area = visible ?? { x: out.box.x, y: out.box.y, width: 0, height: 0 };
          for (const el of snap.elements) {
            const b = translate(el.box, origin);
            const inViewport = el.inViewport && !!intersect(b, area);
            if (opts.viewportOnly && !inViewport) continue;
            elements.push({ ...el, ref: qualifyRef(frameId, el.ref), box: b, inViewport });
          }
          truncated += snap.truncated;
          for (const s of snap.sensitive) {
            const b = intersect(translate(s.box, origin), area);
            if (b) sensitive?.push({ kind: s.kind, box: b });
          }
          for (const child of snap.frames) queue.push({ frame: child, offset: origin, clip: area, depth: item.depth + 1 });
        } catch (err) {
          const e = err instanceof AgentError ? err : new AgentError('INTERNAL', String(err));
          if (e.code === 'PERMISSION_REQUIRED') skip(out, `Access to ${hostOf(item.frame.src) ?? 'its site'} has not been granted.`, 'no_permission');
          else if (e.code === 'RESTRICTED_PAGE') skip(out, 'The browser does not allow extensions in this frame.', 'restricted');
          else skip(out, `The frame did not answer (${e.message}).`, 'unavailable');
        }
      }
    }
    if (read.size) this.docs.set(tabId, read);

    // Visible first, then document order; frames' elements follow their page's.
    const max = Math.max(1, Math.min(opts.maxElements ?? LIMITS.snapshotMaxElements, 2000));
    // #238: a query snapshot keeps document order (its positions are "first", "2nd", "last").
    const ordered = opts.includeHidden ? elements : [...elements.filter((e) => e.inViewport), ...elements.filter((e) => !e.inViewport)];
    return {
      ...top,
      elements: ordered.slice(0, max),
      truncated: truncated + Math.max(0, ordered.length - max),
      frames,
      ...(sensitive && { sensitive }),
    };
  }

  /** The one frame that claims this token and nothing else; otherwise records why not. */
  private match(token: string | undefined, claims: Map<number, string[]>, out: FrameInfo): number | undefined {
    if (!token) return undefined;
    const holders = [...claims].filter(([, tokens]) => tokens.includes(token));
    if (!holders.length) return undefined;
    if (holders.length > 1 || holders[0]![1].length !== 1) {
      skip(out, 'The frame could not be identified with certainty (the page may be interfering), so it was not read.', 'unavailable');
      return undefined;
    }
    return holders[0]![0];
  }

  /** No frame claimed the element: say whether that is for lack of access. */
  private async explainUnmatched(frame: FrameInfo, out: FrameInfo): Promise<void> {
    if (!/^https?:/i.test(frame.src)) return skip(out, 'The browser does not let extensions into this frame.', 'restricted');
    const granted = this.port ? await this.port.hasAccess(frame.src).catch(() => false) : false;
    if (!granted) return skip(out, `Access to ${hostOf(frame.src) ?? 'its site'} has not been granted.`, 'no_permission');
    skip(out, 'The frame did not answer.', 'unavailable');
  }
}

function skip(out: FrameInfo, reason: string, access: NonNullable<FrameInfo['access']> = 'skipped'): void {
  out.access = access;
  out.reason = reason;
}

export function hostOf(url: string | undefined): string | undefined {
  try {
    return url ? new URL(url).host || undefined : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Per tab, the origins of embedded frames that could not be read because
 * their site was not granted. The panel offers to grant them (a user gesture
 * is required); nothing is requested automatically.
 */
export class FrameAccessTracker {
  private readonly byTab = new Map<number, string[]>();

  /** Records a snapshot's frames; returns true when the list for the tab changed. */
  update(tabId: number, frames: readonly FrameInfo[]): boolean {
    const patterns = new Set<string>();
    for (const f of frames) {
      if (f.access !== 'no_permission') continue;
      const p = permissionPatternOf(f.src);
      if (p) patterns.add(p);
    }
    const next = [...patterns].sort();
    const prev = this.byTab.get(tabId) ?? [];
    if (next.length) this.byTab.set(tabId, next);
    else this.byTab.delete(tabId);
    return JSON.stringify(prev) !== JSON.stringify(next);
  }

  get(tabId: number): string[] {
    return this.byTab.get(tabId) ?? [];
  }

  forget(tabId: number): void {
    this.byTab.delete(tabId);
  }
}

function permissionPatternOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? `${u.protocol}//${u.hostname}/*` : undefined;
  } catch {
    return undefined;
  }
}
