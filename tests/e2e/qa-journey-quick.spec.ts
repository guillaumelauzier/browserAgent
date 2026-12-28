import { expect, FIXTURE, test } from './fixtures';
import type { ProjectProfile } from '../../src/projects/types';
import type { JourneyState } from '../../src/qa/journeys/JourneyService';

/** Quick clicks in a journey (#352, #371): the installed extension on a synthetic page whose first answer takes longer than its second. */
const html = (guarded: boolean, slowMs: number) => `<!DOCTYPE html><html lang="en"><title>Shelf</title><body><h1>Shelf</h1>
<button data-ms="${slowMs}">Maps</button><button data-ms="10">Poems</button><p id="out">Nothing chosen</p>
<script>let current; window.clicks = [];
for (const b of document.querySelectorAll('[data-ms]')) b.addEventListener('click', async () => {
  window.clicks.push(performance.now()); current = b;
  await new Promise((r) => setTimeout(r, Number(b.dataset.ms)));
  ${guarded ? 'if (current !== b) return;' : ''}
  document.getElementById('out').textContent = 'List of ' + b.textContent;
});</script></body></html>`;

test('quick clicks reach the page together; a late answer for the first one is found', async ({ context, send }) => {
  test.setTimeout(120_000);
  const gaps: number[] = [];
  await context.exposeFunction('reportClicks', (c: number[]) => void (c.length > 1 && gaps.push(c[1]! - c[0]!)));
  // The first answer comes well after the second click, also on a busy machine.
  await context.route('**/qa-quick/**', (r) => r.fulfill({ contentType: 'text/html', body: html(r.request().url().includes('/guarded'), 900).replace('</body>', '<script>setInterval(() => { if (clicks.length > 1) { reportClicks(clicks); clicks.length = 0; } }, 50)</script></body>') }));
  await send({ type: 'updateSettings', patch: { executionMode: 'autonomous' } });
  const must = async <T>(msg: Record<string, unknown>): Promise<T> => {
    const r = await send<T>(msg);
    if (!r.ok) throw new Error(`${String(msg.type)}: ${r.error.message}`);
    return r.data;
  };
  const { id: projectId } = await must<ProjectProfile>({
    type: 'projectSave', active: true,
    config: {
      name: 'Synthetic shelf', roles: [], icp: [], worksheets: [], limits: { maxPages: 20, maxActions: 40, maxMinutes: 10, maxModelCalls: 0 },
      environments: [{ id: 'staging', label: 'Staging', kind: 'staging', sites: [{ origin: FIXTURE }], excludedPaths: [], allow: ['observe', 'navigate', 'interact'] }],
    },
  });
  let n = 0;
  const run = async (page: string, step: Record<string, unknown>) => {
    const id = `quick-${++n}`;
    const text = (contains: string, absent?: true) => ({ kind: 'text', contains, ...(absent && { absent }) });
    const saved = await must<{ ok: boolean; problems?: unknown }>({
      type: 'qaJourneySave', projectId,
      json: JSON.stringify({
        schemaVersion: 1, id, name: id, version: 1, start: '{{baseUrl}}/', budgetMs: 30_000,
        steps: [{ id: 'choose', action: { type: 'click', target: { role: 'button', name: 'Poems' } }, effect: 'view', budgetMs: 3_000, expect: [text('List of Poems'), text('List of Maps', true)], ...step }],
        goal: { description: 'The chosen list shows.', checks: [text('List of Poems')] },
      }),
    });
    expect(saved, JSON.stringify(saved.problems)).toMatchObject({ ok: true });
    const { preview: { plan } } = await must<{ preview: { plan: { id: string; digest: string } } }>({ type: 'qaJourneyReview', input: { key: `${projectId}:${id}:1`, environmentId: 'staging', baseUrl: `${FIXTURE}/qa-quick/${page}` } });
    await must({ type: 'qaJourneyStart', planId: plan.id, digest: plan.digest, confirmChanges: true });
    let end: JourneyState['last'];
    await expect.poll(async () => {
      const s = await must<JourneyState>({ type: 'qaJourneyState' });
      end = s.running ? undefined : s.last;
      return end?.name;
    }, { timeout: 30_000, intervals: [100] }).toBe(id);
    return `${end!.outcome}: ${end!.summary}`;
  };
  const maps = { quickAfter: [{ role: 'button', name: 'Maps' }] };

  expect(await run('open', maps)).toMatch(/^fail: .*Maps.*then at once.*Poems.*did not stay/);
  // Uncertain only when this machine was too slow to click quickly.
  const kept = await run('guarded', maps);
  expect(gaps).toHaveLength(2);
  expect(kept).toMatch(gaps[1]! <= 100 ? /^pass/ : /^uncertain: .*ms apart/);
  // One click at a time the same page is fine, which is why nothing else notices.
  expect(await run('open', {})).toMatch(/^pass/);
  expect(await run('guarded', { quickAfter: [{ role: 'button', name: 'Missing' }] })).toMatch(/^fail: .*this can be done/);
});
