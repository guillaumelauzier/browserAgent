import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Envelope } from '../../src/shared/types/messages';
import { expect, FIXTURE, test } from './fixtures';

// A linked researcher-pool wave through the real extension (#42): real tabs,
// content scripts, service worker, IndexedDB, Drive and Sheets clients, against
// the local mock chat pages (tests/e2e/mockChat.mjs) and the mock Google server.
// The oracles read the mock servers' own logs, not the extension's records.
// Synthetic only: this is not live certification.

const FOLDER = '1E2eLoopFolder0001';
const SHEET = 'fixtureSheet00042';
const HEADER = ['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at'];

type Provider = 'perplexity' | 'gemini';
type Send = <T>(msg: Record<string, unknown>) => Promise<Envelope<T>>;
interface Message {
  platform: string;
  id: string;
  text: string;
  at: number;
}
interface MockState {
  log: Message[];
  files: { id: string; name: string; platform: string; researchId: string; createdTime: string; parents: string[] }[];
  convs: string[];
}
interface Researcher {
  id: string;
  provider: Provider;
  conversationUrl: string;
}

const post = (path: string, body: unknown = {}) => fetch(`${FIXTURE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const mockState = async (): Promise<MockState> => (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json() as Promise<MockState>;
const register = async (worksheet = 0): Promise<string[][]> => ((await (await fetch(`${FIXTURE}/mock-google/state`)).json()) as Record<string, { sheets: { values: string[][] }[] }>)[SHEET]!.sheets[worksheet]!.values;
const ok = <T,>(r: Envelope<T>): T => {
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
};
const chat = (platform: string, id: string) => `${FIXTURE}/mock-chat/${platform}/c/${id}`;
const isNext = (m: Message) => /(^|\n)Next\n\[bia nonce n-[a-z0-9]+\]$/.test(m.text.trim());
const isReceipts = (m: Message) => m.text.includes('"verified_receipts"');

interface PoolOptions {
  tag: string;
  perProvider: number;
  folder?: string;
  worksheet?: string;
}
interface Pool {
  id: string;
  researchers: Researcher[];
}

/** Saves a pool and links a structured loop to it. Nothing is sent. */
async function savePool(send: Send, { tag, perProvider, folder = FOLDER, worksheet = 'Register' }: PoolOptions) {
  const coordinator = `coord-${tag}-0001`;
  const row = (provider: Provider, i: number) => ({ provider, label: `Synthetic ${provider} ${i}`, conversationUrl: chat(provider, `${provider}-${tag}-000${i}`), role: '', priority: 50, enabled: true, required: true });
  const n = Array.from({ length: perProvider }, (_, i) => i + 1);
  const pool = ok(
    await send<Pool>({
      type: 'orchSave',
      draft: { baseRevision: null, name: `E2E pool ${tag}`, description: '', coordinatorUrl: chat('chatgpt', coordinator), driveFolder: folder, registerSpreadsheetId: SHEET, registerRange: `${worksheet}!A1:H`, rows: [...n.map((i) => row('perplexity', i)), ...n.map((i) => row('gemini', i))] },
    }),
  );
  const loop = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: `E2E Pool ${tag}`, coordinatorUrl: chat('chatgpt', coordinator), autoContinue: true, protocol: 'structured' } }));
  ok(await send({ type: 'loopLinkRegistry', id: loop.id, registryProjectId: pool.id }));
  return { pool, coordinator, loopId: loop.id };
}

interface Scenario {
  waves: number;
  coordinatorLayout?: 'accessible' | 'mixed';
  perplexityComposerDelayMs?: number;
  rotateResearcherEditors?: boolean;
  holdRegister?: boolean;
  hold?: string[];
  folders?: string[];
  projectColumn?: boolean;
  worksheets?: Record<string, string>;
  evidence?: string;
}

async function resetMocks(pools: Pool[], scenario: Scenario) {
  await post('/mock-google/reset', { [SHEET]: { title: 'Synthetic register', sheets: ['Register', 'RegisterB'].map((title, i) => ({ sheetId: i + 1, title, values: [scenario.projectColumn ? [...HEADER, 'project_id'] : HEADER] })) } });
  await post('/mock-chat-ctl/reset', { replyMs: 600, perplexityComposerDelayMs: scenario.perplexityComposerDelayMs, rotateResearcherEditors: scenario.rotateResearcherEditors, coordinatorLayout: scenario.coordinatorLayout, pool: { ...scenario, roster: pools.flatMap((p) => p.researchers.map(({ id, provider }) => ({ id, provider }))) } });
}

async function connectDrive(panel: Page) {
  panel.on('dialog', (d) => void d.accept());
  await panel.reload();
  await panel.getByRole('tab', { name: 'Loop' }).click();
  const dash = panel.getByTestId('loop-dashboard');
  await dash.getByRole('button', { name: 'Connect Google Drive' }).click();
  await expect(panel.getByTestId('loop-drive')).toContainText('Connected');
  return dash;
}

/** One pool: saves it, connects Drive and runs the owner's setup up to the session check. */
async function setUpPool(panel: Page, send: Send, tag: string, perProvider: number, scenario: Scenario) {
  const saved = await savePool(send, { tag, perProvider });
  await resetMocks([saved.pool], scenario);
  const dash = await connectDrive(panel);
  await dash.getByRole('button', { name: 'Initialize project' }).click();
  return { ...saved, dash };
}

const convOf = (r: Researcher) => r.conversationUrl.split('/c/')[1]!;
const assignmentsOf = (log: Message[], r: Researcher) => log.filter((m) => m.platform === r.provider && m.id === convOf(r)).map((m) => m.text.match(/^\[Assignment (\S+)/)?.[1]);
const kind = (m: Message) => (isNext(m) ? 'Next' : isReceipts(m) ? 'receipts' : m.text.includes('research loop setup') ? 'setup' : m.text.includes('coordinator handoff') ? 'handoff' : 'other');
const kindsAt = (log: Message[], coordinator: string) => log.filter((m) => m.platform === 'chatgpt' && m.id === coordinator).map(kind);
/** The loop's status, with its reason when it is held (so a failure says why). */
const loopStatus = async (send: Send, id: string) => {
  const { status, error } = ok(await send<{ project: { status: string; error?: string } }>({ type: 'loopGet', id })).project;
  return error ? `${status}: ${error}` : status;
};

test.describe('researcher-pool waves (real extension, mock chat sites, Drive and register)', () => {
  test('mixed coordinator authorship, 1 + 4 + 4, two waves: one prompt per researcher, and "Next" follows receipts and the register', async ({ panel, send }) => {
    test.setTimeout(180_000);
    const { pool, coordinator } = await setUpPool(panel, send, 'full', 4, { waves: 2, perplexityComposerDelayMs: 1200, rotateResearcherEditors: true, coordinatorLayout: 'mixed' });
    await expect(panel.getByTestId('loop-completion')).toContainText('Pool research successfully completed', { timeout: 120_000 });

    const s = await mockState();
    // Only the nine configured conversations were used.
    const own = pool.researchers.map((r) => `${r.provider}/${r.conversationUrl.split('/c/')[1]}`);
    expect(s.convs.sort()).toEqual([`chatgpt/${coordinator}`, ...own].sort());

    // One prompt per researcher per wave, for the assignment made to that researcher.
    for (const r of pool.researchers) {
      const prompts = s.log.filter((m) => m.platform === r.provider && r.conversationUrl.endsWith(`/${m.id}`));
      const k = pool.researchers.indexOf(r) + 1;
      expect(prompts.map((m) => m.text.match(/^\[Assignment (\S+)/)?.[1])).toEqual([`W-001-A${k}`, `W-002-A${k}`]);
      for (const m of prompts) expect(m.text).toContain(`"agent_id":"${r.id}"`);
    }

    // The coordinator: setup, then per wave one "Next" and one receipts message; the last "Next" ends the research.
    const coord = s.log.filter((m) => m.platform === 'chatgpt');
    expect(coord.map((m) => (isNext(m) ? 'Next' : isReceipts(m) ? 'receipts' : m.text.includes('research loop setup') ? 'setup' : 'other'))).toEqual(['setup', 'Next', 'receipts', 'Next', 'receipts', 'Next']);
    expect(new Set(coord.filter(isNext).map((m) => m.text.trim().split('\n').pop())).size).toBe(3);

    // The barrier: receipts name exactly the wave's eight real documents, and the next "Next" comes after the register rows.
    const rows = (await register()).slice(1);
    expect(rows).toHaveLength(16);
    for (const w of [1, 2]) {
      const docs = s.files.filter((f) => f.researchId === `W-00${w}`);
      expect(docs).toHaveLength(8);
      const receipts = coord.filter(isReceipts)[w - 1]!;
      const next = coord.filter(isNext)[w]!;
      for (const d of docs) {
        expect(receipts.text).toContain(d.id);
        expect(Date.parse(d.createdTime)).toBeLessThanOrEqual(receipts.at);
      }
      const recorded = rows.filter((r) => r[2] === `W-00${w}`);
      expect(recorded.map((r) => r[3]).sort()).toEqual(docs.map((d) => d.id).sort());
      for (const r of recorded) expect(Date.parse(r[5]!)).toBeLessThanOrEqual(next.at);
      // IDs only: no conversation address reaches the coordinator.
      expect(receipts.text).not.toContain('/mock-chat/');
    }
  });

  test('a coordinator that only claims to have updated the register: "Next" is held until the rows exist and the owner resumes', async ({ panel, send }) => {
    test.setTimeout(150_000);
    const { dash } = await setUpPool(panel, send, 'held', 1, { waves: 1, holdRegister: true, coordinatorLayout: 'accessible' });
    await expect(panel.getByTestId('loop-pool-gate-problems')).toContainText('is not in the register', { timeout: 60_000 });
    await expect(panel.getByTestId('loop-pool-wave')).toContainText('closed');
    const nexts = async () => (await mockState()).log.filter((m) => m.platform === 'chatgpt' && isNext(m)).length;
    expect(await nexts()).toBe(1);

    // Resuming without the rows checks again and holds again; nothing is sent.
    await dash.getByRole('button', { name: 'Resume', exact: true }).click();
    await panel.waitForTimeout(5_000);
    await expect(panel.getByTestId('loop-pool-wave')).toContainText('closed');
    expect(await nexts()).toBe(1);

    await post('/mock-chat-ctl/integrate');
    expect(await register()).toHaveLength(3);
    await dash.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(panel.getByTestId('loop-completion')).toContainText('Pool research successfully completed', { timeout: 60_000 });
    const s = await mockState();
    expect(await nexts()).toBe(2);
    // No researcher was asked twice.
    expect(s.log.filter((m) => m.platform !== 'chatgpt')).toHaveLength(2);
  });

  test('a coordinator rollover mid-wave: the wave finishes, and its receipts and the next "Next" go only to the new coordinator', async ({ panel, send }) => {
    test.setTimeout(150_000);
    const hold = ['perplexity-roll-0001', 'perplexity-roll-0002', 'gemini-roll-0001', 'gemini-roll-0002'];
    const { pool, coordinator, loopId, dash } = await setUpPool(panel, send, 'roll', 2, { waves: 2, hold });
    const researcherPrompts = async () => (await mockState()).log.filter((m) => m.platform !== 'chatgpt').length;
    await expect.poll(researcherPrompts, { timeout: 60_000 }).toBe(4);

    // All four researchers are working: the owner starts the rollover.
    const card = panel.getByTestId('loop-rollover');
    await card.getByRole('button', { name: 'Start coordinator rollover' }).click();
    await expect(panel.getByTestId('loop-rollover-state')).toContainText('waiting for the new conversation link');

    // The documents arrive during the rollover. They are verified, but nothing goes to the old coordinator.
    await post('/mock-chat-ctl/release');
    await expect.poll(async () => ok(await send<{ assignments: { status: string }[] }>({ type: 'loopGet', id: loopId })).assignments.filter((a) => a.status === 'completed').length, { timeout: 60_000 }).toBe(4);
    await panel.waitForTimeout(4_000);
    expect(kindsAt((await mockState()).log, coordinator)).toEqual(['setup', 'Next']);

    // The owner sends the handoff in a conversation they created, and pastes its confirmation.
    const successor = 'coord-roll-0002';
    await card.getByLabel('New coordinator conversation link').fill(chat('chatgpt', successor));
    await card.getByRole('button', { name: 'Use this conversation' }).click();
    const handoff = await panel.getByTestId('loop-rollover-handoff').inputValue();
    for (let i = 1; i <= 4; i++) expect(handoff).toContain(`W-001-A${i}`);
    await post(`/mock-chat-api/chatgpt/${successor}`, { text: handoff });
    const reply = async () => ((await (await fetch(`${FIXTURE}/mock-chat-api/chatgpt/${successor}`)).json()) as { messages: { role: string; text: string }[] }).messages.find((m) => m.role === 'assistant')?.text ?? '';
    await expect.poll(reply).toContain('coordinator_ready');
    await card.getByLabel('New coordinator reply').fill(await reply());
    await card.getByRole('button', { name: 'Confirm new coordinator' }).click();
    await expect(panel.getByTestId('loop-rollover-generation')).toContainText('generation 2', { timeout: 15_000 });

    // Activation sends nothing by itself: the held receipts go out when the owner resumes (owner guide, section 10).
    await dash.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(panel.getByTestId('loop-completion')).toContainText('Pool research successfully completed', { timeout: 90_000 });
    const s = await mockState();
    expect(kindsAt(s.log, coordinator)).toEqual(['setup', 'Next']);
    expect(kindsAt(s.log, successor)).toEqual(['handoff', 'receipts', 'Next', 'receipts', 'Next']);
    // The same researchers kept their assignments, and none was asked twice.
    pool.researchers.forEach((r, i) => expect(assignmentsOf(s.log, r)).toEqual([`W-001-A${i + 1}`, `W-002-A${i + 1}`]));
    const first = s.log.filter((m) => m.id === successor).find(isReceipts)!;
    for (const f of s.files.filter((x) => x.researchId === 'W-001')) expect(first.text).toContain(f.id);
  });

  test('a browser restart mid-wave: delivered, working and waiting researchers each get exactly one prompt, and the wave completes', async () => {
    test.setTimeout(180_000);
    const dir = mkdtempSync(join(tmpdir(), 'bia-e2e-pool-restart-'));
    const ext = resolve(import.meta.dirname, '../../dist-e2e');
    const launch = async (): Promise<{ ctx: BrowserContext; panel: Page; send: Send }> => {
      const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
      let [sw] = ctx.serviceWorkers();
      sw ??= await ctx.waitForEvent('serviceworker');
      const panel = await ctx.newPage();
      await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/index.html`);
      return { ctx, panel, send: (m) => panel.evaluate((x) => chrome.runtime.sendMessage(x), m) };
    };
    let { ctx, panel, send } = await launch();
    try {
      // One conversation per provider at a time: the second researcher of each provider waits, untyped.
      const { config } = ok(await send<{ config: { budgets: Record<string, { maxConcurrent: number }> } }>({ type: 'orchSchedulerGet' }));
      for (const p of ['perplexity', 'gemini']) config.budgets[p]!.maxConcurrent = 1;
      ok(await send({ type: 'orchSchedulerSet', config }));
      const { pool, coordinator, loopId } = await setUpPool(panel, send, 'rest', 3, { waves: 1, hold: ['perplexity-rest-0002', 'gemini-rest-0002'] });
      const prompted = async () => (await mockState()).log.filter((m) => m.platform !== 'chatgpt').map((m) => m.id).sort();
      const before = ['gemini-rest-0001', 'gemini-rest-0002', 'perplexity-rest-0001', 'perplexity-rest-0002'];
      await expect.poll(prompted, { timeout: 90_000 }).toEqual(before);
      // Number 1 of each provider has delivered, number 2 is working, number 3 has nothing typed.
      expect((await mockState()).files).toHaveLength(2);
      await panel.waitForTimeout(2_000);
      expect(await prompted()).toEqual(before);
      await ctx.close();

      ({ ctx, panel, send } = await launch());
      expect(await loopStatus(send, loopId)).toBe('running');
      // While the held researchers still work, the restarted worker types nothing.
      await panel.waitForTimeout(8_000);
      expect(await prompted()).toEqual(before);
      expect(kindsAt((await mockState()).log, coordinator)).toEqual(['setup', 'Next']);

      await post('/mock-chat-ctl/release');
      await expect.poll(() => loopStatus(send, loopId), { timeout: 90_000 }).toBe('completed');
      const s = await mockState();
      pool.researchers.forEach((r, i) => expect(assignmentsOf(s.log, r)).toEqual([`W-001-A${i + 1}`]));
      expect(kindsAt(s.log, coordinator)).toEqual(['setup', 'Next', 'receipts', 'Next']);
      expect((await register()).slice(1)).toHaveLength(6);
      // One tab per conversation after the restart.
      const tabs = (await panel.evaluate(async () => (await chrome.tabs.query({})).map((t) => t.url ?? ''))).filter((u) => u.includes('/mock-chat/'));
      expect(new Set(tabs).size).toBe(tabs.length);
    } finally {
      await ctx.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('two projects at once with the same wave and assignment IDs: one finishes while the other is held, and nothing crosses', async ({ panel, send }) => {
    test.setTimeout(180_000);
    const folderB = '1E2ePoolFolderB0002';
    const a = await savePool(send, { tag: 'pa', perProvider: 2 });
    const b = await savePool(send, { tag: 'pb', perProvider: 2, folder: folderB, worksheet: 'RegisterB' });
    await resetMocks([a.pool, b.pool], { waves: 2, folders: [folderB], worksheets: { [b.coordinator]: 'RegisterB' }, hold: a.pool.researchers.map(convOf) });
    await connectDrive(panel);
    for (const x of [a, b]) ok(await send({ type: 'loopInitialize', id: x.loopId }));

    // Both waves are open at once; then B finishes both of its waves while A's researchers still work.
    await expect.poll(async () => (await mockState()).log.filter((m) => a.pool.researchers.some((r) => convOf(r) === m.id)).length, { timeout: 90_000 }).toBe(4);
    await expect.poll(() => loopStatus(send, b.loopId), { timeout: 120_000 }).toBe('completed');
    // B's documents and register rows, with the same wave and assignment IDs as A's, did not open A's gate.
    expect(kindsAt((await mockState()).log, a.coordinator)).toEqual(['setup', 'Next']);
    expect(await loopStatus(send, a.loopId)).toBe('running');

    await post('/mock-chat-ctl/release');
    await expect.poll(() => loopStatus(send, a.loopId), { timeout: 90_000 }).toBe('completed');
    const s = await mockState();
    for (const [own, other, folder, worksheet] of [[a, b, FOLDER, 0], [b, a, folderB, 1]] as const) {
      expect(kindsAt(s.log, own.coordinator)).toEqual(['setup', 'Next', 'receipts', 'Next', 'receipts', 'Next']);
      own.pool.researchers.forEach((r, i) => expect(assignmentsOf(s.log, r)).toEqual([`W-001-A${i + 1}`, `W-002-A${i + 1}`]));
      const ownConvs = [own.coordinator, ...own.pool.researchers.map(convOf)];
      const text = s.log.filter((m) => ownConvs.includes(m.id)).map((m) => m.text).join('\n');
      for (const foreign of [other.pool.id, ...other.pool.researchers.map((r) => r.id), folder === FOLDER ? folderB : FOLDER]) expect(text).not.toContain(foreign);
      // The receipts and the register rows name exactly the documents in the project's own folder.
      const docs = s.files.filter((f) => f.parents.includes(folder)).map((f) => f.id).sort();
      expect(docs).toHaveLength(8);
      const receipts = s.log.filter((m) => m.id === own.coordinator && isReceipts(m)).map((m) => m.text).join('\n');
      for (const f of s.files) expect(receipts.includes(f.id)).toBe(docs.includes(f.id));
      expect((await register(worksheet)).slice(1).map((r) => r[3]).sort()).toEqual(docs);
    }
  });

  test('two projects on one register worksheet: both are held until the owner marks it as shared for both, then both finish', async ({ panel, send }) => {
    test.setTimeout(120_000);
    const folderB = '1E2ePoolFolderB0002';
    const a = await savePool(send, { tag: 'sa', perProvider: 1 });
    const b = await savePool(send, { tag: 'sb', perProvider: 1, folder: folderB });
    await resetMocks([a.pool, b.pool], { waves: 1, projectColumn: true, folders: [folderB] });
    await connectDrive(panel);
    for (const x of [a, b]) ok(await send({ type: 'loopInitialize', id: x.loopId }));
    for (const x of [a, b]) {
      const gate = async () => ok(await send<{ rounds: { wave?: { gate?: { open: boolean; problems: string[] } } }[] }>({ type: 'loopGet', id: x.loopId })).rounds.at(-1)?.wave?.gate;
      await expect.poll(gate, { timeout: 60_000 }).toMatchObject({ open: false, problems: [expect.stringContaining('worksheet is used by another project')] });
      expect(kindsAt((await mockState()).log, x.coordinator)).toEqual(['setup', 'Next', 'receipts']);
    }

    // The owner turns the setting on in each pool, then resumes.
    await panel.getByRole('button', { name: 'Researcher pools' }).click();
    for (const tag of ['sa', 'sb']) {
      await panel.getByRole('button', { name: new RegExp(`E2E pool ${tag}`) }).click();
      const setting = panel.getByTestId('register-sharing');
      await expect(setting).toContainText(tag === 'sa' ? 'E2E pool sb (off)' : 'E2E pool sa (on)');
      await setting.getByRole('checkbox').click();
      await expect(setting.getByRole('checkbox')).toBeChecked();
      await panel.getByRole('button', { name: 'Back' }).click();
    }
    for (const x of [a, b]) ok(await send({ type: 'loopResume', id: x.loopId }));
    for (const x of [a, b]) await expect.poll(() => loopStatus(send, x.loopId), { timeout: 60_000 }).toBe('completed');
    const rows = (await register()).slice(1);
    for (const x of [a, b]) {
      expect(rows.filter((r) => r[6] === x.pool.id)).toHaveLength(2);
      expect(kindsAt((await mockState()).log, x.coordinator)).toEqual(['setup', 'Next', 'receipts', 'Next']);
    }
  });

  test('the same evidence ID in two projects: the later delivery is held for the owner, and the first project finishes', async ({ panel, send }) => {
    test.setTimeout(150_000);
    const folderB = '1E2ePoolFolderB0002';
    const a = await savePool(send, { tag: 'ea', perProvider: 1 });
    const b = await savePool(send, { tag: 'eb', perProvider: 1, folder: folderB, worksheet: 'RegisterB' });
    await resetMocks([a.pool, b.pool], { waves: 1, folders: [folderB], worksheets: { [b.coordinator]: 'RegisterB' }, evidence: 'EV-', hold: b.pool.researchers.map(convOf) });
    await connectDrive(panel);
    for (const x of [a, b]) ok(await send({ type: 'loopInitialize', id: x.loopId }));
    await expect.poll(() => loopStatus(send, a.loopId), { timeout: 60_000 }).toBe('completed');

    await expect.poll(async () => (await mockState()).log.filter((m) => b.pool.researchers.some((r) => convOf(r) === m.id)).length, { timeout: 30_000 }).toBe(2);
    await post('/mock-chat-ctl/release');
    const held = async () => ok(await send<{ assignments: { status: string; error?: string }[] }>({ type: 'loopGet', id: b.loopId })).assignments.filter((x) => x.status === 'manual_intervention' && /Evidence ID EV-1-\d .*is also delivered/.test(x.error ?? '')).length;
    await expect.poll(held, { timeout: 60_000 }).toBe(2);
    await panel.waitForTimeout(3_000);
    expect(kindsAt((await mockState()).log, b.coordinator)).toEqual(['setup', 'Next']);
  });
});
