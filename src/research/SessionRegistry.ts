import type { KeyValueArea } from '../storage/settings/SettingsStore';
import { AgentError } from '../shared/types/results';
import { readStoredCredential, type BoundCredential } from '../security/credentials';
import { rememberConfiguredUrl } from '../shared/privacy/redaction';
import { PLATFORMS, checkApiBaseUrl, checkConversationUrl } from './platforms';
import { checkContextBudget, checkTokenBudget, DEFAULT_RESEARCH_TIMEOUT_MS, normalizeRequestTimeout } from './limits';
import {
  RESEARCH_PLATFORMS,
  type ResearchSession,
  type ResearchSessionInput,
  type ResearchSessionPatch,
  type ResearchSessionView,
  type SessionCheck,
} from './types';

const SESSIONS_KEY = 'research.sessions';
const KEYS_KEY = 'research.apiKeys';

export const MAX_SESSIONS = 20;
export { DEFAULT_RESEARCH_TIMEOUT_MS };
const MAX_NAME = 60;
const MAX_NOTES = 2000;
const MAX_MODEL = 200;
const MAX_KEY = 1000;

export interface SessionRegistryOptions {
  now?: () => number;
  newId?: () => string;
  /** Refuses deletion while a research project uses the session (wired in phase 6.2). */
  inUse?: (sessionId: string) => Promise<boolean>;
}

const invalid = (message: string) => new AgentError('INVALID_ACTION', message);

/**
 * Research sessions (platform, role, transport, conversation URL, API config)
 * in chrome.storage.local. API keys live in a separate entry and never leave
 * the background worker: views carry only a hint. Writes are serialised.
 *
 * Each key is bound to the API origin it was entered for (#26): it is returned
 * only while the session's API base URL has that origin, and a change of
 * origin without a new key removes it, so one provider's key never reaches
 * another. Keys saved before #26 (bare strings) are bound to the origin the
 * session's consent was given for.
 */
export class SessionRegistry {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(
    private readonly area: KeyValueArea,
    private readonly opts: SessionRegistryOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? (() => crypto.randomUUID());
  }

  async list(): Promise<ResearchSessionView[]> {
    const [sessions, keys] = await Promise.all([this.load(), this.loadKeys()]);
    return sessions.map((s) => view(s, credentialOf(s, keys[s.id])));
  }

  async get(id: string): Promise<ResearchSessionView> {
    const [s, keys] = await Promise.all([this.record(id), this.loadKeys()]);
    return view(s, credentialOf(s, keys[id]));
  }

  /** Background use only (adapters). */
  async record(id: string): Promise<ResearchSession> {
    const s = (await this.load()).find((x) => x.id === id);
    if (!s) throw new AgentError('NOT_FOUND', 'Research session not found.');
    return s;
  }

  /** Background use only (adapters). Never send to UI code. The key with the origin it may be sent to. */
  async apiCredential(id: string): Promise<BoundCredential | undefined> {
    const [sessions, keys] = await Promise.all([this.load(), this.loadKeys()]);
    const s = sessions.find((x) => x.id === id);
    return s ? credentialOf(s, keys[id]) : undefined;
  }

  /** Background use only. Never send to UI code. */
  async apiKey(id: string): Promise<string | undefined> {
    return (await this.apiCredential(id))?.secret;
  }

  /** The enabled coordinator, if any. */
  async coordinator(): Promise<ResearchSession | undefined> {
    return (await this.load()).find((s) => s.enabled && s.role === 'coordinator');
  }

  async researchers(): Promise<ResearchSession[]> {
    return (await this.load()).filter((s) => s.enabled && s.role === 'researcher');
  }

  create(input: ResearchSessionInput): Promise<ResearchSessionView> {
    return this.serial(async () => {
      const sessions = await this.load();
      if (sessions.length >= MAX_SESSIONS) throw invalid(`At most ${MAX_SESSIONS} research sessions.`);
      const t = this.now();
      const draft = build({ id: this.newId(), createdAt: t, updatedAt: t, enabled: true } as ResearchSession, input, t);
      validateAgainst(draft, sessions);
      if (draft.platform === 'custom') rememberConfiguredUrl(draft.conversationUrl);
      const keys = await this.loadKeys();
      applyKey(keys, undefined, draft, input.apiKey);
      await this.area.set({ [SESSIONS_KEY]: [...sessions, draft], [KEYS_KEY]: keys });
      return view(draft, credentialOf(draft, keys[draft.id]));
    });
  }

  update(id: string, patch: ResearchSessionPatch): Promise<ResearchSessionView> {
    return this.serial(async () => {
      const sessions = await this.load();
      const i = sessions.findIndex((s) => s.id === id);
      if (i < 0) throw new AgentError('NOT_FOUND', 'Research session not found.');
      const t = this.now();
      const next = build(sessions[i]!, patch, t);
      next.updatedAt = t;
      validateAgainst(next, sessions);
      if (next.platform === 'custom') rememberConfiguredUrl(next.conversationUrl);
      const keys = await this.loadKeys();
      applyKey(keys, sessions[i]!, next, patch.apiKey);
      const all = sessions.slice();
      all[i] = next;
      await this.area.set({ [SESSIONS_KEY]: all, [KEYS_KEY]: keys });
      return view(next, credentialOf(next, keys[id]));
    });
  }

  remove(id: string): Promise<true> {
    return this.serial(async () => {
      const sessions = await this.load();
      if (!sessions.some((s) => s.id === id)) throw new AgentError('NOT_FOUND', 'Research session not found.');
      if (await this.opts.inUse?.(id)) throw new AgentError('INVALID_STATE', 'A research project uses this session. Stop or delete it first.');
      const keys = await this.loadKeys();
      delete keys[id];
      await this.area.set({ [SESSIONS_KEY]: sessions.filter((s) => s.id !== id), [KEYS_KEY]: keys });
      return true as const;
    });
  }

  recordCheck(id: string, check: SessionCheck): Promise<void> {
    return this.serial(async () => {
      const sessions = await this.load();
      const s = sessions.find((x) => x.id === id);
      if (!s) return;
      s.lastCheck = { ...check, ...(check.message && { message: check.message.slice(0, 300) }) };
      await this.area.set({ [SESSIONS_KEY]: sessions });
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<ResearchSession[]> {
    const raw = (await this.area.get(SESSIONS_KEY))[SESSIONS_KEY];
    const sessions = Array.isArray(raw) ? (structuredClone(raw) as ResearchSession[]) : [];
    // #44 C1: a custom platform's address has no pattern; it is masked by value from the first read on.
    for (const s of sessions) if (s.platform === 'custom') rememberConfiguredUrl(s.conversationUrl);
    return sessions;
  }

  private async loadKeys(): Promise<Record<string, unknown>> {
    const raw = (await this.area.get(KEYS_KEY))[KEYS_KEY];
    return raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {};
  }
}

function view(s: ResearchSession, cred: BoundCredential | undefined): ResearchSessionView {
  const v: ResearchSessionView = { ...s, hasApiKey: !!cred, consented: hasConsent(s) };
  if (cred) v.apiKeyHint = `••••${cred.secret.slice(-4)}`;
  return v;
}

/** The stored key of `s`, only while it is bound to the session's current API origin. */
function credentialOf(s: ResearchSession, raw: unknown): BoundCredential | undefined {
  const cred = readStoredCredential(raw, s.consentOrigin);
  return cred && cred.origin === apiOrigin(s) ? cred : undefined;
}

function apiOrigin(s: ResearchSession): string | undefined {
  if (!s.api?.baseUrl) return undefined;
  const r = checkApiBaseUrl(s.api.baseUrl);
  return 'origin' in r ? r.origin : undefined;
}

/** Consent counts only for the API origin it was given for. */
export function hasConsent(s: ResearchSession): boolean {
  const origin = apiOrigin(s);
  return !!(s.consentAt && origin && s.consentOrigin === origin);
}

/** Saves, keeps, re-binds or drops the key of `next` (`prev`: the session before the change). */
function applyKey(keys: Record<string, unknown>, prev: ResearchSession | undefined, next: ResearchSession, apiKey: string | undefined): void {
  const origin = apiOrigin(next);
  if (apiKey === undefined) {
    if (!(next.id in keys)) return;
    // A key keeps its origin; a different origin drops it (#26).
    const cred = readStoredCredential(keys[next.id], prev?.consentOrigin);
    if (cred && cred.origin === origin) keys[next.id] = cred;
    else delete keys[next.id];
    return;
  }
  const k = apiKey.trim();
  if (k.length > MAX_KEY) throw invalid('That API key is too long.');
  if (/\s/.test(k)) throw invalid('An API key cannot contain spaces.');
  if (!k) {
    delete keys[next.id];
    return;
  }
  if (!origin) throw invalid('Enter the API base URL before its key.');
  keys[next.id] = { secret: k, origin } satisfies BoundCredential;
}

/** Applies input to a copy of `base` and normalises every field. Throws on invalid values. */
function build(base: ResearchSession, input: ResearchSessionPatch, now: number): ResearchSession {
  const s: ResearchSession = structuredClone(base);
  if (input.name !== undefined) s.name = input.name.trim().replace(/\s+/g, ' ');
  if (input.platform !== undefined) s.platform = input.platform;
  if (input.role !== undefined) s.role = input.role;
  if (input.transport !== undefined) s.transport = input.transport;
  if (input.enabled !== undefined) s.enabled = input.enabled;

  if (!s.name || s.name.length > MAX_NAME) throw invalid(`Give the session a name (up to ${MAX_NAME} characters).`);
  if (!RESEARCH_PLATFORMS.includes(s.platform)) throw invalid('Unknown platform.');
  if (s.role !== 'coordinator' && s.role !== 'researcher') throw invalid('Role must be coordinator or researcher.');
  if (s.transport !== 'api' && s.transport !== 'manual') throw invalid('Transport must be api or manual.');

  if (input.notes !== undefined) {
    const n = input.notes.trim();
    if (n.length > MAX_NOTES) throw invalid(`Notes are limited to ${MAX_NOTES} characters.`);
    if (n) s.notes = n;
    else delete s.notes;
  }

  if (input.conversationUrl !== undefined) {
    if (input.conversationUrl.trim()) s.conversationUrl = input.conversationUrl.trim();
    else delete s.conversationUrl;
  }
  // Re-checked on every change: a platform change can invalidate a stored URL.
  if (s.conversationUrl) {
    const r = checkConversationUrl(s.platform, s.conversationUrl);
    if ('error' in r) throw invalid(r.error);
    s.conversationUrl = r.url;
  }

  if (input.api !== undefined) {
    const cur = s.api ?? { baseUrl: '', model: '', timeoutMs: DEFAULT_RESEARCH_TIMEOUT_MS };
    const merged = { ...cur, ...input.api };
    // Request timeout and context budget are separate limits (#6); see limits.ts.
    const budget = checkContextBudget(merged.contextBudgetChars);
    if ('error' in budget) throw invalid(budget.error);
    const tokenBudget = checkTokenBudget(merged.contextBudgetTokens, s.platform);
    if ('error' in tokenBudget) throw invalid(tokenBudget.error);
    s.api = {
      baseUrl: (merged.baseUrl ?? '').trim() || PLATFORMS[s.platform].defaultApiBaseUrl || '',
      model: (merged.model ?? '').trim(),
      timeoutMs: normalizeRequestTimeout(merged.timeoutMs),
      ...(budget.value !== undefined && { contextBudgetChars: budget.value }),
      ...(tokenBudget.value !== undefined && { contextBudgetTokens: tokenBudget.value }),
    };
  } else if (s.transport === 'api' && !s.api && PLATFORMS[s.platform].defaultApiBaseUrl) {
    s.api = { baseUrl: PLATFORMS[s.platform].defaultApiBaseUrl!, model: '', timeoutMs: DEFAULT_RESEARCH_TIMEOUT_MS };
  }
  if (s.api) {
    // Re-checked on every change (#133): a platform change can leave a token budget with no estimator.
    if (input.api === undefined && s.api.contextBudgetTokens) {
      const t = checkTokenBudget(s.api.contextBudgetTokens, s.platform);
      if ('error' in t) throw invalid(t.error);
    }
    if (s.api.model.length > MAX_MODEL) throw invalid('That model name is too long.');
    if (s.api.baseUrl) {
      const r = checkApiBaseUrl(s.api.baseUrl);
      if ('error' in r) throw invalid(r.error);
      s.api.baseUrl = r.url;
    }
  }

  if (s.transport === 'api') {
    if (!s.api?.baseUrl) throw invalid('API sessions need an API base URL.');
    if (!s.api.model) throw invalid('API sessions need a model name.');
  } else if (!s.conversationUrl) {
    throw invalid('Manual sessions need the conversation URL to open.');
  }

  // Consent belongs to an origin: a new origin needs it again.
  const origin = apiOrigin(s);
  if (input.consent === true && origin) {
    s.consentAt = now;
    s.consentOrigin = origin;
  } else if (input.consent === false || (s.consentOrigin && s.consentOrigin !== origin)) {
    delete s.consentAt;
    delete s.consentOrigin;
  }
  if (s.transport === 'api' && s.enabled && !hasConsent(s)) {
    throw new AgentError('CONSENT_REQUIRED', `Confirm that research prompts and answers may be sent to ${origin}.`);
  }
  return s;
}

function validateAgainst(s: ResearchSession, all: ResearchSession[]): void {
  const others = all.filter((o) => o.id !== s.id);
  if (others.some((o) => o.name.toLowerCase() === s.name.toLowerCase())) throw invalid(`A session named "${s.name}" already exists.`);
  if (s.enabled && s.role === 'coordinator') {
    const other = others.find((o) => o.enabled && o.role === 'coordinator');
    if (other) throw new AgentError('INVALID_STATE', `"${other.name}" is already the coordinator. Disable it or make it a researcher first.`);
  }
}
