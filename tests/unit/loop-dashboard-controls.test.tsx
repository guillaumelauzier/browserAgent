import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentError } from '../../src/shared/types/results';
import { PLATFORM_ORIGINS } from '../../src/research/loop/identity';
import { GOOGLE_API_ORIGINS } from '../../src/integrations/google-sheets/GoogleAuth';
import { setup, until } from '../integration/loopHarness';
import { exactLoop, waveReply } from '../integration/exactHarness';

const { request, stub } = vi.hoisted(() => ({
  request: vi.fn(),
  stub: (name: string) => async () => ({ [name]: () => null }),
}));
vi.mock('../../src/ui/api/client', () => ({ request }));
vi.mock('../../src/ui/hooks/useBackground', () => ({ useBackground: () => ({ loopRev: 0 }) }));
vi.mock('../../src/ui/components/loop/OpsPanel', stub('OpsPanel'));
vi.mock('../../src/ui/components/loop/CapacityPanel', stub('CapacityPanel'));
vi.mock('../../src/ui/components/loop/ProviderConfirmationCard', stub('ProviderConfirmationCard'));
vi.mock('../../src/ui/components/loop/CoordinatorRolloverCard', stub('CoordinatorRolloverCard'));
vi.mock('../../src/ui/components/loop/PoolLinkCard', stub('PoolLinkCard'));
vi.mock('../../src/ui/components/loop/SessionTabsPanel', stub('SessionTabsPanel'));
vi.mock('../../src/ui/components/loop/ExactWaveCard', stub('ExactWaveCard'));

const { LoopDashboard } = await import('../../src/ui/components/loop/LoopDashboard');
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const aiOrigins = [...PLATFORM_ORIGINS.chatgpt, ...PLATFORM_ORIGINS.perplexity, ...PLATFORM_ORIGINS.gemini];
const permissions = { contains: vi.fn(), request: vi.fn() };
let root: Root;
let host: HTMLDivElement;
let s: ReturnType<typeof setup>;
let id: string;

beforeEach(async () => {
  request.mockReset();
  permissions.contains.mockReset().mockResolvedValue(false);
  permissions.request.mockReset().mockResolvedValue(true);
  vi.stubGlobal('chrome', { permissions });
  s = setup({ userUrls: true });
  id = (await s.create()).id;
  vi.spyOn(s.world, 'submit').mockRejectedValue(new AgentError('TARGET_NOT_INTERACTABLE', 'The Send button is disabled.'));
  await s.engine.initialize(id);
  await until(s, id, (p) => p.status === 'awaiting_user' && p.phase === 'initializing');
  request.mockImplementation(async (req) => {
    switch (req.type) {
      case 'loopGet': return s.engine.view(id);
      case 'loopDriveStatus': return { metadata: false, content: false };
      case 'loopDriveConnect': return { metadata: true, content: false };
      case 'loopUpdate': return s.engine.updateConfig(id, req.input);
      case 'loopResume': return s.engine.resume(id);
      case 'loopVerifyDrive': return s.engine.view(id).then(v => v.project);
      default: throw Error('Unexpected UI request ' + req.type);
    }
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<LoopDashboard id={id} onEdit={() => undefined} onDeleted={() => undefined} />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
const feedback = () => host.querySelector('[data-testid="loop-action-feedback"]')?.textContent;
const siteAccess = () => host.querySelector('[data-testid="loop-site-access"]')?.textContent;
async function click(label: string) { await act(async () => { button(label).click(); }); }

describe('research loop dashboard access and recovery controls', () => {
  it('requests only AI sites and shows a verified grant without starting or resuming research', async () => {
    expect(siteAccess()).toContain('Not granted');
    permissions.contains.mockResolvedValue(true);
    await click('Allow site access');
    expect(permissions.request).toHaveBeenCalledWith({ origins: aiOrigins });
    expect(permissions.contains).toHaveBeenLastCalledWith({ origins: aiOrigins });
    expect(siteAccess()).toBe('Granted by Chrome');
    expect(feedback()).toContain('does not start or resume');
    expect(request.mock.calls.map(([r]) => r.type)).not.toContain('loopResume');
  });

  it('shows denied, ineffective and rejected permission requests', async () => {
    permissions.request.mockResolvedValueOnce(false);
    await click('Allow site access');
    expect(feedback()).toContain('not granted');
    permissions.request.mockResolvedValueOnce(true);
    await click('Allow site access');
    expect(feedback()).toContain('still reports missing');
    permissions.request.mockRejectedValueOnce(new Error('Permission request rejected'));
    await click('Allow site access');
    expect(siteAccess()).toBe('Could not check');
    expect(host.textContent).toContain('Permission request rejected');
  });

  it('requests Google sign-in and Google API hosts separately when connecting Drive', async () => {
    await click('Connect Google Drive');
    expect(permissions.request).toHaveBeenCalledWith({ permissions: ['identity'], origins: GOOGLE_API_ORIGINS });
    expect(host.querySelector('[data-testid="loop-drive"]')?.textContent).toContain('Connected');
    expect(request).toHaveBeenCalledWith({ type: 'loopVerifyDrive', id });
    expect(feedback()).toContain('destination access verified');
    expect(request.mock.calls.map(([r]) => r.type)).not.toContain('loopResume');
  });

  it('offers recovery for a metadata-only Exact connection and requests document read access without resuming', async () => {
    await click('Connect Google Drive');
    await click('Switch to Exact mode');
    expect(host.textContent).toContain('Metadata access alone is not enough');
    await click('Resolve Google Drive access');
    expect(request).toHaveBeenCalledWith({ type: 'loopDriveConnect', content: true });
    expect(request.mock.calls.map(([r]) => r.type)).not.toContain('loopResume');
  });

  it('switches the interrupted setup to Exact without sending or deleting the recorded setup', async () => {
    const before = await s.engine.view(id);
    expect(before.project.config.protocol).not.toBe('exact');
    const old = before.project.pendingTurnId!;
    await click('Switch to Exact mode');
    const after = await s.engine.view(id);
    expect(after.project).toMatchObject({ status: 'draft', phase: 'configured', config: { ...before.project.config, protocol: 'exact' } });
    expect(after.project.pendingTurnId).toBeUndefined();
    expect(after.turns.find(t => t.id === old)?.state).toBe('failed');
    expect(button('Initialize project').disabled).toBe(false);
    expect(button('Ask coordinator again')).toBeUndefined();
    expect(button('Resume')).toBeUndefined();
    expect(host.querySelector('[data-testid="loop-protocol"]')?.textContent).toContain('Exact');
    expect(request.mock.calls.map(([r]) => r.type)).not.toContain('loopInitialize');
    expect(s.world.calls.filter(c => c.op === 'submit')).toHaveLength(0);
  });

  it('reports an unresolved Resume rather than silently clearing its reason', async () => {
    const current = await s.engine.view(id);
    request.mockImplementation(async (r) => r.type === 'loopGet' ? current : r.type === 'loopDriveStatus' ? { metadata: false } : current.project);
    await click('Resume');
    expect(feedback()).toContain('Needs you');
    expect(feedback()).toContain('Send button is disabled');
  });
});

describe('coordinator import feedback', () => {
  async function showHeldImport() {
    const h = await exactLoop({ waves: 1 });
    h.world.conv(h.coord).messages.length = 0;
    const v = await h.engine.view(h.id);
    await h.engine.launchPool(h.id, { mode: 'adopt', waves: 1, expectedUpdatedAt: v.project.updatedAt, registryRevision: h.rp.revision });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const held = h.until(p => p.status === 'awaiting_user');
      await vi.runAllTimersAsync();
      await held;
    } finally {
      vi.useRealTimers();
    }
    request.mockImplementation(async req => {
      if (req.type === 'loopGet') return h.engine.view(h.id);
      if (req.type === 'loopDriveStatus') return { metadata: true, content: true };
      if (req.type === 'loopImportReply') return h.engine.importReply(h.id, req.input);
      throw Error('Unexpected UI request ' + req.type);
    });
    await act(async () => root.render(<LoopDashboard key={h.id} id={h.id} onEdit={() => undefined} onDeleted={() => undefined} />));
    return h;
  }
  const importFeedback = () => host.querySelector('[data-testid="loop-import-feedback"]')?.textContent;
  const paste = async (value: string) => act(async () => {
    const el = host.querySelector<HTMLTextAreaElement>('[aria-label="Coordinator reply"]')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });

  it.each([
    [false, 'oauth_window', 'Google sign-in page failed to load'],
    [true, 'oauth_window', 'Google sign-in page failed to load'],
    [true, 'oauth_window_create', 'Chrome could not open sign-in'],
  ] as const)('offers Drive recovery without starting or importing again (adopted=%s, cause=%s)', async (adopted, kind, message) => {
    const h = await showHeldImport();
    const v = await h.engine.view(h.id);
    await h.engine.importReply(h.id, { expectedUpdatedAt: v.project.updatedAt, registryRevision: v.importPoolRevision!, reply: waveReply(1) });
    if (adopted) await h.until(p => p.phase === 'requesting_next');
    h.drive.failures.set('*', 'auth');
    await h.until(x => x.status === 'awaiting_user');
    const status = { configured: true, metadata: false, content: false, method: 'webAuthFlow', redirectUrl: 'https://fixture.chromiumapp.org/' };
    request.mockImplementation(async req => {
      if (req.type === 'loopGet') return h.engine.view(h.id);
      if (req.type === 'loopDriveStatus') return status;
      if (req.type === 'loopDriveConnect') {
        if (!req.freshConsent) throw new AgentError('AUTH_REQUIRED', 'Private fixture error', true, { kind });
        h.drive.failures.clear();
        return { ...status, metadata: true, content: true };
      }
      if (req.type === 'loopVerifyDrive') return h.engine.verifyNow(h.id);
      throw Error('Unexpected request ' + req.type);
    });
    await act(async () => root.render(<LoopDashboard key="pending" id={h.id} onEdit={() => undefined} onDeleted={() => undefined} />));
    expect(button('Request Next manually')).toBeUndefined();
    expect(host.textContent).toContain('Eight approved prompts are saved');
    expect(host.textContent).not.toContain('Import unavailable');
    await click('Reconnect Google Drive');
    expect(host.textContent).toContain(message);
    expect(host.textContent).toContain(`(${kind})`);
    expect(host.textContent).not.toContain('Private fixture error');
    expect(host.textContent).toContain(status.redirectUrl);
    await click('Choose account and review Drive consent');
    expect(request).toHaveBeenCalledWith({ type: 'loopDriveConnect', content: true, freshConsent: true });
    expect(host.textContent).toContain('Resume the approved wave');
    expect(h.typed()).toEqual([]);
    const saved = await h.engine.view(h.id);
    expect(adopted ? saved.turns.at(-1)?.reply : saved.project.exactPoolLaunch?.pendingReply).toBe(waveReply(1));
  });

  it('distinguishes unapproved paste, validated preview, rejected approval, and accepted import', async () => {
    const h = await showHeldImport();
    expect(host.querySelector<HTMLDetailsElement>('[data-testid="loop-import-reply"]')?.open).toBe(true);
    await paste('Synthetic master instructions, not a reply.');
    await click('Preview assignments');
    expect(host.textContent).toContain('Try the individual prompt fields');
    expect(button('Approve and launch 8 prompts')).toBeUndefined();
    await paste(waveReply(1));
    await click('Preview assignments');
    expect(host.textContent).toContain('8 assignments matched. Nothing has been sent yet.');
    expect(h.typed()).toEqual([]);
    request.mockRejectedValueOnce(new Error('Pool review changed'));
    await click('Approve and launch 8 prompts');
    expect(importFeedback()).toContain('Import not approved: Pool review changed');
    expect(host.querySelector<HTMLTextAreaElement>('[aria-label="Coordinator reply"]')?.value).toBe(waveReply(1));
    await click('Approve and launch 8 prompts');
    expect(importFeedback()).toContain('Import approved.');
    expect(host.querySelector('[data-testid="loop-blocked"]')).toBeNull();
    expect(host.querySelector('[data-testid="loop-import-reply"]')).toBeNull();
    expect(h.typed()).toEqual([]);
  });
});

it('offers an explicit Web client and a way back when Chrome returns without a window', async () => {
  const { GoogleSetupWizard } = await import('../../src/ui/components/google/GoogleSetupWizard');
  permissions.contains.mockResolvedValue(true);
  vi.stubGlobal('chrome', { permissions, runtime: { id: 'fixture' }, storage: { local: {
    get: async () => ({ 'ui.googleSetupWizard': { acknowledged: true } }), set: async () => undefined,
  } } });
  request.mockClear();
  request.mockImplementation(async req => {
    if (req.type === 'googleStatus') return { method: 'chrome', configured: true, hasChromeClient: true, connected: false };
    if (req.type === 'googleConnect') throw new AgentError('AUTH_REQUIRED', 'private fixture', true, { kind: 'oauth_chrome_unknown' });
    throw Error('Unexpected request ' + req.type);
  });
  await act(async () => root.render(<GoogleSetupWizard />));
  await click('Connect Google');
  expect(host.textContent).toContain('Chrome returned no authorization');
  expect(host.textContent).not.toMatch(/redirect URI|private fixture/);
  await click('Use a Web application client instead');
  expect(host.textContent).toContain('https://fixture.chromiumapp.org/');
  await click('Use built-in Chrome client');
  expect(host.querySelector('[data-testid="wizard-extension-id"]')?.textContent).toBe('fixture');
  expect(request.mock.calls.map(([r]) => r.type)).toEqual(['googleStatus', 'googleConnect']);
});

it('targets the selected researcher card and does not offer a generic resend for held Exact submissions', async () => {
  const h = await exactLoop({ waves: 1 });
  for (const r of h.rp.researchers) h.convs.get(r.id)!.respond = () => ({ text: 'Synthetic research in progress', polls: 10_000 });
  await h.engine.start(h.id);
  await h.until(() => h.submitted().length >= 8, 300);
  const v = await h.engine.view(h.id);
  const [first, second, third] = v.assignments.filter(a => a.agent === 'perplexity').sort((a, b) => a.order - b.order);
  const t1 = v.turns.find(t => t.id === first!.turnIds.at(-1))!;
  const t2 = v.turns.find(t => t.id === second!.turnIds.at(-1))!;
  const t3 = v.turns.find(t => t.id === third!.turnIds.at(-1))!;
  t1.state = 'uncertain';
  first!.status = 'manual_intervention';
  first!.exact!.hold = { kind: 'send_unconfirmed', reason: 'Synthetic uncertain send', at: h.clock.t };
  t2.state = 'timed_out';
  second!.status = 'timed_out';
  t3.state = 'submitted';
  third!.status = 'manual_intervention';
  third!.exact!.hold = { kind: 'submitted_mismatch', reason: 'Synthetic mismatch', at: h.clock.t };
  request.mockImplementation(async req => {
    if (req.type === 'loopGet') return v;
    if (req.type === 'loopDriveStatus') return { metadata: true, content: true };
    if (req.type === 'loopRetryAgent') return v.project;
    throw Error('Unexpected request ' + req.type);
  });
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  await act(async () => root.render(<LoopDashboard key="multiple" id={h.id} onEdit={() => undefined} onDeleted={() => undefined} />));
  const rows = [...host.querySelectorAll('[data-testid="loop-agent-perplexity"] .assignment')];
  expect(rows).toHaveLength(4);
  const actions = (row: Element) => [...row.querySelectorAll('button')].map(b => b.textContent?.trim());
  expect(actions(rows[0]!)).not.toContain('It was not sent — send it');
  expect(actions(rows[0]!)).not.toContain('Retry Perplexity');
  expect(actions(rows[2]!)).not.toContain('Retry Perplexity');
  const retry = [...rows[1]!.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Retry Perplexity')!;
  expect(retry).toBeTruthy();
  await act(async () => retry.click());
  expect(confirm).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledWith({ type: 'loopRetryAgent', id: h.id, agent: 'perplexity', assignmentId: second!.id, turnId: t2.id });
});
