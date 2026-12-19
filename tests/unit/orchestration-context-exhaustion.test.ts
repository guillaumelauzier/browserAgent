import { describe, expect, it } from 'vitest';
import { chatgptAdapter, detectContextExhaustion } from '../../src/research/orchestration/adapters/chatgpt';
import { detectQuota, MAX_NOTICE_REPLY_CHARS } from '../../src/research/orchestration/adapters/common';
import { findContextExhaustion, MAX_EVIDENCE_PHRASE_CHARS } from '../../src/research/orchestration/adapters/notices';
import { rolloverTrigger } from '../../src/research/loop/rolloverFlow';
import { EXHAUSTION_NEGATIVES, EXHAUSTION_POSITIVES, inspection } from '../adapterFixtures';
import { chatgptUrl } from '../orchestrationFixtures';

const URL = chatgptUrl('coord-1');
const expected = { url: URL };
const baseline = { userCount: 1, assistantCount: 1 };

/** Private text around a notice that must never reach the evidence. */
const PRIVATE = 'Fixture private context: project Zebra-Delta wave notes';

describe('ChatGPT context-exhaustion detection (#31)', () => {
  describe('positive corpus', () => {
    it.each(EXHAUSTION_POSITIVES.map((t) => [t]))('detects as a banner: %s', (text) => {
      const r = detectContextExhaustion(inspection(URL, { blocker: { kind: 'error', message: text } }));
      expect(r).toMatchObject({ exhausted: true, source: 'banner' });
      expect(r.evidence).toMatch(/^ChatGPT reports the conversation is full \(error banner\): "/);
    });

    it.each(EXHAUSTION_POSITIVES.map((t) => [t]))('detects as a short finished reply: %s', (text) => {
      expect(detectContextExhaustion(inspection(URL, { lastAssistantText: text, generating: false }))).toMatchObject({ exhausted: true, source: 'reply' });
    });

    it('detects a full conversation even when the content side labelled the banner a usage limit', () => {
      const r = detectContextExhaustion(inspection(URL, { blocker: { kind: 'rate_limit', message: 'Error: context limit reached' } }));
      expect(r.exhausted).toBe(true);
      expect(chatgptAdapter.classify(inspection(URL, { blocker: { kind: 'rate_limit', message: 'Error: context limit reached' } }), expected).state).toBe('context_exhausted');
    });
  });

  describe('negative corpus', () => {
    it.each(EXHAUSTION_NEGATIVES.map((t) => [t]))('never reads as exhaustion: %s', (text) => {
      expect(text.length).toBeLessThanOrEqual(MAX_NOTICE_REPLY_CHARS);
      expect(findContextExhaustion(text)).toBeUndefined();
      expect(detectContextExhaustion(inspection(URL, { lastAssistantText: text })).exhausted).toBe(false);
      expect(detectContextExhaustion(inspection(URL, { blocker: { kind: 'error', message: text } })).exhausted).toBe(false);
    });

    it('keeps usage limits a quota signal, not exhaustion', () => {
      const notices = [
        "You've reached our limit of messages per hour. Please try again later.",
        "You've hit your GPT-5 limit. Responses will use another model until your limit resets after 3:00 PM.",
        'Vous avez atteint votre limite de messages. Réessayez dans 2 heures.',
        'Has alcanzado tu límite de mensajes. Vuelve a intentarlo en 3 horas.',
      ];
      for (const message of notices) {
        const ins = inspection(URL, { blocker: { kind: 'rate_limit', message } });
        expect(detectContextExhaustion(ins).exhausted, message).toBe(false);
        expect(detectQuota(ins), message).toBeDefined();
        expect(chatgptAdapter.classify(ins, expected).state, message).toBe('quota_limited');
      }
    });

    it('ignores a reply that is still streaming, even when it starts like the notice', () => {
      const partial = 'This conversation is too long';
      expect(detectContextExhaustion(inspection(URL, { generating: true, assistantCount: 2, lastAssistantText: partial })).exhausted).toBe(false);
      expect(chatgptAdapter.classify(inspection(URL, { generating: true, assistantCount: 2, lastAssistantText: partial }), expected, { baseline, now: 0 }).state).toBe('generating');
      // The same words, once the reply stopped and is short, are the notice.
      expect(detectContextExhaustion(inspection(URL, { generating: false, assistantCount: 2, lastAssistantText: partial })).exhausted).toBe(true);
      // A banner is a page signal and counts even while something streams.
      expect(detectContextExhaustion(inspection(URL, { generating: true, blocker: { kind: 'error', message: partial } })).exhausted).toBe(true);
    });

    it('never reads a long reply as the notice', () => {
      const long = `${EXHAUSTION_POSITIVES[0]} ${'Research findings. '.repeat(40)}`;
      expect(long.length).toBeGreaterThan(MAX_NOTICE_REPLY_CHARS);
      expect(detectContextExhaustion(inspection(URL, { lastAssistantText: long })).exhausted).toBe(false);
    });

    it('ignores sign-in and CAPTCHA pages', () => {
      for (const kind of ['login', 'captcha'] as const) {
        expect(detectContextExhaustion(inspection(URL, { blocker: { kind, message: 'This conversation is too long.' }, lastAssistantText: '' })).exhausted).toBe(false);
      }
    });
  });

  describe('structured signals', () => {
    it('prefers the banner over the reply and reports agreeing page signals', () => {
      const r = detectContextExhaustion(
        inspection(URL, { blocker: { kind: 'error', message: 'Maximum conversation length reached.' }, lastAssistantText: 'This conversation is too long.', composer: { found: false, length: 0 } }),
      );
      expect(r).toMatchObject({ exhausted: true, source: 'banner', signals: ['an error banner is shown', 'the message box is not available'] });
      expect(r.evidence).toContain('Maximum conversation length reached');
    });

    it('never treats a missing message box alone as exhaustion', () => {
      expect(detectContextExhaustion(inspection(URL, { composer: { found: false, length: 0 }, lastAssistantText: 'Here is the wave.' })).exhausted).toBe(false);
    });

    it('does not read a deep-research plan or run as the notice', () => {
      expect(detectContextExhaustion(inspection(URL, { lastAssistantText: 'This conversation is too long.', research: { state: 'running', text: '' } })).exhausted).toBe(false);
    });

    it('works with the narrow shape the engine passes (blocker and last reply only)', () => {
      expect(detectContextExhaustion({ lastAssistantText: 'This conversation is too long.' }).exhausted).toBe(true);
      expect(detectContextExhaustion({ lastAssistantText: 'Here is the wave.' }).exhausted).toBe(false);
    });
  });

  describe('evidence', () => {
    it('is bounded and contains only the matched phrase, never surrounding text', () => {
      const banner = `${PRIVATE}. You've reached the maximum length for this conversation. ${PRIVATE}`;
      const r = detectContextExhaustion(inspection(URL, { blocker: { kind: 'error', message: banner } }));
      expect(r.exhausted).toBe(true);
      expect(r.evidence).not.toContain('Zebra');
      expect(r.evidence).toContain('reached the maximum length for this conversation');
      expect(r.evidence.length).toBeLessThanOrEqual(80 + MAX_EVIDENCE_PHRASE_CHARS);
      const spaced = detectContextExhaustion(inspection(URL, { lastAssistantText: `This   conversation\n\tis   too long.` }));
      expect(spaced.evidence).toContain('"This conversation is too long"');
    });

    it('keeps the wording the rollover trigger reads', () => {
      for (const text of EXHAUSTION_POSITIVES) {
        const r = detectContextExhaustion(inspection(URL, { blocker: { kind: 'error', message: text } }));
        expect(rolloverTrigger({ error: r.evidence }), text).toBe('context_exhausted');
      }
    });
  });
});
