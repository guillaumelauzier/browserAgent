/**
 * #44 G8: a real coordinator rollover (RolloverManager + LoopRollover over the
 * pool harness, not a hand-built generation) writes the new conversation URL
 * to the local registry and loop store only. No log record or rollover-intent
 * note carries a private URL, no loop event carries a conversation URL, and
 * nothing goes to the network. Synthetic fixtures only; this is not live certification.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoopRollover } from '../../src/research/loop/coordinatorRollover';
import { RolloverManager, type RolloverIntent } from '../../src/research/orchestration/rollover';
import { findPrivateLeaks } from '../../src/shared/privacy/redaction';
import { configureLogging, consoleSink, type LogRecord } from '../../src/shared/logging/logger';
import { scanText } from '../../scripts/privateScan.mjs';
import { chatgptUrl } from '../orchestrationFixtures';
import { pool } from './poolHarness';

const NEW = chatgptUrl('canary-coord-2');

const readyReply = (i: Pick<RolloverIntent, 'projectId' | 'nonce'>) =>
  'Taking over.\n```json\n' + JSON.stringify({ type: 'coordinator_ready', protocol: 'bia.assignments/v2', project_id: i.projectId, nonce: i.nonce }) + '\n```';

describe('coordinator rollover leaks no private URL (#44 G8)', () => {
  const records: LogRecord[] = [];
  const fetchSpy = vi.fn(() => Promise.reject(new Error('network is not allowed in this test')));
  beforeEach(() => {
    records.length = 0;
    configureLogging({ level: 'debug', sinks: [(r) => records.push(r)] });
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => {
    configureLogging({ level: 'info', sinks: [consoleSink] });
    vi.unstubAllGlobals();
    fetchSpy.mockClear();
  });

  it('the new URL is in the local stores; logs, loop events and intent notes carry no conversation URL; no fetch', async () => {
    const s = await pool({ waves: 2, tag: 'canary' });
    await s.engine.linkRegistry(s.id, s.rp.id);
    s.world.add(NEW, 'chatgpt', s.coordinatorScript);
    const manager = new RolloverManager({ intents: s.intents, registry: s.registry, now: s.clock.now });
    const flow = new LoopRollover({ engine: s.engine, repo: s.repo, registry: s.registry, manager, intents: s.intents, now: s.clock.now });
    const oldUrl = s.coord;

    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'ready');
    await flow.start(s.id);
    await flow.capture(s.id, NEW);
    const intent = (await s.intents.list()).at(-1)!;
    const v = await flow.confirm(s.id, readyReply(intent));
    expect(v.last?.state).toBe('activated');
    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');

    // Local stores hold the new URL: that is where it belongs.
    expect((await s.registry.get(s.rp.id))!.coordinator.active.conversationUrl).toBe(NEW);
    expect((await s.repo.getProject(s.id))!.config.coordinatorUrl).toBe(NEW);

    // Every other sink: no conversation URL of any generation or researcher.
    const canaries = [NEW, oldUrl, ...s.rp.researchers.map((r) => r.conversationUrl!)];
    const events = (await s.repo.detail(s.id, 10_000))!.events.map((e) => e.message).join('\n');
    const notes = (await s.intents.list()).flatMap((i) => i.log.map((l) => l.note ?? '')).join('\n');
    const logs = JSON.stringify(records);
    const conversationLeaks = (text: string) => findPrivateLeaks(text, canaries).filter((l) => l.kind === 'canary' || /conversation|project|chatgpt|perplexity|gemini/.test(l.kind));
    // Log records and intent notes carry no private URL of any kind.
    expect(findPrivateLeaks(logs, canaries), 'log records').toEqual([]);
    expect(findPrivateLeaks(notes, canaries), 'rollover intent notes').toEqual([]);
    // Loop events are a local store shown to the owner in the loop timeline. They may name the
    // owner's own report document, but never a conversation URL of any generation or researcher.
    expect(conversationLeaks(events), 'loop events').toEqual([]);
    for (const [sink, text] of [['loop events', events], ['rollover intent notes', notes], ['log records', logs]] as const) {
      expect(scanText(text, { canaries }).filter((f: { kind: string }) => f.kind === 'canary'), sink).toEqual([]);
    }
    expect(events.length).toBeGreaterThan(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
