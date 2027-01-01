/**
 * Synthetic page variants for the three provider adapters (#32–#34): every
 * failure mode a page can show must classify into one of the typed
 * AdapterStates, and nothing that needs the owner may be typed into.
 */
import { describe, expect, it } from 'vitest';
import { nextMessage } from '../../src/research/orchestration/assignmentProtocol';
import { chatgptAdapter, extractAssignments, MAX_COORDINATOR_REPLY_CHARS, readCoordinatorReply } from '../../src/research/orchestration/adapters/chatgpt';
import { decideSubmit, parseCooldownMs } from '../../src/research/orchestration/adapters/common';
import { geminiAdapter } from '../../src/research/orchestration/adapters/gemini';
import { MAX_INSPECTED_REPLY_CHARS } from '../../src/research/orchestration/adapters/notices';
import { perplexityAdapter } from '../../src/research/orchestration/adapters/perplexity';
import { extractReceipt, MAX_RECEIPT_REPLY_CHARS } from '../../src/research/orchestration/adapters/researcher';
import type { AdapterState, ConversationExpectation, ProviderAdapter } from '../../src/research/orchestration/adapters/types';
import { snapshotRoster } from '../../src/research/orchestration/registry';
import type { ChatInspection } from '../../src/shared/types/messages';
import { inspection, sealedTurn } from '../adapterFixtures';
import { FOLDER_ID, T0, chatgptUrl, fixtureProject, geminiUrl, perplexityUrl } from '../orchestrationFixtures';

const baseline = { userCount: 1, assistantCount: 1 };

interface Provider {
  name: string;
  adapter: ProviderAdapter;
  url: string;
  other: string;
  expected: ConversationExpectation;
}

const PROVIDERS: Provider[] = [
  { name: 'chatgpt', adapter: chatgptAdapter, url: chatgptUrl('coord-1'), other: chatgptUrl('coord-2'), expected: { url: chatgptUrl('coord-1') } },
  { name: 'perplexity', adapter: perplexityAdapter, url: perplexityUrl('px-1'), other: perplexityUrl('px-2'), expected: { url: perplexityUrl('px-1') } },
  { name: 'gemini', adapter: geminiAdapter, url: geminiUrl('gm-1', 1), other: geminiUrl('gm-2', 1), expected: { url: geminiUrl('gm-1', 1), accountIndex: 1 } },
];

/** Classifies the same page twice, `gap` ms apart, as the engine's polls would. */
function settle(p: Provider, ins: ChatInspection, gap = 5_000) {
  const first = p.adapter.classify(ins, p.expected, { baseline, now: 0 });
  return { first, second: p.adapter.classify(ins, p.expected, { baseline, ...(first.poll && { poll: first.poll }), now: gap }) };
}

const OWNER_STATES: AdapterState[] = ['login_required', 'captcha', 'quota_limited', 'error', 'wrong_conversation', 'account_mismatch', 'plan_awaiting_approval', 'context_exhausted', 'unknown'];

for (const p of PROVIDERS) {
  const classify = (ins: ChatInspection) => p.adapter.classify(ins, p.expected);
  const page = (over: Partial<ChatInspection> = {}) => inspection(p.url, over);

  describe(`${p.name} adapter page variants`, () => {
    it('never types into a page that needs the owner or is busy', () => {
      const variants: Partial<ChatInspection>[] = [
        { blocker: { kind: 'login', message: 'Signed out' } },
        { blocker: { kind: 'captcha', message: 'Just a moment' } },
        { blocker: { kind: 'error', message: 'Something went wrong. Please try again.' } },
        { blocker: { kind: 'rate_limit', message: 'Too many requests. Try again in 10 minutes.' } },
        { generating: true },
        { composer: { found: false, length: 0 } },
        { composer: { found: true, length: 9 } },
        { research: { state: 'running', text: 'Researching' } },
      ];
      for (const v of variants) {
        const ins = page(v);
        const d = decideSubmit(sealedTurn(p.url), ins, p.expected, classify(ins));
        expect(d.action, JSON.stringify(v)).not.toBe('type');
      }
    });

    it('waits on a reply that is still streaming and never reads the partial answer as final', () => {
      const partial = page({ generating: true, assistantCount: 2, lastAssistantText: '# Report\n\nFirst para' });
      const a = p.adapter.classify(partial, p.expected, { baseline, now: 0 });
      expect(a.state).toBe('generating');
      expect(a.reply).toBeUndefined();
      // Still streaming after the quiet time: never complete.
      expect(p.adapter.classify(partial, p.expected, { baseline, poll: { hash: 'x', since: -60_000, length: 20 }, now: 60_000 }).state).toBe('generating');
      // The Stop button vanished for one poll but the text keeps growing: the clock restarts.
      const grown = page({ assistantCount: 2, lastAssistantText: '# Report\n\nFirst para, second' });
      const g1 = p.adapter.classify(grown, p.expected, { baseline, now: 1_000 });
      const g2 = p.adapter.classify(page({ assistantCount: 2, lastAssistantText: '# Report\n\nFirst para, second, third' }), p.expected, { baseline, poll: g1.poll!, now: 6_000 });
      expect(g2.state).toBe('generating');
      // A page that changed a moment ago is not quiet yet.
      const busy = settle(p, page({ assistantCount: 2, lastAssistantText: 'Final text', quietMs: 100 }));
      expect(busy.second.state).toBe('generating');
      const quiet = settle(p, page({ assistantCount: 2, lastAssistantText: 'Final text' }));
      expect(quiet.second).toMatchObject({ state: 'complete', reply: 'Final text' });
    });

    it('does not take a regenerated earlier reply as the answer to a new message', () => {
      // Regenerate replaces the last reply in place: no new reply, so nothing to read.
      const regenerated = settle(p, page({ assistantCount: 1, lastAssistantText: 'Regenerated older answer' }));
      expect(regenerated.second.state).toBe('awaiting_reply');
      // Regenerating while the new reply streams: still generating.
      expect(p.adapter.classify(page({ assistantCount: 2, generating: true, lastAssistantText: 'v2' }), p.expected, { baseline, now: 0 }).state).toBe('generating');
    });

    it('reads an error rendered as the reply itself as an error, not a finished answer', () => {
      for (const text of ['Something went wrong. Regenerate', 'Hmm...something seems to have gone wrong.', 'A network error occurred. Please check your connection and try again.', 'Une erreur s’est produite. Réessayez.', 'Ein Fehler ist aufgetreten.', 'Algo salió mal. Vuelve a intentarlo.']) {
        const r = settle(p, page({ assistantCount: 2, lastAssistantText: text }));
        expect(r.first.state, text).toBe('error');
        expect(r.first.manualFallback, text).toBeTruthy();
      }
      // Research that discusses errors is not an error notice.
      const research = settle(p, page({ assistantCount: 2, lastAssistantText: 'Findings: when something went wrong in the 2019 rollout, the team reverted.' }));
      expect(research.second.state).toBe('complete');
      const quoted = settle(p, page({ assistantCount: 2, lastAssistantText: 'The page said "Something went wrong" twice during testing; details below.' }));
      expect(quoted.second.state).toBe('complete');
    });

    it('classifies error banners, including network errors and localized ones', () => {
      for (const message of ['Something went wrong. Please try again later.', 'Network error', 'Une erreur s’est produite.', 'Ein Fehler ist aufgetreten.', 'Se produjo un error.']) {
        const c = classify(page({ blocker: { kind: 'error', message } }));
        expect(c.state, message).toBe('error');
        expect(c.manualFallback, message).toBeTruthy();
      }
    });

    it('pauses on usage limits with and without a retry time, in four languages', () => {
      const cases: [string, number | undefined][] = [
        ["You've reached your limit. Try again in 2 hours.", 2 * 3_600_000],
        ['Too many requests. Try again in 15 minutes.', 15 * 60_000],
        ['Usage limit reached.', undefined],
        ['You have reached the daily limit. Try again tomorrow.', undefined],
        ['Vous avez atteint votre limite. Réessayez dans 3 heures.', 3 * 3_600_000],
        ['Limite d’utilisation atteinte.', undefined],
        ['Sie haben Ihr Limit erreicht. Versuchen Sie es in 45 Minuten erneut.', 45 * 60_000],
        ['Zu viele Anfragen.', undefined],
        ['Has alcanzado tu límite. Vuelve a intentarlo en 2 horas y 30 minutos.', 2.5 * 3_600_000],
        ['Demasiadas solicitudes.', undefined],
      ];
      for (const [message, ms] of cases) {
        for (const kind of ['rate_limit', 'error'] as const) {
          const c = classify(page({ blocker: { kind, message } }));
          expect(c.state, `${kind}: ${message}`).toBe('quota_limited');
          expect(c.retryAfterMs, message).toBe(ms);
          const d = decideSubmit(sealedTurn(p.url), page(), p.expected, c);
          expect(d.action, message).toBe('wait');
        }
      }
    });

    it('does not read a streaming or deep-research reply as a usage-limit notice', () => {
      expect(p.adapter.classify(page({ generating: true, assistantCount: 2, lastAssistantText: 'Rate limits across APIs' }), p.expected, { baseline, now: 0 }).state).toBe('generating');
      expect(p.adapter.classify(page({ assistantCount: 2, lastAssistantText: 'Plan: compare rate limit policies', research: { state: 'plan', text: 'Plan: compare rate limit policies' } }), p.expected, { baseline, now: 0 }).state).toBe('plan_awaiting_approval');
    });

    it('stops on sign-in pages and challenge pages, by banner or by address', () => {
      expect(classify(page({ blocker: { kind: 'login', message: 'Signed out' } })).state).toBe('login_required');
      expect(classify(page({ blocker: { kind: 'captcha', message: 'Just a moment' } })).state).toBe('captcha');
      const signInUrls = ['https://chatgpt.com/auth/login', 'https://www.perplexity.ai/auth/signin', 'https://accounts.google.com/ServiceLogin?continue=x'];
      for (const url of signInUrls) {
        const c = p.adapter.classify(inspection(url), p.expected);
        expect(c.state, url).toBe('login_required');
        expect(decideSubmit(sealedTurn(p.url), inspection(url), p.expected, c).action, url).toBe('manual');
      }
      const challenge = p.adapter.classify(inspection('https://example.test/cdn-cgi/challenge-platform/h/b'), p.expected);
      expect(challenge.state).toBe('captcha');
      expect(challenge.manualFallback).toMatch(/never solves/);
    });

    it('refuses another conversation, a new-chat page and an unreadable address', () => {
      for (const url of [p.other, new URL(p.url).origin + '/', '', 'not a url']) {
        const c = classify(inspection(url));
        expect(c.state, url).toBe('wrong_conversation');
        expect(decideSubmit(sealedTurn(p.url), inspection(url), p.expected, c).action, url).toBe('refuse');
      }
    });

    it('waits on an empty reply and never completes it', () => {
      for (const text of ['', '   \n  ']) {
        const r = settle(p, page({ assistantCount: 2, lastAssistantText: text }));
        expect(r.second.state).toBe('awaiting_reply');
        expect(r.second.reply).toBeUndefined();
      }
    });

    it('completes a very long reply below the inspection cap and refuses one at the cap', () => {
      const below = 'x'.repeat(MAX_INSPECTED_REPLY_CHARS - 1);
      expect(settle(p, page({ assistantCount: 2, lastAssistantText: below })).second.state).toBe('complete');
      const cut = settle(p, page({ assistantCount: 2, lastAssistantText: 'x'.repeat(MAX_INSPECTED_REPLY_CHARS) }));
      expect(cut.first.state).toBe('unknown');
      expect(cut.first.reply).toBeUndefined();
      expect(cut.first.manualFallback).toMatch(/by hand/);
    });

    it('gives every owner state a manual fallback', () => {
      for (const s of OWNER_STATES) expect(p.adapter.manualInstructions(s), s).toBeTruthy();
    });
  });
}

describe('ChatGPT coordinator variants (#32)', () => {
  const p = PROVIDERS[0]!;
  const NONCE = 'n-fixture0000001';
  const ctx = { roster: snapshotRoster(fixtureProject({ perplexity: 1, gemini: 1 }), 'W-001', T0), expectedNonce: NONCE, authorizedFolderIds: [FOLDER_ID], usedWaveIds: [], usedAssignmentIds: [], lastWave: 0 };

  it('reads nothing when the owner edited the "Next" message (the nonce is gone)', () => {
    const ins = inspection(p.url, { userCount: 2, assistantCount: 2, lastUserText: 'Next, but with an edit', lastAssistantText: '{"type":"research_assignments"}' });
    const first = chatgptAdapter.classify(ins, p.expected, { baseline, now: 0 });
    const c = chatgptAdapter.classify(ins, p.expected, { baseline, poll: first.poll!, now: 5_000 });
    expect(c.state).toBe('complete');
    expect(readCoordinatorReply(ins, p.expected, c, ctx)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/stale or answers something else/) });
    // The real "Next" is still recognised.
    expect(readCoordinatorReply({ ...ins, lastUserText: nextMessage(NONCE).replace(/\s+/g, ' ') }, p.expected, c, ctx).kind).toBe('invalid');
  });

  it('bounds the coordinator reply exactly at the limit', () => {
    const atLimit = 'x'.repeat(MAX_COORDINATOR_REPLY_CHARS);
    expect(extractAssignments(atLimit, ctx).kind).toBe('invalid');
    expect(extractAssignments(atLimit, ctx)).not.toMatchObject({ error: expect.stringMatching(/longer than/) });
    expect(extractAssignments(`${atLimit}x`, ctx)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/longer than/) });
    expect(extractAssignments('', ctx)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/empty/) });
  });

  it('refuses a project or custom-GPT copy of the conversation and a shared link', () => {
    for (const url of ['https://chatgpt.com/g/g-p-fixtureproj/c/fixture-coord-1', 'https://chatgpt.com/share/fixture-coord-1', 'https://chatgpt.com/?temporary-chat=true']) {
      expect(chatgptAdapter.classify(inspection(url), p.expected).state, url).toBe('wrong_conversation');
    }
  });

  it('reports a full conversation instead of a usage limit when both words appear', () => {
    const c = chatgptAdapter.classify(inspection(p.url, { blocker: { kind: 'error', message: 'This conversation has reached its limit. Start a new chat.' } }), p.expected);
    expect(c.state).toBe('context_exhausted');
    expect(decideSubmit(sealedTurn(p.url, nextMessage(NONCE)), inspection(p.url), p.expected, c).action).toBe('manual');
  });
});

describe('Perplexity deep research variants (#33)', () => {
  const p = PROVIDERS[1]!;

  it('waits while research runs, even when partial text is stable', () => {
    const running = inspection(p.url, { assistantCount: 2, lastAssistantText: 'Partial findings', research: { state: 'running', text: 'Researching · 23 sources' } });
    const a = perplexityAdapter.classify(running, p.expected, { baseline, now: 0 });
    const b = perplexityAdapter.classify(running, p.expected, { baseline, poll: { hash: 'h', since: -60_000, length: 16 }, now: 60_000 });
    expect([a.state, b.state]).toEqual(['research_in_progress', 'research_in_progress']);
    expect(b.reply).toBeUndefined();
    // A running indicator with the message box hidden is still progress, not selector drift.
    expect(perplexityAdapter.classify({ ...running, composer: { found: false, length: 0 } }, p.expected).state).toBe('research_in_progress');
  });

  it('completes a finished research report once stable, and extracts its receipt', () => {
    const receipt = '```json\n' + JSON.stringify({ type: 'delivery_receipt', assignment_id: 'W-001-A1', agent_id: 'px-a', wave_id: 'W-001', status: 'published', document_title: 'W-001-A1 Report', drive_url: 'https://docs.google.com/document/d/fixtureDoc0000001/edit' }) + '\n```';
    const done = inspection(p.url, { assistantCount: 2, lastAssistantText: `# Report\n\n${receipt}`, research: { state: 'done', text: 'Research complete' } });
    const r = settle(p, done);
    expect(r.second.state).toBe('complete');
    expect(extractReceipt(r.second.reply!, { assignmentId: 'W-001-A1', agentId: 'px-a', waveId: 'W-001' }).kind).toBe('receipt');
    // Finished marker but the reply still streams: generating.
    expect(perplexityAdapter.classify({ ...done, generating: true }, p.expected, { baseline, now: 0 }).state).toBe('generating');
  });

  it('bounds receipt search at the limit', () => {
    expect(extractReceipt('x'.repeat(MAX_RECEIPT_REPLY_CHARS), { assignmentId: 'W-001-A1', agentId: 'px-a' }).kind).toBe('none');
    expect(extractReceipt('x'.repeat(MAX_RECEIPT_REPLY_CHARS + 1), { assignmentId: 'W-001-A1', agentId: 'px-a' }).kind).toBe('rejected');
  });

  it('treats a signed-out thread as sign-in, not as ready', () => {
    const c = perplexityAdapter.classify(inspection(p.url, { blocker: { kind: 'login', message: 'You are signed out of this site.' } }), p.expected);
    expect(c.state).toBe('login_required');
  });
});

describe('Gemini account and plan variants (#34)', () => {
  const p = PROVIDERS[2]!;

  it('detects the wrong Google account in every direction', () => {
    const cases: [string, ConversationExpectation, AdapterState][] = [
      [geminiUrl('gm-1', 2), { url: geminiUrl('gm-1', 1), accountIndex: 1 }, 'account_mismatch'],
      [geminiUrl('gm-1'), { url: geminiUrl('gm-1', 1), accountIndex: 1 }, 'account_mismatch'],
      [geminiUrl('gm-1', 1), { url: geminiUrl('gm-1'), accountIndex: 0 }, 'account_mismatch'],
      [geminiUrl('gm-1', 0), { url: geminiUrl('gm-1'), accountIndex: 0 }, 'ready'],
      [geminiUrl('gm-1', 1), { url: geminiUrl('gm-1', 1), accountIndex: 2 }, 'account_mismatch'],
      ['https://gemini.google.com/u/2/app', { url: geminiUrl('gm-1', 1), accountIndex: 1 }, 'account_mismatch'],
      ['https://gemini.google.com/u/1/app', { url: geminiUrl('gm-1', 1), accountIndex: 1 }, 'wrong_conversation'],
    ];
    for (const [url, exp, state] of cases) {
      const c = geminiAdapter.classify(inspection(url), exp);
      expect(c.state, `${url} vs ${exp.url}`).toBe(state);
      if (state !== 'ready') expect(decideSubmit(sealedTurn(exp.url), inspection(url), exp, c).action).not.toBe('type');
    }
  });

  it('holds a plan for approval even when its text is stable, short and mentions limits', () => {
    const plan = inspection(p.url, { assistantCount: 2, lastAssistantText: 'Research plan: compare usage limits', research: { state: 'plan', text: 'Research plan: compare usage limits. Start research' } });
    const r = settle(p, plan);
    expect([r.first.state, r.second.state]).toEqual(['plan_awaiting_approval', 'plan_awaiting_approval']);
    expect(r.second.reply).toBeUndefined();
    expect(r.second.manualFallback).toMatch(/never approves/);
    expect(decideSubmit(sealedTurn(p.url), plan, p.expected, r.second).action).toBe('manual');
  });

  it('holds a plan with the message box hidden or a send already in doubt', () => {
    const plan = inspection(p.url, { composer: { found: false, length: 0 }, research: { state: 'plan', text: 'Plan' } });
    expect(geminiAdapter.classify(plan, p.expected).state).toBe('plan_awaiting_approval');
  });
});

describe('cooldown parsing variants', () => {
  it('reads localized and compound durations, and ignores clock times', () => {
    expect(parseCooldownMs('Réessayez dans environ 2 heures')).toBe(2 * 3_600_000);
    expect(parseCooldownMs('Versuchen Sie es in 3 Stunden erneut')).toBe(3 * 3_600_000);
    expect(parseCooldownMs('nach 90 Sekunden')).toBe(90_000);
    expect(parseCooldownMs('Vuelve a intentarlo en 1 día')).toBe(86_400_000);
    expect(parseCooldownMs('try again in 1 hour and 15 minutes')).toBe(75 * 60_000);
    expect(parseCooldownMs('until your limit resets after 3:00 PM')).toBeUndefined();
    expect(parseCooldownMs('in 3 months')).toBeUndefined();
  });
});
