/**
 * Background service worker: composition root. Wires the browser layer,
 * security services and storage, then routes side-panel messages.
 */
import { BrowserController } from '../../src/browser/BrowserController';
import { ContentBridge } from '../../src/browser/content-bridge/ContentBridge';
import { NavigationController, chromeHistoryNavigator } from '../../src/browser/navigation/NavigationController';
import { ScreenshotController } from '../../src/browser/screenshots/ScreenshotController';
import { TabManager } from '../../src/browser/tabs/TabManager';
import { EventHub } from '../../src/background/EventHub';
import { routeRequest } from '../../src/background/router';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { IndexedDbAuditLog } from '../../src/security/audit/AuditLog';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { SettingsStore, chromeLocalArea } from '../../src/storage/settings/SettingsStore';
import { createLogger } from '../../src/shared/logging/logger';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { IndexedDbTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { ProviderStore } from '../../src/agent/providers/ProviderStore';
import { createProvider } from '../../src/agent/providers/providerFactory';
import { EVENT_PORT_NAME, type UiRequest } from '../../src/shared/types/messages';

const log = createLogger('background');

let dbPromise: Promise<IDBDatabase> | null = null;
const getDb = () => (dbPromise ??= openDatabase().catch((e: unknown) => {
  dbPromise = null;
  throw e;
}));

const hub = new EventHub();
const settings = new SettingsStore(chromeLocalArea());
const approvals = new ApprovalManager();
const audit = new IndexedDbAuditLog(getDb);
const tabs = new TabManager(chrome.tabs, chrome.storage.session);
const navigation = new NavigationController(chrome.tabs, tabs, chromeHistoryNavigator);
const content = new ContentBridge();
const screenshots = new ScreenshotController();

const controller = new BrowserController({
  tabs,
  navigation,
  content,
  screenshots,
  approvals,
  audit,
  getSettings: () => settings.get(),
  emit: (entry) => hub.emit({ type: 'timeline', entry }),
});

const providers = new ProviderStore(chromeLocalArea());
const orchestrator = new ExecutionOrchestrator({
  repo: new IndexedDbTaskRepository(getDb),
  executeAction: (action) => controller.executeAction(action, { initiator: 'agent' }),
  getProvider: () => createProvider(providers),
  getSettings: () => settings.get(),
  getTab: (tabId) => tabs.get(tabId).catch(() => undefined),
  cancelApprovals: () => approvals.cancelAll(),
  emit: (task) => hub.emit({ type: 'task', task }),
});
// Tasks that were running when the worker was last terminated become paused (never auto-restarted).
void orchestrator.recover().catch((e: unknown) => log.error('task recovery failed', { error: String(e) }));

approvals.onChange((e) => {
  if (e.type === 'requested') hub.emit({ type: 'approvalRequested', approval: e.approval });
  else hub.emit({ type: 'approvalResolved', id: e.id, approved: e.approved });
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((e: unknown) => log.warn('setPanelBehavior failed', { error: String(e) }));
});

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === 'local') settings.invalidate();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void tabs.forget(tabId);
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== EVENT_PORT_NAME) return;
  hub.attach(port);
  // Heartbeat messages from the panel keep the worker alive during long actions.
  port.onMessage.addListener(() => undefined);
});

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  // Only accept requests from our own extension pages (side panel), never from content scripts,
  // which run inside web pages and could be influenced by them.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return undefined;
  const req = msg as UiRequest & { channel?: string };
  if (!req || typeof req.type !== 'string' || req.channel === 'bia') return undefined;
  routeRequest(req, { controller, tabs, approvals, audit, settings, hub, orchestrator, providers }).then(sendResponse);
  return true;
});

log.info('service worker started');
