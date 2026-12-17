import { describe, expect, it } from 'vitest';
import { IndexedDbAuditLog } from '../../src/security/audit/AuditLog';
import { openDatabase } from '../../src/storage/indexeddb/db';
import type { AuditEntry } from '../../src/shared/types/messages';

const entry = (i: number): AuditEntry => ({ timestamp: i, executionId: `ex${i}`, initiator: 'agent', actionType: 'click', action: { type: 'click' }, risk: 'low', outcome: 'success' });

describe('IndexedDbAuditLog', () => {
  it('appends, returns newest first and caps size', async () => {
    const db = openDatabase(`test-${Math.random()}`);
    const log = new IndexedDbAuditLog(() => db, 5);
    for (let i = 1; i <= 8; i++) await log.append(entry(i));
    const recent = await log.recent(10);
    expect(recent.map((e) => e.timestamp)).toEqual([8, 7, 6, 5, 4]);
    expect(recent[0]!.id).toBeTypeOf('number');
    await log.clear();
    expect(await log.recent()).toEqual([]);
  });
});
