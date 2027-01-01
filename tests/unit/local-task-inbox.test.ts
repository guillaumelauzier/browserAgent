import { describe, expect, it, vi } from 'vitest';
import { CAPABILITY, LocalTaskInbox, type InboxPorts, type Target } from '../../src/mcp/inbox';

const CLIENT_A = 'c3cdf382-ade8-4ed0-98ba-03b28debbbee';
const CLIENT_B = 'b7cc4245-369a-4616-bca0-20d8d1b3dcca';
const REQUEST = 'e3b2b424-eb14-4930-a111-286ae9008a87';
const PAGE_A: Target = { projectId: 'example-a', environmentId: 'test', revision: 1, tabId: 1, documentId: 'doc-a', address: 'https://alpha.test/a' };
const PAGE_B: Target = { projectId: 'example-b', environmentId: 'test', revision: 1, tabId: 2, documentId: 'doc-b', address: 'https://beta.test/b' };

function setup() {
  let records: Awaited<ReturnType<InboxPorts['read']>> = [];
  let active: Target | undefined = PAGE_A;
  let time = 0;
  const pages = new Map([[1, PAGE_A], [2, PAGE_B]]);
  const observe = vi.fn<InboxPorts['observe']>(async () => 'title_present');
  const io: InboxPorts = {
    read: async () => structuredClone(records),
    save: async (value) => { records = structuredClone(value); },
    current: async (target) => target ? pages.get(target.tabId) : active,
    observe,
    now: () => time,
  };
  const inbox = new LocalTaskInbox(io);
  const pair = async (target = PAGE_A, clientId = CLIENT_A) =>
    (await inbox.handle({ operation: 'pair', clientId, target })).pairing!;
  return { inbox, io, pair, observe, pages, activate: (target: Target) => { active = target; }, advance: (ms: number) => { time += ms; } };
}

function packet(pairing: { clientId: string; grantId: string }, operation = 'propose_task', extra: object = {}) {
  const { clientId, grantId } = pairing;
  return { operation: 'import' as const, text: JSON.stringify({
    version: 1, clientId, grantId, requestId: REQUEST, operation,
    ...(operation === 'propose_task' && { capability: CAPABILITY }), ...extra,
  }) };
}

describe('local MCP task inbox', () => {
  it('requires local pairing, exact schema, approval and explicit result release', async () => {
    const s = setup();
    expect((await s.inbox.handle(packet({ clientId: CLIENT_A, grantId: CLIENT_B }))).reply?.status).toBe('unavailable');
    const pairing = await s.pair();
    for (const extra of [{ command: 'anything' }, { url: PAGE_B.address }, { prompt: 'send this' }, { capability: 'navigate' }]) {
      await expect(s.inbox.handle(packet(pairing, 'propose_task', extra))).rejects.toThrow();
    }
    await expect(s.inbox.handle({ operation: 'import', text: 'a'.repeat(1025) })).rejects.toThrow(/bounded/);
    const proposal = await s.inbox.handle(packet(pairing));
    expect(proposal.reply).toEqual({ status: 'pending', requestId: REQUEST });
    expect(s.observe).not.toHaveBeenCalled();
    const approve = { operation: 'approve' as const, grantId: pairing.grantId, requestId: REQUEST };
    await Promise.all([s.inbox.handle(approve), s.inbox.handle(approve)]);
    expect(s.observe).toHaveBeenCalledTimes(2);
    expect((await s.inbox.handle(packet(pairing))).grants[0]?.tasks).toHaveLength(1);
    expect((await s.inbox.handle(packet(pairing, 'get_task_status'))).reply).toEqual({ status: 'verified', requestId: REQUEST });
    expect((await s.inbox.handle(packet(pairing, 'get_released_result'))).reply?.status).toBe('not_released');
    const release = await s.inbox.handle({ ...approve, operation: 'release' });
    expect(release.reply).toEqual({ status: 'verified', requestId: REQUEST, evidence: 'title_present' });
    expect(release.grants[0]?.tasks[0]?.history.map((event) => event.state)).toEqual(['pending', 'running', 'verified']);
    const fresh = new LocalTaskInbox(s.io);
    expect((await fresh.handle(packet(pairing, 'get_released_result'))).reply).toEqual(release.reply);
    expect(JSON.stringify(release.reply)).not.toContain('alpha');
  });

  it('scopes identical request IDs by pairing and refuses stale review, foreign callers and revoked documents', async () => {
    const s = setup();
    const a = await s.pair();
    s.activate(PAGE_B);
    await expect(s.pair(PAGE_A, CLIENT_B)).rejects.toThrow(/changed/);
    const b = await s.pair(PAGE_B, CLIENT_B);
    await Promise.all([s.inbox.handle(packet(a)), s.inbox.handle(packet(b))]);
    const revoked = await s.inbox.handle(packet({ ...a, clientId: b.clientId }, 'cancel_task'));
    expect(revoked.reply?.status).toBe('unavailable');
    s.pages.set(1, { ...PAGE_A, documentId: 'reloaded' });
    const [one, two] = await Promise.all([
      s.inbox.handle(packet(a, 'get_task_status')),
      s.inbox.handle({ operation: 'approve', requestId: REQUEST, grantId: b.grantId }),
    ]);
    expect(one.reply?.status).toBe('unavailable');
    expect(two.reply?.status).toBe('verified');
    expect(s.observe.mock.calls.every(([target]) => target.projectId === 'example-b')).toBe(true);
    await s.inbox.invalidateTab(2);
    expect((await s.inbox.handle(packet(b, 'get_task_status'))).reply?.status).toBe('unavailable');
    s.advance(1_000_000);
    expect((await s.inbox.handle({ operation: 'overview' })).grants).toEqual([]);
  });

  it('preserves interrupted intent and refuses contradictory readback', async () => {
    const s = setup();
    const a = await s.pair();
    const approve = { operation: 'approve' as const, requestId: REQUEST, grantId: a.grantId };
    await s.inbox.handle(packet(a));
    const grants = await s.io.read();
    grants[0]!.tasks[0]!.stage = 'running';
    await s.io.save(grants);
    const fresh = new LocalTaskInbox(s.io);
    expect((await fresh.handle(approve)).reply?.status).toBe('uncertain');
    expect(s.observe).not.toHaveBeenCalled();
    await expect(fresh.handle({ ...approve, operation: 'release' })).rejects.toThrow(/verified/);

    const other = { requestId: CLIENT_B };
    await fresh.handle(packet(a, 'propose_task', other));
    s.observe.mockResolvedValueOnce('title_present').mockResolvedValueOnce('title_missing');
    expect((await fresh.handle({ ...approve, ...other })).reply?.status).toBe('uncertain');
  });

  it('cancels a request during an observation and discards late results', async () => {
    const s = setup();
    const pairing = await s.pair();
    let done!: (value: 'title_present') => void;
    let entered!: () => void;
    const inRead = new Promise<void>((resolve) => { entered = resolve; });
    s.observe.mockImplementationOnce(() => new Promise((resolve) => { done = resolve; entered(); }));
    await s.inbox.handle(packet(pairing));
    const inFlight = s.inbox.handle({ operation: 'approve', requestId: REQUEST, grantId: pairing.grantId });
    await inRead;
    expect((await s.inbox.handle(packet(pairing, 'cancel_task'))).reply?.status).toBe('cancelled');
    done('title_present');
    expect((await inFlight).reply?.status).toBe('cancelled');
    expect(s.observe).toHaveBeenCalledTimes(1);
    expect((await s.inbox.handle(packet(pairing, 'get_released_result'))).reply?.status).toBe('not_released');
  });
});
