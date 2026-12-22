import type { Page } from '@playwright/test';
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
  files: { id: string; name: string; platform: string; researchId: string; createdTime: string }[];
  convs: string[];
}
interface Researcher {
  id: string;
  provider: Provider;
  conversationUrl: string;
}

const post = (path: string, body: unknown = {}) => fetch(`${FIXTURE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const mockState = async (): Promise<MockState> => (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json() as Promise<MockState>;
const register = async (): Promise<string[][]> => ((await (await fetch(`${FIXTURE}/mock-google/state`)).json()) as Record<string, { sheets: { values: string[][] }[] }>)[SHEET]!.sheets[0]!.values;
const ok = <T,>(r: Envelope<T>): T => {
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
};
const chat = (platform: string, id: string) => `${FIXTURE}/mock-chat/${platform}/c/${id}`;
const isNext = (m: Message) => /(^|\n)Next\n\[bia nonce n-[a-z0-9]+\]$/.test(m.text.trim());
const isReceipts = (m: Message) => m.text.includes('"verified_receipts"');

/** Saves a pool, links a structured loop to it, connects Drive and runs the owner's setup up to the session check. */
async function setUpPool(panel: Page, send: Send, tag: string, perProvider: number, scenario: { waves: number; holdRegister?: boolean }) {
  panel.on('dialog', (d) => void d.accept());
  await post('/mock-google/reset', { [SHEET]: { title: 'Synthetic register', sheets: [{ sheetId: 1, title: 'Register', values: [HEADER] }] } });
  const coordinator = `coord-${tag}-0001`;
  const row = (provider: Provider, i: number) => ({ provider, label: `Synthetic ${provider} ${i}`, conversationUrl: chat(provider, `${provider}-${tag}-000${i}`), role: '', priority: 50, enabled: true, required: true });
  const n = Array.from({ length: perProvider }, (_, i) => i + 1);
  const pool = ok(
    await send<{ id: string; researchers: Researcher[] }>({
      type: 'orchSave',
      draft: { baseRevision: null, name: `E2E pool ${tag}`, description: '', coordinatorUrl: chat('chatgpt', coordinator), driveFolder: FOLDER, registerSpreadsheetId: SHEET, registerRange: 'Register!A1:H', rows: [...n.map((i) => row('perplexity', i)), ...n.map((i) => row('gemini', i))] },
    }),
  );
  await post('/mock-chat-ctl/reset', { replyMs: 600, pool: { ...scenario, roster: pool.researchers.map(({ id, provider }) => ({ id, provider })) } });
  const loop = ok(await send<{ id: string }>({ type: 'loopCreate', input: { projectName: `E2E Pool ${tag}`, coordinatorUrl: chat('chatgpt', coordinator), autoContinue: true, protocol: 'structured' } }));
  ok(await send({ type: 'loopLinkRegistry', id: loop.id, registryProjectId: pool.id }));

  await panel.reload();
  await panel.getByRole('tab', { name: 'Loop' }).click();
  const dash = panel.getByTestId('loop-dashboard');
  await dash.getByRole('button', { name: 'Connect Google Drive' }).click();
  await expect(panel.getByTestId('loop-drive')).toContainText('Connected');
  await dash.getByRole('button', { name: 'Initialize project' }).click();
  return { pool, coordinator, loopId: loop.id, dash };
}

test.describe('researcher-pool waves (real extension, mock chat sites, Drive and register)', () => {
  test('1 + 4 + 4, two waves: every researcher is prompted once per wave, and "Next" follows the verified documents and the register', async ({ panel, send }) => {
    test.setTimeout(180_000);
    const { pool, coordinator } = await setUpPool(panel, send, 'full', 4, { waves: 2 });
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
    const { dash } = await setUpPool(panel, send, 'held', 1, { waves: 1, holdRegister: true });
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
});
