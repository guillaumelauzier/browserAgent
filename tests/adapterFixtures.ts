/**
 * Synthetic page observations for the provider adapter tests (#32–#34).
 * URLs come from orchestrationFixtures; nothing here is a real conversation.
 */
import { conversationKey, promptFingerprint } from '../src/research/loop/dispatch';
import type { SubmitTurn } from '../src/research/orchestration/adapters/types';
import type { ChatInspection } from '../src/shared/types/messages';

export const MARKER = 'bia-0123456789ab';

/**
 * An idle, signed-in conversation page with one exchange and an empty composer.
 * Quiet for 2 s, the least quiet a finished reply needs. Completion still takes
 * the full `quietMs` window, which #174 starts at the page's last change.
 */
export function inspection(url: string, over: Partial<ChatInspection> = {}): ChatInspection {
  return {
    url,
    title: 'Fixture conversation',
    composer: { found: true, length: 0 },
    canSend: false,
    generating: false,
    userCount: 1,
    assistantCount: 1,
    lastUserText: 'earlier question',
    markers: [],
    lastAssistantText: 'earlier answer',
    quietMs: 2_000,
    ...over,
  };
}

/** A recorded, sealed turn as the dispatch ledger (#39) keeps it. */
export function sealedTurn(url: string, text = `[Research task · ref ${MARKER}] Fixture prompt`, over: Partial<SubmitTurn> = {}): SubmitTurn {
  return { text, url, marker: MARKER, fingerprint: promptFingerprint(text), conversationKey: conversationKey(url)!, ...over };
}

/* ------------------------------------------------------------------ */
/* Context-exhaustion corpus (#31)                                     */
/* ------------------------------------------------------------------ */

/**
 * Synthetic paraphrases of the notices ChatGPT shows when a conversation is
 * full, in the four languages the adapters match. None is copied from the
 * live site; they model the wording families (too long, maximum length,
 * context window full) that detection must accept.
 */
export const EXHAUSTION_POSITIVES: readonly string[] = [
  "You've reached the maximum length for this conversation, but you can keep talking by starting a new chat.",
  'You’ve reached the maximum length for this conversation. Start a new chat to continue.',
  'This conversation is too long. Please start a new chat to continue.',
  'The conversation is too long, please start a new one.',
  'Conversation too long. Start a new chat to continue.',
  'Conversation is too long',
  'This chat has reached its maximum length.',
  'This conversation has reached its limit. Start a new chat to keep going.',
  'Maximum conversation length reached.',
  'You have reached the maximum context length for this conversation.',
  'Sorry, the context window is full. Start a new conversation.',
  'Error: context limit reached',
  'This conversation is full.',
  'Your chat has grown too long.',
  // French
  'Vous avez atteint la longueur maximale pour cette conversation, mais vous pouvez continuer en démarrant une nouvelle discussion.',
  'Cette conversation est trop longue. Veuillez démarrer une nouvelle discussion.',
  'Longueur maximale de la conversation atteinte.',
  // German
  'Du hast die maximale Länge für diese Unterhaltung erreicht. Starte einen neuen Chat, um fortzufahren.',
  'Diese Unterhaltung ist zu lang. Bitte starte einen neuen Chat.',
  'Die maximale Länge dieser Unterhaltung wurde erreicht.',
  // Spanish
  'Has alcanzado la longitud máxima de esta conversación, pero puedes seguir hablando si inicias un nuevo chat.',
  'Esta conversación es demasiado larga. Inicia un nuevo chat para continuar.',
  'Longitud máxima de la conversación alcanzada.',
];

/**
 * Short texts that must never read as a full conversation: ordinary replies
 * about context, limits or length; quoted, asked-about, hypothetical or
 * negated notices; usage limits (a quota signal, not exhaustion); a single
 * over-long message; localized lookalikes.
 */
export const EXHAUSTION_NEGATIVES: readonly string[] = [
  'Here is the next wave. I kept each prompt short so the context stays manageable.',
  'Models have a maximum context length of 128k tokens; I will keep prompts concise.',
  'Long conversations can exceed the context window, so I summarised the previous waves.',
  'If the context window is full, I will tell you and we can start a new chat.',
  'When this conversation is too long, I will say so.',
  'Should we start a new chat to continue, or is this conversation fine?',
  'Is this conversation too long?',
  'You asked what "This conversation is too long" means: it is a notice from the site.',
  'The phrase “You’ve reached the maximum length for this conversation” appears when a chat is full.',
  'The notice says `conversation too long` when that happens.',
  'For example, the site may say this conversation is too long.',
  'This conversation is not too long yet.',
  'This conversation hasn’t reached its maximum length.',
  'The chat is full of good ideas, so here are three more.',
  'The thread is too long to quote in full; here are the key points.',
  'Rate limits and length limits differ: the limit on message length is per message.',
  // Usage limits: quota, not exhaustion.
  "You've reached our limit of messages per hour. Please try again later.",
  "You've hit your GPT-5 limit. Responses will use another model until your limit resets after 3:00 PM.",
  "You've reached the current usage cap for this model, please try again after 9:12 PM.",
  'Too many requests in 1 hour. Try again later.',
  // A single over-long message is not a full conversation.
  'The message you submitted was too long, please reload the conversation and submit something shorter.',
  'Your message is too long. Shorten it and try again.',
  // Localized lookalikes.
  'Si cette conversation est trop longue, je vous le dirai.',
  'Wenn diese Unterhaltung zu lang ist, sage ich es dir.',
  'Diese Unterhaltung ist zu lang, um sie vollständig zu zitieren.',
  'Esta conversación es demasiado larga para citarla entera.',
  'Vous avez atteint votre limite de messages. Réessayez dans 2 heures.',
  'Has alcanzado tu límite de mensajes. Vuelve a intentarlo en 3 horas.',
];
