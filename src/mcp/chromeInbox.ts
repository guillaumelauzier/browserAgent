import type { TabsPort } from '../browser/tabs/TabManager';
import type { ProjectService } from '../projects/ProjectService';
import { decideScope } from '../projects/scope';
import { framePolicy } from '../security/policy/SecurityPolicy';
import type { Settings } from '../shared/types/settings';
import { INBOX_CHANNEL, InboxError, LocalTaskInbox, type InboxCommand, type Target } from './inbox';

const STORAGE_KEY = 'mcp.localTaskInbox.v1';
const PRIVATE_SERVICE_HOSTS = /(^|\.)(?:chatgpt\.com|openai\.com|gemini\.google\.com|perplexity\.ai|claude\.ai|drive\.google\.com|docs\.google\.com|accounts\.google\.com)$/i;

/** Runs in the isolated world. No DOM values or free-form strings come back. */
function probe(address: string, readTitle: boolean) {
  if (location.href !== address || ('prerendering' in document && document.prerendering === true) ||
      (readTitle && document.readyState !== 'complete')) return undefined;
  return { matched: true, ...(readTitle && { present: document.title.trim().length > 0 }) };
}

export function chromeInbox(d: { projects: ProjectService; tabs: TabsPort; settings: () => Promise<Settings>; trusted: Promise<boolean> }) {
  async function allowed(tabId: number, address: string) {
    if (PRIVATE_SERVICE_HOSTS.test(new URL(address).hostname)) return undefined;
    const { projects } = await d.projects.list();
    const scope = decideScope(projects, { url: address, action: 'observe' });
    if (!scope.ok || !framePolicy((await d.settings()).domainPolicy)(address).allowed) return undefined;
    const project = projects.find((p) => p.id === scope.projectId);
    if (!project || project.config.roles.length || !project.config.environments.some((e) => e.id === scope.environmentId && e.kind === 'test')) return undefined;
    const tab = await d.tabs.get(tabId);
    if (tab.url !== address || await d.projects.check({ phase: 'page', action: { type: 'inspectPage', tabId }, tab })) return undefined;
    return { projectId: scope.projectId, environmentId: scope.environmentId, revision: project.revision };
  }

  return new LocalTaskInbox({
    async read() {
      if (!await d.trusted) throw new InboxError('Private session storage is unavailable. Reopen the extension before pairing.');
      return (await chrome.storage.session.get(STORAGE_KEY))[STORAGE_KEY] as Awaited<ReturnType<import('./inbox').InboxPorts['read']>> ?? [];
    },
    save: (grants) => chrome.storage.session.set({ [STORAGE_KEY]: grants }),
    async current(expected?: Target) {
      try {
        const tab = expected ? await d.tabs.get(expected.tabId) : await d.tabs.getActive();
        if (!tab || (expected && tab.url !== expected.address)) return undefined;
        const scope = await allowed(tab.id, tab.url);
        if (!scope || (expected && (scope.projectId !== expected.projectId || scope.environmentId !== expected.environmentId || scope.revision !== expected.revision))) return undefined;
        const target = expected ? { tabId: tab.id, documentIds: [expected.documentId] } : { tabId: tab.id, frameIds: [0] };
        const [verified] = await chrome.scripting.executeScript({ target, func: probe, args: [tab.url, false] });
        if (verified?.frameId !== 0 || !verified.documentId || !verified.result?.matched) return undefined;
        if (!expected && (await d.tabs.getActive())?.id !== tab.id) return undefined;
        return { ...scope, tabId: tab.id, documentId: verified.documentId, address: tab.url };
      } catch { return undefined; }
    },
    async observe(target: Target) {
      const scope = await allowed(target.tabId, target.address);
      if (!scope || scope.projectId !== target.projectId || scope.environmentId !== target.environmentId || scope.revision !== target.revision) return undefined;
      const [verified] = await chrome.scripting.executeScript({
        target: { tabId: target.tabId, documentIds: [target.documentId] }, func: probe, args: [target.address, true],
      });
      if (verified?.frameId !== 0 || verified.documentId !== target.documentId || typeof verified.result?.present !== 'boolean') return undefined;
      return verified.result.present ? 'title_present' : 'title_missing';
    },
  });
}

export function inboxMessage(value: unknown): value is { channel: typeof INBOX_CHANNEL; command: InboxCommand } {
  if (!value || typeof value !== 'object' || !('channel' in value) || value.channel !== INBOX_CHANNEL) return false;
  return 'command' in value && value.command !== null && typeof value.command === 'object' && 'operation' in value.command;
}
