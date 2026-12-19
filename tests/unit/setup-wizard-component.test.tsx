/**
 * Project setup wizard (#29, #30, #66) rendered in jsdom against the real
 * background routes (registry, prompt library, loop engine, session tabs with
 * fake tabs). Covers inline validation tied to fields, paste-many, the prompt
 * step, the mapping step with the read-only "Check access", the review, the
 * save sequence and the start gate. Synthetic links only.
 */
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeLoop } from '../../src/background/loopRoutes';
import { routeOrchestration } from '../../src/background/orchestrationRoutes';
import { routeWizard } from '../../src/background/wizardRoutes';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { SessionTabService } from '../../src/research/loop/sessionTabs';
import { sessionTabProjectsFor } from '../../src/research/loop/sessionTabPool';
import { MemoryLeaseStore } from '../../src/research/orchestration/leases';
import { MemoryPromptStore, PromptLibrary, projectScope } from '../../src/research/orchestration/promptLibrary';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemorySchedulerStateStore } from '../../src/research/orchestration/scheduler';
import { toActionError } from '../../src/shared/types/results';
import type { UiRequest } from '../../src/shared/types/messages';
import { SetupWizard } from '../../src/ui/components/loop/SetupWizard';
import { WizardStartGate, WizardTabPreview } from '../../src/ui/components/loop/SetupWizardSteps';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';
import { FOLDER_ID, SHEET_ID, chatgptUrl, geminiUrl, perplexityUrl } from '../orchestrationFixtures';
import { Clock, FakeChatWorld, FakeDrive as LegacyDrive } from '../integration/loopFakes';
import { FakeTabs, MemoryArea } from '../integration/sessionTabFakes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LINKS = {
  coordinator: chatgptUrl('wiz-coord'),
  perplexity: [1, 2, 3, 4].map((i) => perplexityUrl(`wiz-px-${i}`)),
  gemini: [1, 2, 3, 4].map((i) => geminiUrl(`wiz-gm-${i}`)),
};
const ALL_URLS = [LINKS.coordinator, ...LINKS.perplexity, ...LINKS.gemini];

function backend() {
  const clock = new Clock();
  const world = new FakeChatWorld(clock);
  const registry = new MemoryRegistryStore();
  const repo = new MemoryLoopRepository();
  const drive = new FakeDrive(clock.t);
  drive.folder(FOLDER_ID);
  const tabs = new FakeTabs();
  const sessionTabs = new SessionTabService({ tabs: tabs.port(), waitForLoad: async (id) => ({ url: tabs.tabs.get(id) ?? '' }), isAllowed: async () => true, store: new MemoryArea(), listProjects: async () => sessionTabProjectsFor(await repo.listProjects(), { registry }), now: clock.now });
  const engine = new ResearchLoopEngine({
    repo,
    chat: world,
    verifier: new LegacyDrive(clock).verifier(),
    now: clock.now,
    orchestration: { registry, scheduler: { store: new MemorySchedulerStateStore() }, leases: new MemoryLeaseStore(), drive, sheets: new FakeSheet() },
    sessionTabs: { afterSave: (id, choice) => sessionTabs.afterSave(id, choice), reconcile: () => sessionTabs.reconcile() },
  });
  const prompts = new PromptLibrary(new MemoryPromptStore());
  // The extension's after-save hook for pools (extension/background/index.ts).
  const afterSave = async (registryProjectId: string) => {
    for (const lp of await repo.listProjects()) if (lp.orchestration?.registryProjectId === registryProjectId) await sessionTabs.afterSave(lp.id, lp.autoOpenOnSave, { recordNotice: true });
  };
  const requests: UiRequest[] = [];
  const dispatch = async (req: UiRequest): Promise<unknown> => {
    requests.push(req);
    if (req.type === 'sheetsOpen') return { spreadsheetId: SHEET_ID, title: 'Synthetic register', sheets: [{ sheetId: 0, title: 'Register', index: 0, rowCount: 10, columnCount: 8 }] };
    // Recorded, not run: the engine's start is covered elsewhere; here only who calls it, and when, matters.
    if (req.type === 'loopCommand') return { projectId: req.command.projectId, action: req.command.action, at: 1, before: 'draft', after: 'running', project: (await engine.view(req.command.projectId)).project };
    if (req.type.startsWith('wizard')) return routeWizard(req as Extract<UiRequest, { type: 'wizardTabsPreview' }>, { registry, loops: () => engine.list(), sessionTabs, tabs: tabs.port() });
    if (req.type.startsWith('orch')) return routeOrchestration(req as Extract<UiRequest, { type: `orch${string}` }>, { registry, loops: repo, prompts, afterSave });
    if (req.type.startsWith('loop')) return routeLoop(req as Extract<UiRequest, { type: `loop${string}` }>, { engine, google: { status: async () => ({ connected: false }) as never, getToken: async () => 'token' }, sessionTabs });
    throw new Error(`unexpected request ${req.type}`);
  };
  const sendMessage = vi.fn(async (req: UiRequest) => {
    try {
      return { ok: true, data: await dispatch(req) };
    } catch (e) {
      return { ok: false, error: toActionError(e) };
    }
  });
  return { registry, repo, engine, tabs, sessionTabs, prompts, world, requests, sendMessage };
}

let host: HTMLDivElement;
let root: Root;
let be: ReturnType<typeof backend>;
let done: (string | null)[];

beforeEach(() => {
  be = backend();
  (globalThis as { chrome?: unknown }).chrome = { runtime: { sendMessage: be.sendMessage } };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  done = [];
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (globalThis as { chrome?: unknown }).chrome;
});

const settle = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const testId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (name: string, scope: ParentNode = host) => {
  const b = [...scope.querySelectorAll<HTMLButtonElement>('button')].find((x) => x.getAttribute('aria-label') === name || (!x.getAttribute('aria-label') && x.textContent?.trim() === name));
  if (!b) throw new Error(`No button "${name}"`);
  return b;
};
const byAria = <T extends HTMLElement>(label: string) => {
  const el = host.querySelector<T>(`[aria-label="${label}"]`);
  if (!el) throw new Error(`No control "${label}"`);
  return el;
};
/** The control of a <label for> with this text. */
const field = <T extends HTMLElement = HTMLInputElement>(text: string): T => {
  const l = [...host.querySelectorAll('label')].find((x) => x.textContent === text);
  const el = l?.htmlFor ? document.getElementById(l.htmlFor) : null;
  if (!el) throw new Error(`No field "${text}"`);
  return el as T;
};
function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const click = async (el: HTMLElement) => {
  act(() => el.click());
  await settle();
};
const described = (el: HTMLElement) =>
  (el.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
const stepTitle = () => testId('wizard-step-title')!.textContent;

async function render() {
  act(() => root.render(<SetupWizard onClose={() => undefined} onDone={(id) => done.push(id)} />));
  await settle();
}

async function fillMapping() {
  type(field('Google Drive folder (link or ID)'), `https://drive.google.com/drive/folders/${FOLDER_ID}`);
  type(field('Master register spreadsheet (link or ID)'), `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`);
  type(field('Register sheet name'), 'Register');
  type(field('Register cells'), 'A1:H');
}

describe('setup wizard component', () => {
  it('validates each step inline, with errors tied to their fields, and moves focus to the step heading', async () => {
    await render();
    expect(stepTitle()).toBe('Step 1 of 6: Project');
    expect(document.activeElement).toBe(testId('wizard-step-title'));
    await click(button('Next'));
    expect(testId('wizard-problems')!.textContent).toMatch(/Give the project a name/);
    const name = field('Project name');
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(described(name)).toMatch(/Give the project a name/);
    type(name, 'Synthetic wizard project');
    await click(button('Next'));
    expect(stepTitle()).toBe('Step 2 of 6: Links');
    expect(document.activeElement).toBe(testId('wizard-step-title'));
    expect(host.querySelectorAll('[data-testid="wizard-row"]')).toHaveLength(8);
    expect(testId('wizard-roster-counts')!.textContent).toMatch(/1 coordinator · 4 Perplexity · 4 Gemini/);

    // Nothing filled: every enabled row and the coordinator are reported on their own field.
    await click(button('Next'));
    expect(stepTitle()).toBe('Step 2 of 6: Links');
    expect(described(field('ChatGPT coordinator conversation'))).toMatch(/Paste the ChatGPT coordinator/);
    const first = byAria<HTMLInputElement>('Conversation link of Perplexity 1');
    expect(first.getAttribute('aria-invalid')).toBe('true');
    expect(described(first)).toMatch(/Paste a conversation link, or disable or remove this row/);

    // Wrong provider, invalid path and duplicate, each on its row.
    type(first, LINKS.gemini[0]!);
    expect(described(first)).toMatch(/This is a Gemini link; this row is Perplexity/);
    type(first, 'https://www.perplexity.ai/');
    expect(described(first)).toMatch(/Not an existing Perplexity conversation/);
    type(first, LINKS.perplexity[0]!);
    type(byAria<HTMLInputElement>('Conversation link of Perplexity 2'), LINKS.perplexity[0]!);
    expect(described(byAria('Conversation link of Perplexity 2'))).toMatch(/The same conversation as "Perplexity 1"/);
    expect(first.hasAttribute('aria-invalid')).toBe(false);
    // Disabling a row clears its "empty" error and its required flag.
    await click(byAria<HTMLInputElement>('Perplexity 4 enabled'));
    expect(byAria<HTMLInputElement>('Perplexity 4 required').checked).toBe(false);
    expect(byAria('Conversation link of Perplexity 4').hasAttribute('aria-invalid')).toBe(false);
    // Add and remove rows: any count.
    await click(button('Add Gemini'));
    expect(host.querySelectorAll('[data-testid="wizard-row"]')).toHaveLength(9);
    await click(button('Remove Gemini 5'));
    expect(host.querySelectorAll('[data-testid="wizard-row"]')).toHaveLength(8);
    // Back always works; the links never appear as text, only in the inputs.
    await click(button('Back'));
    expect(stepTitle()).toBe('Step 1 of 6: Project');
    for (const u of ALL_URLS) expect(host.textContent).not.toContain(u);
  });

  it('paste-many fills the 4 + 4 rows by host and reports unusable lines', async () => {
    await render();
    type(field('Project name'), 'Paste test');
    await click(button('Next'));
    const text = [`1. ${LINKS.coordinator}`, ...LINKS.perplexity, ...LINKS.gemini, 'no link here', 'https://chatgpt.com/'].join('\n');
    type(field<HTMLTextAreaElement>('Links, one per line'), text);
    await click(button('Assign links'));
    expect(field('ChatGPT coordinator conversation').value).toBe(LINKS.coordinator);
    LINKS.perplexity.forEach((u, i) => expect(byAria<HTMLInputElement>(`Conversation link of Perplexity ${i + 1}`).value).toBe(u));
    LINKS.gemini.forEach((u, i) => expect(byAria<HTMLInputElement>(`Conversation link of Gemini ${i + 1}`).value).toBe(u));
    const notes = testId('wizard-paste-notes')!.textContent!;
    expect(notes).toMatch(/Coordinator set\. 8 row\(s\) filled, 0 row\(s\) added\./);
    expect(notes).toMatch(/Line 10: No link on this line\./);
    expect(notes).toMatch(/Line 11: Not an existing ChatGPT conversation/);
    expect(host.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
  });

  it('walks 1 + 4 + 4 to a saved, linked project: prompt override, read-only sheet check, review, tabs after confirmation, and the start gate', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    await be.sendMessage({ type: 'loopTabsSetPrefs', prefs: { autoOpenOnSave: true, reuseExistingTabs: true, groupByProject: true, restoreMissingTabs: true, openInBackground: true, startAuthorizedResearch: true } });
    await render();
    type(field('Project name'), 'Synthetic wizard project');
    await click(button('Next'));
    type(field<HTMLTextAreaElement>('Links, one per line'), ALL_URLS.join('\n'));
    await click(button('Assign links'));
    await click(button('Next'));

    // Master prompt: the built-in template is in use; write a project override.
    expect(stepTitle()).toBe('Step 3 of 6: Master prompt');
    expect(testId('wizard-prompt-effective')!.textContent).toBe('Built-in default template');
    await click([...host.querySelectorAll<HTMLInputElement>('input[name="wizard-prompt"]')][2]!);
    const tpl = byAria<HTMLTextAreaElement>('Project master prompt');
    expect(tpl.value).toContain('{{roster}}');
    type(tpl, 'Too short, no placeholders');
    await settle();
    expect(tpl.getAttribute('aria-invalid')).toBe('true');
    await click(button('Next'));
    expect(stepTitle()).toBe('Step 3 of 6: Master prompt');
    type(tpl, 'Synthetic project override.\n{{roster}}\n{{protocol.example}}');
    await settle();
    expect(tpl.hasAttribute('aria-invalid')).toBe(false);
    await click(button('Next'));

    // Drive and register: required to link a loop; validated locally; read-only check.
    expect(stepTitle()).toBe('Step 4 of 6: Drive and register');
    // Empty is allowed here, but linking a loop (the default in the review) needs them.
    await click(button('Next'));
    expect(testId('wizard-link-blocker')!.textContent).toMatch(/needs the Drive folder and the master register/);
    expect(button('Check everything').disabled).toBe(true);
    await click(button('Back'));
    type(field('Google Drive folder (link or ID)'), 'https://example.com/not-drive');
    expect(described(field('Google Drive folder (link or ID)'))).toMatch(/Paste a Google Drive folder link/);
    await fillMapping();
    type(field('Register cells'), 'a1:h');
    await click(button('Check access'));
    expect(testId('wizard-sheet-check')!.textContent).toMatch(/Readable: "Synthetic register"\. Sheet "Register" found\./);
    expect(be.requests.filter((r) => r.type === 'sheetsOpen')).toHaveLength(1);
    await click(button('Next'));

    // Review: roster diff and tab preview (planning only).
    expect(stepTitle()).toBe('Step 5 of 6: Review');
    expect(testId('wizard-summary-sessions')!.textContent).toMatch(/1 coordinator \+ 4 Perplexity \+ 4 Gemini = 9/);
    expect(button('Save').disabled).toBe(true);
    await click(button('Check everything'));
    expect(testId('roster-preview')!.textContent).toMatch(/8 researchers · 8 added · 0 removed · 0 changed/);
    expect(testId('wizard-tabs-count')!.textContent).toBe('9');
    expect(testId('wizard-tabs-new')!.textContent).toBe('9');
    expect(testId('wizard-tabs-group')!.textContent).toMatch(/One tab group/);
    expect(testId('wizard-tabs-background')!.textContent).toMatch(/background/);
    expect(testId('wizard-tabs-threshold')!.textContent).toMatch(/Needed: more than 6 new tabs/);
    expect(be.tabs.opened).toEqual([]);
    expect(await be.registry.list()).toEqual([]);

    // Save: local pool, prompt override, loop created and linked; the large batch waits for confirmation.
    await click(button('Save'));
    expect(stepTitle()).toBe('Step 6 of 6: Save and start');
    const [pool] = await be.registry.list();
    expect(pool!.researchers).toHaveLength(8);
    expect(pool!.drive).toMatchObject({ folderId: FOLDER_ID, registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:H' });
    const active = await be.prompts.activation(projectScope(pool!.id));
    expect((await be.prompts.history(projectScope(pool!.id))).find((v) => v.id === active?.activeVersionId)?.template).toMatch(/^Synthetic project override/);
    const [loop] = await be.engine.list();
    expect(loop!.orchestration?.registryProjectId).toBe(pool!.id);
    expect(loop!.autoContinue).toBe(false);
    expect(testId('wizard-finish-saved')!.textContent).toMatch(/Saved "Synthetic wizard project" in this browser \(8 researchers/);
    expect(testId('wizard-finish-loop')!.textContent).toMatch(/created and linked/);
    expect(testId('wizard-finish-tabs')!.textContent).toMatch(/8 new tabs wait for your confirmation/);
    // loopCreate opened the coordinator on save; the eight researchers wait for the owner.
    expect(be.tabs.opened).toEqual([LINKS.coordinator]);
    expect(testId('wizard-tabs-state')!.textContent).toMatch(/1 of 9 session tabs open/);
    await click(button('Open 8 tabs'));
    expect(testId('wizard-finish-tabs')!.textContent).toMatch(/Opened 8, reused 1/);
    expect(testId('wizard-tabs-state')!.textContent).toMatch(/9 of 9 session tabs open/);
    expect([...be.tabs.opened].sort()).toEqual([...ALL_URLS].sort());
    expect(be.tabs.ops.every((o) => o === 'open:background')).toBe(true);

    // Start gate: not initialised, so no Start button, and nothing was sent.
    expect(testId('wizard-start-reasons')!.textContent).toMatch(/not been initialised/);
    expect(testId('wizard-start-authorized')).toBeNull();
    expect(be.requests.some((r) => r.type === 'loopCommand')).toBe(false);
    expect(be.world.calls).toEqual([]);

    // Once every gate passes (the owner initialised from the dashboard), Start appears; it acts only on a confirmed click.
    const lp = (await be.repo.getProject(loop!.id))!;
    await be.repo.putProject({ ...lp, initializedAt: 1 });
    await click(button('Check again'));
    expect(testId('wizard-start-ready')).not.toBeNull();
    expect(be.requests.some((r) => r.type === 'loopCommand')).toBe(false);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    await click(testId('wizard-start-authorized')!);
    expect(be.requests.filter((r) => r.type === 'loopCommand')).toHaveLength(0);
    await click(testId('wizard-start-authorized')!);
    expect(confirm).toHaveBeenCalledTimes(2);
    const cmds = be.requests.filter((r): r is Extract<UiRequest, { type: 'loopCommand' }> => r.type === 'loopCommand');
    expect(cmds.map((c) => c.command)).toEqual([{ projectId: loop!.id, action: 'start', expectedStatus: 'draft' }]);
    expect(testId('wizard-finish-start')!.textContent).toMatch(/Research started/);

    await click(button('Open the loop dashboard'));
    expect(done).toEqual([loop!.id]);
    // Private configuration never reached localStorage or the page text.
    expect(setItem).not.toHaveBeenCalled();
    for (const u of ALL_URLS) expect(host.textContent).not.toContain(u);
    expect(host.textContent).not.toContain(SHEET_ID);
    expect(host.textContent).not.toContain(FOLDER_ID);
  });

  it('saves a pool only; then an edit that removes a researcher needs the destructive confirmation, and any change needs a new check', async () => {
    await render();
    type(field('Project name'), 'Pool only');
    await click(button('Next'));
    type(field<HTMLTextAreaElement>('Links, one per line'), ALL_URLS.join('\n'));
    await click(button('Assign links'));
    await click(button('Next'));
    await click(button('Next'));
    await click(button('Next'));
    expect(stepTitle()).toBe('Step 5 of 6: Review');
    // Without a loop to link the Drive fields are optional.
    expect(testId('wizard-link-blocker')).not.toBeNull();
    await click([...host.querySelectorAll<HTMLInputElement>('input[name="wizard-link"]')].find((r) => r.parentElement!.textContent!.includes('researcher pool only'))!);
    expect(testId('wizard-link-blocker')).toBeNull();
    await click(button('Check everything'));
    await click(button('Save'));
    const [saved] = await be.registry.list();
    const revision = saved!.revision;
    expect(await be.engine.list()).toEqual([]);
    expect(testId('wizard-finish-loop')!.textContent).toMatch(/Not linked/);
    expect(be.tabs.opened).toEqual([]);

    act(() => root.unmount());
    root = createRoot(host);
    await render();
    const select = byAria<HTMLSelectElement>('Edit an existing project');
    act(() => {
      select.value = saved!.id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    await click(button('Next'));
    expect(field('ChatGPT coordinator conversation').disabled).toBe(true);
    await click(button('Remove Gemini 4'));
    await click(button('Next'));
    await click(button('Next'));
    await fillMapping();
    await click(button('Next'));
    await click(button('Check everything'));
    expect(testId('roster-preview')!.textContent).toMatch(/1 removed/);
    expect(button('Save').disabled).toBe(true);
    await click(host.querySelector<HTMLInputElement>('[data-testid="roster-preview"] input[type="checkbox"]')!);
    expect(button('Save').disabled).toBe(false);
    // Back and forth without a change keeps the check.
    await click(button('Back'));
    await click(button('Next'));
    expect(button('Save').disabled).toBe(false);
    await click(button('Back'));
    expect(stepTitle()).toBe('Step 4 of 6: Drive and register');
    type(field('Register cells'), 'A1:G');
    await click(button('Next'));
    // The edit invalidated the check: nothing was written.
    expect(button('Save').disabled).toBe(true);
    expect((await be.registry.get(saved!.id))!.revision).toBe(revision);
  });
});

describe('setup wizard step views', () => {
  it('the start button exists only when the preference is on and every gate passes', () => {
    const noop = () => undefined;
    expect(renderToStaticMarkup(<WizardStartGate gate={{ allowed: true, reasons: [] }} offer busy={false} onStart={noop} onRefresh={noop} />)).toContain('wizard-start-authorized');
    expect(renderToStaticMarkup(<WizardStartGate gate={{ allowed: true, reasons: [] }} offer={false} busy={false} onStart={noop} onRefresh={noop} />)).not.toContain('wizard-start-authorized');
    const blocked = renderToStaticMarkup(<WizardStartGate gate={{ allowed: false, reasons: ['Coordinator: open the session tab first.'] }} offer busy={false} onStart={noop} onRefresh={noop} />);
    expect(blocked).not.toContain('wizard-start-authorized');
    expect(blocked).toContain('open the session tab first');
  });

  it('the tab preview shows problems instead of a plan', () => {
    expect(renderToStaticMarkup(<WizardTabPreview preview={{ ok: false, problems: ['Researcher "Gemini 1" is enabled but has no conversation link.'] }} />)).toContain('wizard-tabs-problems');
  });
});
