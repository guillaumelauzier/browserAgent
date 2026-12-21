/**
 * #239 engine gap 1 (duplicate action after an interrupted resume): the worker dies while a deterministic click is in
 * flight; after the restart the owner confirms "continue" on the uncertain-resume question. The click may already
 * have happened, so it must happen exactly once in total, also when the page re-rendered or replaced the button in
 * between. Synthetic fixture page in jsdom; the restart is a second orchestrator on the same task repository.
 *
 * EXPECTED TO FAIL on main @ e665826 (the primitive re-runs and clicks a second time). Session 01 owns the fix
 * (branch claude/239-interrupted-click-1797770684, 16e85ce); this test is expected to pass once their PR merges.
 * No engine patch for this gap is proposed here.
 */
import { beforeEach, expect, it } from 'vitest';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { loadFormPage, makeFormEnv } from '../agent/formFixture';

const rows = () => (window as unknown as { rows: number }).rows;
beforeEach(() => loadFormPage());

/** Replaces the Add row button by a fresh node with the same name and behaviour (a re-render). */
function rerenderAddRow(): void {
  const old = document.getElementById('addrow') as HTMLButtonElement;
  const fresh = old.cloneNode(true) as HTMLButtonElement;
  fresh.addEventListener('click', () => old.click());
  old.replaceWith(fresh);
}

for (const rerender of [false, true]) {
  it(`after "continue" on an uncertain resume, the in-flight click happens exactly once in total${rerender ? ' (the button was re-rendered meanwhile)' : ''}`, async () => {
    const repo = new MemoryTaskRepository();
    let killed = false;
    // The first worker performs the click, then dies before the result comes back (the promise never settles).
    const a = makeFormEnv({ repo, intercept: async (action, run) => (action.type === 'click' && !killed ? ((killed = true), await run(), new Promise(() => undefined)) : run()) });
    const t = await a.orch.start({ instruction: 'Click the Add row button exactly once. Check the News checkbox.', tabId: 1 });
    await a.orch.idle(t.id);
    await a.orch.approvePlan(t.id, true);
    for (let i = 0; i < 50 && !killed; i++) await new Promise((r) => setTimeout(r, 10));
    expect(rows()).toBe(1);
    if (rerender) rerenderAddRow();

    const b = makeFormEnv({ repo });
    expect(await b.orch.recover()).toEqual([t.id]);
    expect((await b.orch.resume(t.id)).pending).toMatchObject({ kind: 'uncertain_resume' });
    await b.orch.answer(t.id, 'continue');
    await b.orch.idle(t.id);
    expect(rows()).toBe(1);
    expect(b.performed.filter((p) => p.startsWith('click:'))).toEqual([]);
  });
}
