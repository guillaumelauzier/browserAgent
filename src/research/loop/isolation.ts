/**
 * Cross-project isolation and private-identifier redaction for the research
 * loop (issue #43). See docs/RESEARCH-LOOP-SECURITY.md.
 *
 *  - A conversation belongs to one unfinished project at a time: two projects
 *    typing into the same chat would mix their assignments and markers.
 *  - A Drive file proves one assignment in one project: a document verified
 *    for project A never counts for project B (even with the same folder).
 *  - Private conversation URLs are not written to the audit log or console
 *    logs; a stable, non-reversible reference identifies them instead.
 */
import { PLATFORM_ORIGINS, conversationIdentity } from './identity';
import { LOOP_AGENTS, SESSION_LABEL, type LoopConfig, type LoopProject, type LoopProjectDetail, type LoopSessionKey } from './types';

const FINISHED: readonly LoopProject['status'][] = ['completed', 'stopped', 'failed'];

function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/** `platform#hash` for a conversation URL; the URL and its id cannot be read back from it. */
export function conversationRef(url: string | undefined): string {
  const id = conversationIdentity(url);
  return id ? `${id.platform}#${fnv(`${id.platform}:${id.key}`)}` : 'unknown#00000000';
}

/** The origin of a conversation URL plus its reference, safe for the audit log. */
export function redactedConversationUrl(url: string): string {
  let origin = 'https://invalid.invalid';
  try {
    origin = new URL(url).origin;
  } catch {
    /* keep the placeholder */
  }
  return `${origin}/#${conversationRef(url).replace('#', '-')}`;
}

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/g;

const PLATFORM_HOSTS = new Set(Object.values(PLATFORM_ORIGINS).flatMap((list) => list.map((o) => new URL(o.replace('/*', '/')).hostname)));

/**
 * Replaces chat-platform URLs inside free text (error messages, logs) with a
 * reference: conversations by their non-reversible reference, any other page
 * on those hosts by its host only. Other links are kept.
 */
export function redactConversationUrls(text: string): string {
  return text.replace(URL_RE, (match) => {
    // Sentence punctuation after a link is not part of it.
    const tail = /[.,;:!?]+$/.exec(match)?.[0] ?? '';
    const u = match.slice(0, match.length - tail.length);
    if (conversationIdentity(u)) return `[conversation ${conversationRef(u)}]${tail}`;
    try {
      const host = new URL(u).hostname;
      return PLATFORM_HOSTS.has(host) ? `[${host} page]${tail}` : match;
    } catch {
      return match;
    }
  });
}

function urls(c: Pick<LoopConfig, 'coordinatorUrl' | 'agents'>): { session: LoopSessionKey; url: string }[] {
  const out: { session: LoopSessionKey; url: string }[] = [{ session: 'coordinator', url: c.coordinatorUrl }];
  for (const a of LOOP_AGENTS) if (c.agents[a].url) out.push({ session: a, url: c.agents[a].url! });
  return out;
}

const keyOf = (url: string) => {
  const id = conversationIdentity(url);
  return id ? `${id.platform}:${id.key}` : undefined;
};

/** The conversations of the researcher pool a loop is linked to, by loop ID (#36). */
export type LoopPools = ReadonlyMap<string, readonly { session: LoopSessionKey; url: string }[]>;

/**
 * The first conversation in `config` that another unfinished project already
 * uses (in any role), or undefined. Finished projects keep their history and
 * release their conversations. `pools` adds the researchers of linked pools,
 * on both sides: without them, an unlinked loop and a linked one could type
 * into the same conversation.
 */
export function conversationConflict(selfId: string, config: Pick<LoopConfig, 'coordinatorUrl' | 'agents'>, projects: readonly LoopProject[], pools: LoopPools = new Map()): { session: LoopSessionKey; otherProject: string; message: string } | undefined {
  const mine = new Map<string, LoopSessionKey>();
  for (const u of [...(pools.get(selfId) ?? []), ...urls(config)]) {
    const k = keyOf(u.url);
    if (k) mine.set(k, u.session);
  }
  for (const other of projects) {
    if (other.id === selfId || FINISHED.includes(other.status)) continue;
    for (const u of [...urls(other.config), ...(pools.get(other.id) ?? [])]) {
      const k = keyOf(u.url);
      const session = k ? mine.get(k) : undefined;
      if (!session) continue;
      return {
        session,
        otherProject: other.config.projectName,
        message: `The ${SESSION_LABEL[session]} conversation is already used by the unfinished project "${other.config.projectName}". Use a separate conversation, or stop that project first.`,
      };
    }
  }
  return undefined;
}

/** File ids already proving an assignment, in this project or any other. */
export function claimedFiles(details: readonly Pick<LoopProjectDetail, 'assignments'>[]): string[] {
  return [...new Set(details.flatMap((d) => d.assignments.flatMap((a) => (a.artifact ? [a.artifact.fileId] : []))))];
}
