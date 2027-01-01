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
export const PPLX_QUOTA_RE = /^(?:(?:you(?:'ve|’ve| have) )?used (?:all|up) (?:of )?your (?:\w+ ){0,3}(?:searches|queries|research(?:es)?)|(?:you have )?no (?:\w+ ){0,2}(?:searches|queries) (?:left|remaining))\b/i;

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

/** Perplexity's per-draft length error is not an account or conversation quota.
 * Match only the whole notice (including its optional instruction), not a
 * report mentioning character limits or a combined genuine quota warning.
 */
export function isDraftLengthNotice(text: string): boolean {
  return /^your query is [\d,]+ characters? over the limit\.?(?:\s+shorten it to submit\.?)?$/i.test(text.replace(/\s+/g, ' ').trim());
}

/** Older builds stored the draft warning with this exact quota evidence prefix. */
export function isMisclassifiedDraftQuota(evidence: string): boolean {
  const prefix = 'Usage limit notice: ';
  return evidence.startsWith(prefix) && isDraftLengthNotice(evidence.slice(prefix.length));
}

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

/* ------------------------------------------------------------------ */
/* Latest-response signals (Milestone 03)                               */
/* ------------------------------------------------------------------ */

/** Bounds on the latest-response signals of ChatInspection (suggestions, confirmation, links…). */
export const CHAT_SIGNAL_BOUNDS = {
  suggestions: 8,
  suggestionChars: 200,
  confirmationChars: 2_000,
  confirmationOptions: 6,
  optionChars: 80,
  noticeChars: 300,
  titleChars: 200,
  labelChars: 80,
  links: 100,
  hrefChars: 2_048,
  linkTextChars: 300,
  /** Exact mode: code blocks read from the latest reply, their characters each, and the label text kept before each. */
  codeBlocks: 60,
  codeBlockChars: 200_000,
  codeBlockBeforeChars: 2_000,
} as const;

/**
 * A stopped or cut-off reply, as the provider labels it. Matched only against
 * a whole short line (the notice itself), never inside research text.
 */
export const INTERRUPTED_RE = new RegExp(
  '^\\s*(?:' +
    [
      // English
      'you stopped this response',
      '(?:the )?(?:response|answer|reply|generation) (?:was )?(?:stopped|interrupted|cancell?ed|cut off)',
      'stopped generating',
      'generation (?:stopped|interrupted)',
      // French
      'vous avez (?:interrompu|arrêté) cette réponse',
      'tu as (?:interrompu|arrêté) cette réponse',
      '(?:réponse|génération) (?:a été )?(?:interrompue|arrêtée|annulée)',
      // German
      '(?:du hast|sie haben) diese antwort (?:gestoppt|angehalten|abgebrochen)',
      '(?:antwort|generierung) (?:wurde )?(?:gestoppt|angehalten|abgebrochen|unterbrochen)',
      // Spanish
      '(?:has|ha) detenido esta respuesta',
      '(?:respuesta|generación) (?:fue )?(?:detenida|interrumpida|cancelada)',
    ]
      .map((s) => s.replace(/ /g, '\\s+'))
      .join('|') +
    ')\\s*[.!…]?\\s*$',
  'iu',
);

/** Longest line read as an interruption notice. */
const INTERRUPTED_LINE_CHARS = 120;

/**
 * The interruption notice in `text` when one of its last lines is exactly
 * such a notice ("You stopped this response"), or undefined. A research
 * report that discusses stopped responses does not match: the notice must be
 * a whole short line at the end of the reply.
 */
export function findInterruption(text: string): string | undefined {
  if (!text) return undefined;
  const lines = text.slice(-2_000).split(/\n/).map((l) => l.trim()).filter(Boolean).slice(-2);
  for (const line of lines.reverse()) {
    if (line.length <= INTERRUPTED_LINE_CHARS && INTERRUPTED_RE.test(line)) return line.slice(0, CHAT_SIGNAL_BOUNDS.noticeChars);
  }
  return undefined;
}

/** Labels of buttons that answer a provider confirmation (button-level detection). */
export const CONFIRM_OPTION_RE =
  /^(?:yes|no|ok|okay|confirm|cancel|approve|deny|decline|allow|continue|proceed|create|go ahead|not now|oui|non|confirmer|annuler|approuver|continuer|créer|ja|nein|bestätigen|abbrechen|erlauben|fortfahren|erstellen|sí|si|confirmar|cancelar|aprobar|continuar|crear)(?![\p{L}])/iu;

type Lang = 'en' | 'fr' | 'de' | 'es';
const YES_NO: Record<Lang, [string, string]> = { en: ['Yes', 'No'], fr: ['Oui', 'Non'], de: ['Ja', 'Nein'], es: ['Sí', 'No'] };

/** An answer format the reply offers: "(yes/no)", "[y/n]", or "yes/no" closing the text. */
const yn = (y: string, n: string) => `(?:[(\\[]\\s*(?:${y})\\s*/\\s*(?:${n})\\s*[)\\]]|(?:${y})\\s*/\\s*(?:${n})\\s*[?.!]?\\s*$)`;
const Q = '["“”«»„\']?\\s*';

/**
 * Explicit yes/no requests: the provider asks for a decision before it goes
 * on. Each names the decision outright (an answer format, "reply yes to
 * confirm", "shall I proceed"); a polite closing offer ("Let me know if
 * you'd like more detail") does not match, nor does an instruction to the
 * reader ("Please confirm the figures with the filings").
 */
const EXPLICIT_CONFIRM: readonly [Lang, RegExp][] = [
  ['en', rx(yn('yes|y', 'no|n'))],
  ['en', rx(`(?:answer|reply|respond|type|say) (?:with )?${Q}(?:yes|no)${Q}(?:or ${Q}(?:yes|no)${Q})?(?:to (?:confirm|proceed|continue|approve|go ahead|cancel)|\\s*[.!:]?\\s*$)`)],
  ['en', rx("please confirm (?:whether|if|that you|before I|so (?:that )?I can|and I(?:['’]ll| will))")],
  ['en', rx('please confirm\\s*[.!:]?\\s*$')],
  ['en', rx('do you (?:confirm|approve)')],
  ['en', rx('(?:shall|should|may|can) I (?:proceed|go ahead|continue)')],
  ['en', rx('(?:do you want|would you like) me to (?:proceed|go ahead|continue)')],
  ['en', rx('(?:is it|is that) (?:ok|okay|alright|all right) (?:if I|for me to|to) (?:proceed|go ahead|continue|create|save|upload|write)')],
  ['fr', rx(yn('oui', 'non'))],
  ['fr', rx(`(?:répondez|réponds|tapez|tape) (?:par )?${Q}oui${Q}(?:ou ${Q}non${Q})?(?:pour (?:confirmer|continuer|procéder)|\\s*[.!:]?\\s*$)`)],
  ['fr', rx('(?:veuillez|merci de) confirmer (?:si|que|avant)')],
  ['fr', rx('(?:confirmez|confirmes)-(?:vous|tu)')],
  ['fr', rx('(?:dois|puis)-je (?:continuer|procéder|poursuivre|y aller)')],
  ['fr', rx('(?:voulez-vous|veux-tu|souhaitez-vous) que je (?:continue|procède|poursuive)')],
  ['de', rx(yn('ja', 'nein'))],
  ['de', rx(`(?:antworte|antworten Sie) mit ${Q}ja${Q}(?:oder ${Q}nein${Q})?`)],
  ['de', rx('bitte bestätigen? (?:Sie )?(?:ob|dass|bevor)')],
  ['de', rx('(?:bestätigen Sie|bestätigst du)(?=[^.!\\n]*\\?)')],
  ['de', rx('(?:soll|darf|kann) ich (?:fortfahren|weitermachen|loslegen)')],
  ['es', rx(yn('sí|si', 'no'))],
  ['es', rx(`(?:responde|responda|escribe|escriba) ${Q}sí${Q}(?:o ${Q}no${Q})?(?:para (?:confirmar|continuar|proceder)|\\s*[.!:]?\\s*$)`)],
  ['es', rx('(?:por favor,? )?confirm[ae] (?:si|que|antes)')],
  ['es', rx('(?:confirmas|confirma usted)(?=[^.!\\n]*\\?)')],
  ['es', rx('(?:debo|puedo) (?:continuar|proceder|seguir)')],
  ['es', rx('(?:quieres|desea|quiere) que (?:continúe|proceda|siga)')],
];

/** Operations on a deliverable the provider may propose before doing them. */
const OPERATION_VERBS = {
  en: 'create|save|upload|export|write|publish|generate|add|append|move|delete|overwrite|replace|share|insert|update|put',
  fr: 'crée|créer|enregistre|enregistrer|exporte|exporter|ajoute|ajouter|publie|publier|déplace|déplacer|supprime|supprimer|partage|partager|génère|générer',
  de: 'erstellen|anlegen|speichern|hochladen|exportieren|hinzufügen|veröffentlichen|verschieben|löschen|überschreiben|teilen|aktualisieren',
  es: 'cree|crear|guarde|guardar|suba|subir|exporte|exportar|añada|añadir|publique|publicar|mueva|mover|elimine|eliminar|comparta|compartir|actualice|actualizar',
};
/** The object of the operation must be a deliverable, not "more detail" or "an example". */
const DELIVERABLE =
  '(?:google (?:docs?|sheets?|drive)|docs?|documents?|sheets?|spreadsheets?|files?|folders?|drive|register|\\.docx|\\.xlsx|\\.csv|fichiers?|dossiers?|feuilles? de calcul|tableurs?|dokument(?:e)?|datei(?:en)?|ordner|tabellen?|archivos?|documentos?|carpetas?|hojas? de cálculo)(?![\\p{L}])';
/** Up to four words between the verb and its object, none of them a preposition that moves away from it ("a table for these files"). */
const filler = (stop: string) => `(?:(?!(?:${stop})(?![\\p{L}]))[\\p{L}\\p{N}'’"“”«».-]+\\s+){0,4}?`;
const STOP_EN = 'for|about|on|of|from|with|comparing|summari[sz]ing|listing|based';
const STOP_FR = 'pour|sur|de|des|du|à partir|avec|comparant|résumant';
const STOP_ES = 'para|sobre|de|del|con|comparando|resumiendo';

/**
 * Proposed operations put as a question ("Would you like me to create the
 * Google Doc …?", "Soll ich das Dokument erstellen?"). Counted only when the
 * last sentence of the reply is that question, it names a deliverable as the
 * operation's object, and it is not an extra offer.
 */
const OPERATION_QUESTION: readonly [Lang, RegExp][] = [
  ['en', rx(`(?:would you like|do you want|shall|should|may|can) (?:me to|I) (?:now )?(?:${OPERATION_VERBS.en})\\s+${filler(STOP_EN)}${DELIVERABLE}`)],
  ['fr', rx(`(?:voulez-vous|veux-tu|souhaitez-vous|souhaites-tu) que je (?:${OPERATION_VERBS.fr})\\s+${filler(STOP_FR)}${DELIVERABLE}`)],
  ['fr', rx(`(?:dois|puis)-je (?:${OPERATION_VERBS.fr})\\s+${filler(STOP_FR)}${DELIVERABLE}`)],
  ['de', rx(`(?:soll|darf|kann) ich (?:[\\p{L}\\p{N}'’"“”„.-]+\\s+){0,6}?${DELIVERABLE}(?:\\s+[\\p{L}\\p{N}'’"“”„.-]+){0,4}?\\s+(?:${OPERATION_VERBS.de})`)],
  ['de', rx(`(?:möchten Sie|möchtest du|willst du|wollen Sie),? dass ich (?:[\\p{L}\\p{N}'’"“”„.-]+\\s+){0,6}?${DELIVERABLE}(?:\\s+[\\p{L}\\p{N}'’"“”„.-]+){0,4}?\\s+(?:${OPERATION_VERBS.de})`)],
  ['es', rx(`(?:quieres|desea|quiere|deseas) que (?:${OPERATION_VERBS.es})\\s+${filler(STOP_ES)}${DELIVERABLE}`)],
  ['es', rx(`(?:debo|puedo) (?:${OPERATION_VERBS.es})\\s+${filler(STOP_ES)}${DELIVERABLE}`)],
];

/** Wording that makes a sentence an offer rather than a decision the provider waits for. */
const OFFER_RE = rx("(?:let me know|feel free|if you(?:['’]d| would)? (?:like|want|prefer|need)|n['’]hésitez pas|si vous (?:le )?souhaitez|si tu veux|sag(?:en Sie)? Bescheid|falls (?:du|Sie)|avísame|si quieres|si lo desea)");

/** Optional, additional offers: never a request to approve what the provider is about to do. */
const OPTIONAL_OFFER_RE = rx(
  "(?:let me know|feel free|if you(?:['’]d| would)? (?:like|want|prefer|need)|also|as well|additionally|in addition|happy to|n['’]hésitez pas|si vous (?:le )?souhaitez|aussi|également|sag(?:en Sie)? Bescheid|falls (?:du|Sie)|auch|gerne|avísame|si quieres|si lo desea|también)",
);

/** At most this much of the reply's end is read for a text-level confirmation. */
const CONFIRM_WINDOW_CHARS = 800;

/**
 * A text-level confirmation request: the reply's final paragraph explicitly
 * asks the user for a yes/no or approve decision before the provider goes on
 * ("Shall I create the Google Doc …? (yes/no)", "Reply yes to confirm").
 * Conservative: quoted or code text is ignored, an optional offer ("Let me
 * know if you'd like more detail", "Would you also like a table?") never
 * counts, and a question inside a research report (not at its end, or not
 * addressed to the user as a decision) does not match.
 *
 * Returns the decision text (the reply's tail, bounded) and the answers it
 * offers, or undefined.
 */
export function findConfirmationRequest(reply: string): { text: string; options: string[] } | undefined {
  if (!reply?.trim()) return undefined;
  // Code blocks and quotations are never the provider's own question.
  const cleaned = reply
    .replace(/```[\s\S]*?```/g, '\n\n')
    .split('\n')
    .filter((l) => !/^\s*>/.test(l))
    .join('\n')
    .trimEnd();
  const paras = cleaned.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
  if (!paras.length) return undefined;
  let window = paras.at(-1)!;
  // A bare answer format on its own line ("(yes/no)", "Reply yes to confirm.") belongs to the paragraph before it.
  if (window.length < 60 && paras.length > 1) window = `${paras.at(-2)!}\n${window}`;
  if (window.length > CONFIRM_WINDOW_CHARS) window = window.slice(-CONFIRM_WINDOW_CHARS);
  if (quoted(window)) return undefined;

  let lang: Lang | undefined;
  for (const [l, re] of EXPLICIT_CONFIRM) {
    const m = window.match(re);
    if (!m) continue;
    // "Let me know if you'd like me to proceed" stays an offer.
    if (OFFER_RE.test(sentenceAround(window, m.index ?? 0, m[0].length))) continue;
    lang = l;
    break;
  }
  if (!lang) {
    // A proposed operation only when the final sentence is that question.
    const last = lastSentence(window);
    if (!last.endsWith('?')) return undefined;
    if (OPTIONAL_OFFER_RE.test(last)) return undefined;
    lang = OPERATION_QUESTION.find(([, re]) => re.test(last))?.[0];
    if (!lang) return undefined;
  }
  const options = offeredOptions(window) ?? YES_NO[lang];
  const tail = cleaned.length > CHAT_SIGNAL_BOUNDS.confirmationChars ? cleaned.slice(-CHAT_SIGNAL_BOUNDS.confirmationChars) : cleaned;
  // From the start of a paragraph when the tail cut one.
  const start = cleaned.length > CHAT_SIGNAL_BOUNDS.confirmationChars ? Math.max(0, tail.search(/\n\s*\n/)) : 0;
  return { text: tail.slice(start).trim(), options };
}

/** The answer pair the text offers ("(yes/no)", "oui/non"), as written. */
function offeredOptions(text: string): string[] | undefined {
  const m = text.match(/(?<![\p{L}])(yes|oui|ja|sí|si|y)\s*\/\s*(no|non|nein|n)(?![\p{L}])/iu);
  return m ? [m[1]!, m[2]!].map((s) => s.slice(0, CHAT_SIGNAL_BOUNDS.optionChars)) : undefined;
}

function sentenceAround(text: string, at: number, len: number): string {
  const before = text.slice(0, at);
  const start = Math.max(before.search(/[^.!?\n]*$/u), 0);
  const rest = text.slice(at + len);
  const end = rest.search(/[.!?\n]/u);
  return text.slice(start, end >= 0 ? at + len + end + 1 : text.length);
}

/** The last sentence, ending punctuation kept. */
function lastSentence(text: string): string {
  const t = text.trim();
  // A sentence ends at . ! ? followed by a space or the end ("report.docx" stays one word).
  return t.split(/(?<=[.!?])\s+|\n/u).map((x) => x.trim()).filter(Boolean).at(-1) ?? t;
}
