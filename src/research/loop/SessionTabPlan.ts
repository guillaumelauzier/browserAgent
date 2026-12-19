import { checkLoopConversationUrl, conversationIdentity, sameConversation } from './identity';
import type { LoopPlatform } from './types';

export interface SessionTabPreferences {
  autoOpenOnSave: boolean;
  reuseExistingTabs: boolean;
  groupByProject: boolean;
  restoreMissingTabs: boolean;
  openInBackground: boolean;
  startAuthorizedResearch: boolean;
}

/** Safe defaults for new installations; owner preferences are local configuration. */
export const DEFAULT_SESSION_TAB_PREFERENCES: Readonly<SessionTabPreferences> = {
  autoOpenOnSave: false,
  reuseExistingTabs: true,
  groupByProject: true,
  restoreMissingTabs: false,
  openInBackground: true,
  startAuthorizedResearch: false,
};

export interface ConfiguredSessionTab {
  projectId: string;
  sessionId: string;
  platform: LoopPlatform;
  url: string;
  enabled: boolean;
  archived?: boolean;
}

export interface ExistingSessionTab {
  id: number;
  url: string;
}

export type SessionTabAction =
  | { kind: 'reuse'; projectId: string; sessionId: string; tabId: number }
  | { kind: 'open'; projectId: string; sessionId: string; url: string; active: boolean };

export type SessionTabPlan = { ok: true; actions: SessionTabAction[] } | { ok: false; reason: string };

/** Pure preflight only. Does not navigate, group, persist, or authorize research.
 * Caller must enforce domain policy, account identity, permissions and leases
 * again before executing any action. Never log the plan's private URLs.
 */
export function planSessionTabs(
  sessions: readonly ConfiguredSessionTab[],
  existing: readonly ExistingSessionTab[],
  preferences: Readonly<SessionTabPreferences>,
  maxNewTabs: number,
): SessionTabPlan {
  if (!Number.isSafeInteger(maxNewTabs) || maxNewTabs < 0) return { ok: false, reason: 'Invalid tab budget.' };
  const identities = new Set<string>();
  const sessionIds = new Set<string>();
  const actions: SessionTabAction[] = [];
  let newTabs = 0;
  for (const s of sessions) {
    if (!s.enabled || s.archived) continue;
    if (!s.projectId.trim() || !s.sessionId.trim()) return { ok: false, reason: 'Missing session identity.' };
    const sessionKey = JSON.stringify([s.projectId, s.sessionId]);
    if (sessionIds.has(sessionKey)) return { ok: false, reason: 'Duplicate session identity.' };
    sessionIds.add(sessionKey);
    const checked = checkLoopConversationUrl(s.platform, s.url);
    if ('error' in checked) return { ok: false, reason: 'Invalid conversation URL.' };
    const identity = conversationIdentity(checked.url);
    if (!identity) return { ok: false, reason: 'Invalid conversation identity.' };
    const key = JSON.stringify([identity.platform, identity.key]);
    if (identities.has(key)) return { ok: false, reason: 'Conversation assigned more than once.' };
    identities.add(key);
    const matches = existing.filter(t => sameConversation(t.url, checked.url));
    if (preferences.reuseExistingTabs && matches.length > 1) return { ok: false, reason: 'Ambiguous existing tabs.' };
    if (preferences.reuseExistingTabs && matches.length === 1) {
      const match = matches[0];
      if (!match) return { ok: false, reason: 'Existing tab match missing.' };
      actions.push({ kind: 'reuse', projectId: s.projectId, sessionId: s.sessionId, tabId: match.id });
    } else {
      if (++newTabs > maxNewTabs) return { ok: false, reason: 'New tab budget exceeded.' };
      actions.push({ kind: 'open', projectId: s.projectId, sessionId: s.sessionId, url: checked.url, active: !preferences.openInBackground });
    }
  }
  return { ok: true, actions };
}
