import type { ResearchPlatform } from './types';

export interface PlatformInfo {
  id: ResearchPlatform;
  label: string;
  /** Hosts a configured conversation URL may point at (with an optional path prefix). Empty: any https host. */
  conversationHosts: { host: string; pathPrefix?: string }[];
  /** Documented OpenAI-compatible endpoint; editable by the user. */
  defaultApiBaseUrl?: string;
}

export const PLATFORMS: Record<ResearchPlatform, PlatformInfo> = {
  chatgpt: {
    id: 'chatgpt',
    label: 'ChatGPT (OpenAI)',
    conversationHosts: [{ host: 'chatgpt.com' }, { host: 'chat.openai.com' }],
    defaultApiBaseUrl: 'https://api.openai.com/v1',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini (Google)',
    conversationHosts: [{ host: 'gemini.google.com' }],
    defaultApiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  perplexity: {
    id: 'perplexity',
    label: 'Perplexity',
    conversationHosts: [{ host: 'www.perplexity.ai' }, { host: 'perplexity.ai' }],
    defaultApiBaseUrl: 'https://api.perplexity.ai',
  },
  grok: {
    id: 'grok',
    label: 'Grok (xAI)',
    conversationHosts: [{ host: 'grok.com' }, { host: 'x.com', pathPrefix: '/i/grok' }],
    defaultApiBaseUrl: 'https://api.x.ai/v1',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    conversationHosts: [{ host: 'chat.deepseek.com' }],
    defaultApiBaseUrl: 'https://api.deepseek.com',
  },
  custom: { id: 'custom', label: 'Other (OpenAI-compatible)', conversationHosts: [] },
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_URL = 2048;

function parse(raw: string): URL | null {
  if (!raw || raw.length > MAX_URL) return null;
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
}

/**
 * A conversation URL must be https, carry no credentials, and be on the platform's own site.
 * Returns the normalised URL or an error message.
 */
export function checkConversationUrl(platform: ResearchPlatform, raw: string): { url: string } | { error: string } {
  const u = parse(raw);
  const info = PLATFORMS[platform];
  if (!u || u.protocol !== 'https:') return { error: 'The conversation URL must be a full https:// link.' };
  if (u.username || u.password) return { error: 'The conversation URL must not contain a username or password.' };
  const host = u.hostname.toLowerCase();
  if (info.conversationHosts.length) {
    const ok = info.conversationHosts.some((h) => h.host === host && (!h.pathPrefix || u.pathname === h.pathPrefix || u.pathname.startsWith(`${h.pathPrefix}/`)));
    if (!ok) return { error: `A ${info.label} conversation URL must be on ${info.conversationHosts.map((h) => h.host + (h.pathPrefix ?? '')).join(' or ')}.` };
  }
  return { url: u.toString() };
}

/** API base URLs: https, or http only for this computer (local model servers). */
export function checkApiBaseUrl(raw: string): { url: string; origin: string } | { error: string } {
  const u = parse(raw);
  if (!u || (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname)))) {
    return { error: 'The API base URL must be https:// (http:// is allowed only for localhost).' };
  }
  if (u.username || u.password) return { error: 'Put the API key in the key field, not in the URL.' };
  if (u.search || u.hash) return { error: 'The API base URL must not contain a query or fragment.' };
  return { url: u.toString().replace(/\/+$/, ''), origin: u.origin };
}
