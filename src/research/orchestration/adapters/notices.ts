/**
 * Page wording the provider adapters (#31–#34) and the content-side ChatPage
 * recognise: context exhaustion, error notices, usage limits and the
 * localized names of the few buttons ChatPage looks up by name. Pure and
 * dependency-free so the content script and the background share one list.
 *
 * Every phrase here is a synthetic paraphrase checked only against the
 * fixtures in tests/unit/orchestration-adapter-*.test.ts and
 * tests/unit/loop-chat-page.test.ts. English is the primary language; French,
 * German and Spanish variants cover the same notices. None of it is verified
 * against the live sites (docs/PROVIDER-COMPATIBILITY.md).
 */

/** ChatPage returns at most this many characters of the last reply; a reply this long was cut. */
export const MAX_INSPECTED_REPLY_CHARS = 1_000_000;

/** Longest matched phrase kept in evidence: never more of the page than the notice itself. */
export const MAX_EVIDENCE_PHRASE_CHARS = 120;

/** Word boundaries that also hold next to accented letters (JavaScript's \b is ASCII-only). */
const B = '(?<![\\p{L}\\p{N}_])';
const E = '(?![\\p{L}\\p{N}_])';

/** A case-insensitive, Unicode, whitespace-tolerant pattern bounded by whole words. */
const rx = (src: string) => new RegExp(B + src.replace(/ /g, '\\s+') + E, 'iu');

/* ------------------------------------------------------------------ */
/* Context exhaustion (#31)                                            */
/* ------------------------------------------------------------------ */

/**
 * The conversation itself is full. Deliberately narrow: each pattern names
 * the conversation (or its context window) together with "too long",
 * "maximum length" or "full", so a usage limit ("you've reached our limit of
 * messages"), a single over-long message ("the message you submitted was too
 * long") or an essay about context windows does not match.
 */
const CONTEXT_PATTERNS: readonly RegExp[] = [
  // English
  rx('(?:this|the|your|current) (?:conversation|chat|thread) (?:is|has (?:gotten|become|grown)|got|became|grew) (?:too long|too large)(?! (?:to|for)(?![\\p{L}]))'),
  // A bare "Conversation (is) too long" counts only at the start of a sentence (a notice title).
  rx('(?<=(?:^|[.!?:\\n])\\s*)conversation (?:is )?too long(?! (?:to|for)(?![\\p{L}]))'),
  rx('(?:conversation|chat|thread) (?:has )?(?:reached|hit|exceeded) (?:its|the) (?:maximum|max) (?:context |conversation )?(?:length|size)'),
  rx("(?:reached|hit|exceeded) the (?:maximum|max) (?:context |conversation |chat )?length (?:for|of|in) (?:this|the|your) (?:conversation|chat|thread)"),
  rx('maximum (?:conversation|chat|context) length (?:reached|exceeded|hit)'),
  rx('(?:conversation|chat|thread) (?:has )?reached its (?:length |size |context )?limit'),
  rx('(?:this|the) (?:conversation|chat|thread) is full(?! of)'),
  rx('context (?:window|length|limit) (?:is |was |has been )?(?:full|exceeded|reached)(?! of)'),
  // French
  rx('(?:conversation|discussion) (?:est |devient |est devenue )?trop longue(?! pour(?![\\p{L}]))'),
  rx("(?:atteint|dépassé) la (?:longueur|taille) maximale (?:de|pour|d['’]une) (?:cette |la )?(?:conversation|discussion)"),
  rx('longueur maximale (?:de la |de cette )?(?:conversation|discussion) (?:atteinte|dépassée)'),
  // German
  rx('(?:Unterhaltung|Konversation|Chat|Gespräch) (?:ist )?zu lang(?!,? (?:um|für)(?![\\p{L}]))'),
  rx('maximale (?:Länge|Kontextlänge) (?:für |dieser |der |dieses )?(?:diese |dieser |den |die )?(?:Unterhaltung|Konversation|Chat|Gesprächs?) (?:wurde |ist )?(?:erreicht|überschritten)'),
  // Spanish
  rx('(?:conversación|chat) (?:es |se ha vuelto |ya es )?demasiado larg[ao](?! para(?![\\p{L}]))'),
  rx('(?:alcanzado|superado|llegado a) la longitud máxima (?:de|para|en) (?:esta |la |este |el )?(?:conversación|chat)'),
  rx('longitud máxima de (?:la |esta )?conversación (?:alcanzada|superada)'),
];

/** Words that make a sentence hypothetical, reported or explanatory rather than the notice itself. */
const HYPOTHETICAL_RE = rx(
  '(?:if|when|whenever|once|whether|unless|until|before|in case|avoid|prevent|might|may|could|would|should|example|e\\.g|said|says|asked|wrote|quote|quoted|means?|meaning|explain|explains|si|quand|lorsque|lorsqu|avant|pourrait|exemple|signifie|wenn|falls|bevor|ob|könnte|würde|Beispiel|bedeutet|cuando|antes|podría|ejemplo|significa)',
);
const NEGATION_RE = /(?:\b(?:not|never|nicht|nie|nunca|pas|jamais)\s*|n['’]t\s*)$/i;

/** Unbalanced quotes or code before the match: the phrase is quoted, not shown by the site. */
function quoted(prefix: string): boolean {
  const count = (re: RegExp) => (prefix.match(re) ?? []).length;
  if (count(/"/g) % 2 === 1 || count(/`/g) % 2 === 1) return true;
  // German quotes open with „ and close with “; English ones open with “ and close with ”.
  const german = count(/„/g);
  if (german > count(/“/g) || count(/“/g) - german > count(/”/g) || count(/«/g) > count(/»/g)) return true;
  return false;
}

/**
 * The first exhaustion phrase in `text` that reads as the notice itself:
 * not quoted, not in a question, not hypothetical or reported speech, not
 * negated. Returns the matched phrase (whitespace collapsed, bounded) or
 * undefined.
 */
export function findContextExhaustion(text: string): string | undefined {
  if (!text) return undefined;
  for (const re of CONTEXT_PATTERNS) {
    const g = new RegExp(re.source, 'giu');
    for (const m of text.matchAll(g)) {
      const at = m.index ?? 0;
      const before = text.slice(0, at);
      const sentenceStart = Math.max(before.search(/[^.!?\n]*$/u), 0);
      const sentencePrefix = before.slice(sentenceStart);
      const rest = text.slice(at + m[0].length);
      const endIdx = rest.search(/[.!?\n]/u);
      const terminator = endIdx >= 0 ? rest[endIdx] : '';
      if (terminator === '?' || /¿/.test(sentencePrefix)) continue;
      if (quoted(before)) continue;
      if (HYPOTHETICAL_RE.test(sentencePrefix)) continue;
      if (NEGATION_RE.test(sentencePrefix.slice(-12))) continue;
      return m[0].replace(/\s+/g, ' ').slice(0, MAX_EVIDENCE_PHRASE_CHARS);
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Error notices                                                       */
/* ------------------------------------------------------------------ */

/** A failed generation or network problem, as a banner or as the whole (short) reply. */
export const ERROR_NOTICE_RE = rx(
  [
    'something went wrong',
    'something seems to have gone wrong',
    'an? (?:unexpected |unknown |internal )?error (?:has )?occurred',
    'there was an error',
    'error (?:generating|in) (?:a |the )?(?:response|message|body stream)',
    'network error',
    'connection (?:lost|error|failed|interrupted)',
    'failed to (?:generate|load|send|fetch)',
    'unable to (?:generate|load) (?:a |the )?(?:response|answer|conversation)',
    'internal server error',
    'having (?:a )?hard time fulfilling',
    // French
    "une erreur (?:s['’]est produite|est survenue|inattendue)",
    "quelque chose s['’]est mal passé",
    'erreur (?:de )?réseau',
    // German
    'etwas ist schiefgelaufen',
    'ein (?:unerwarteter )?Fehler ist aufgetreten',
    'Netzwerkfehler',
    // Spanish
    'algo salió mal',
    'se (?:ha )?producido un error',
    'ha ocurrido un error',
    'error de (?:red|conexión)',
  ].join('|').replace(/^/, '(?:') + ')',
);

/** Reply-level notices are only read in the first part of a short reply. */
const NOTICE_HEAD_CHARS = 160;

/**
 * Whether a short reply is itself an error notice ("Something went wrong.
 * Regenerate"), not research that mentions errors. Quoted or hypothetical
 * mentions do not count.
 */
export function findErrorNotice(text: string): string | undefined {
  const head = text.trim().slice(0, NOTICE_HEAD_CHARS);
  const m = head.match(ERROR_NOTICE_RE);
  if (!m) return undefined;
  const before = head.slice(0, m.index ?? 0);
  const sentencePrefix = before.slice(Math.max(before.search(/[^.!?\n]*$/u), 0));
  if (quoted(before) || HYPOTHETICAL_RE.test(sentencePrefix)) return undefined;
  return m[0].replace(/\s+/g, ' ').slice(0, MAX_EVIDENCE_PHRASE_CHARS);
}

/* ------------------------------------------------------------------ */
/* Usage limits (words only; durations are parsed in common.ts)         */
/* ------------------------------------------------------------------ */

/** Usage-limit wording in English, French, German and Spanish. */
export const QUOTA_RE = new RegExp(
  B +
    '(?:' +
    [
      // English
      'usage (?:limit|cap)',
      'rate limit',
      'limit reached',
      'reached (?:your|the|our) (?:[\\p{L}\\p{N}-]+ ){0,3}(?:limit|cap)',
      'hit (?:your|the) (?:[\\p{L}\\p{N}-]+ ){0,3}limit',
      'quota',
      'too many (?:requests|messages|queries)',
      'out of (?:[\\p{L}]+ )?(?:queries|messages|searches|research(?:es)?)',
      'upgrade (?:to|your plan|for more)',
      'try again (?:in|after) (?:about |approximately |around |~ ?)?\\d',
      'try again tomorrow',
      // French
      "limite (?:d['’]utilisation )?(?:atteinte|quotidienne)",
      '(?:atteint|dépassé) (?:votre|la|notre) (?:[\\p{L}-]+ ){0,2}limite',
      'trop de (?:requêtes|messages|demandes)',
      'réessayez (?:dans (?:environ )?\\d|demain)',
      // German
      '(?:Nutzungs|Anfrage|Tages)?limit (?:erreicht|überschritten)',
      '(?:Ihr|dein|Ihren|deinen) (?:[\\p{L}-]+ ){0,2}Limit erreicht',
      'zu viele (?:Anfragen|Nachrichten)',
      'versuchen? (?:Sie )?es (?:in (?:etwa )?\\d|morgen)',
      // Spanish
      '(?:alcanzado|llegado a|superado) (?:tu|el|su|nuestro) (?:[\\p{L}-]+ ){0,2}límite',
      'límite (?:de uso |diario )?(?:alcanzado|superado)',
      'demasiadas (?:solicitudes|peticiones|consultas|mensajes)',
      '(?:vuelve a intentarlo|inténtalo de nuevo|vuelva a intentarlo) (?:en (?:unos |unas )?\\d|mañana)',
    ]
      .map((s) => s.replace(/ /g, '\\s+'))
      .join('|') +
    ')',
  'iu',
);

/** Wording ChatPage uses to label a banner a usage limit rather than an error. */
export const LIMIT_HINT_RE = /limit|too many|limite|límite|trop de|zu viele|demasiadas/i;

/* ------------------------------------------------------------------ */
/* Content-side hints and button names                                  */
/* ------------------------------------------------------------------ */

/** A role="alert" element is read as a blocker only when it says something like this. */
export const ALERT_HINT_RE =
  /error|went wrong|limit|try again|unusual activity|too long|maximum length|erreur|réessayez|trop longue|longueur maximale|fehler|schiefgelaufen|erneut|zu lang|maximale länge|salió mal|límite|vuelve a intentarlo|inténtalo de nuevo|demasiado larg|longitud máxima/i;

/** Names of the composer's Send button (semantic fallback when the profile selectors miss). */
export const SEND_NAME_RE = /^(?:send|submit|envoyer|senden|absenden|enviar)\b/i;
/** Names of the Stop button shown while a reply streams. */
export const STOP_NAME_RE = /^(?:stop|stopp|anhalten|arrêter|detener)(?![\p{L}])/iu;
/** Names of a sign-in button on a signed-out page. */
export const LOGIN_NAME_RE = /^(?:log ?in|sign ?in|se connecter|connexion|anmelden|einloggen|iniciar sesión|acceder)$/i;
/** Names of the deep-research plan approval button. Reported, never clicked. */
export const START_RESEARCH_NAME_RE = /^(?:start research|lancer la recherche|démarrer la recherche|recherche starten|iniciar investigación|empezar investigación|comenzar investigación)$/i;
/** Interstitial titles of challenge pages ("Just a moment..."). */
export const CHALLENGE_TITLE_RE = /^(?:just a moment|attention required|un instant|un moment|einen moment|nur einen moment|un momento)/i;
/** Challenge wording on a page without a message box. */
export const CHALLENGE_TEXT_RE =
  /verify you are human|unusual traffic|checking (?:if the site connection is secure|your browser)|vérifiez que vous êtes humain|vérification que vous êtes humain|bestätigen sie, dass sie ein mensch sind|ungewöhnlichen datenverkehr|verifica que eres humano|tráfico inusual/i;
