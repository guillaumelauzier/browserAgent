/**
 * Delivery blockers a researcher reports in prose (M03: Gemini 21–30,
 * Perplexity 30–38; issues #33 #34 #37).
 *
 * "I couldn't create the document", "I don't have access to your Drive
 * folder", "the file could not be saved", "export failed" — in English,
 * French, German or Spanish — mean the delivery will not appear by itself.
 * The assignment is held with the quoted reason and the owner decides (ask
 * the researcher to publish, fix the access and check Drive again, or stop).
 * Nothing is retried, re-sent or approved automatically.
 *
 * Deterministic regular expressions only (no LLM). The patterns are
 * first-person or name the file/export explicitly, so the researcher prompt's
 * own "If you could not publish…" instruction does not match. A blocker is
 * only acted on when the reply carries no JSON receipt and no Drive link
 * (see `deliveryBlocker`): a link still goes to the independent Drive check.
 */
import { NO_DRIVE_RE } from './adapters/researcher';

const OBJ_EN = '(?:document|doc|file|sheet|spreadsheet|report|drive|folder)';
const VERB_EN = '(?:access|create|save|write|upload|export|publish|open|share)';
const NEG_EN = "(?:could(?:n['’]t| not)|can(?:no|['’])t|cannot|was(?:n['’]t| not) able to|(?:am|was) unable to|am not able to|do(?:n['’]t| not) have (?:the ability|access|permission) to)";

/** One pattern per language family; each match is quoted to the owner (at most 160 characters). */
export const DELIVERY_BLOCKER_PATTERNS: readonly { lang: 'en' | 'fr' | 'de' | 'es'; re: RegExp }[] = [
  // English
  { lang: 'en', re: new RegExp(`\\bI\\s+${NEG_EN}\\s+${VERB_EN}\\b[^.\\n]{0,80}?\\b${OBJ_EN}s?\\b`, 'i') },
  { lang: 'en', re: /\bI\s+do(?:n['’]t| not)\s+have\s+(?:access|permission)\s+to\s+(?:your\s+|the\s+)?(?:Google\s+)?(?:Drive|folder|document|file)/i },
  { lang: 'en', re: /\b(?:the\s+)?(?:file|document|doc|sheet|spreadsheet|report)\s+(?:could not|couldn['’]t|cannot|can['’]t)\s+be\s+(?:saved|created|uploaded|exported|published|written)/i },
  { lang: 'en', re: /\b(?:the\s+)?(?:export|upload|save|saving|publishing)\s+(?:has\s+|have\s+)?failed\b|\bfailed\s+to\s+(?:create|save|upload|export|publish)\s+(?:the\s+|your\s+)?(?:document|doc|file|sheet|spreadsheet|report)/i },
  // French
  { lang: 'fr', re: /\bje\s+n['’]ai\s+pas\s+pu\s+(?:créer|enregistrer|sauvegarder|exporter|téléverser|publier|accéder|écrire)\b/i },
  { lang: 'fr', re: /\bje\s+ne\s+(?:peux|parviens)\s+pas\s+(?:à\s+)?(?:créer|enregistrer|sauvegarder|exporter|publier|accéder)\b/i },
  { lang: 'fr', re: /\bje\s+n['’]ai\s+pas\s+(?:accès|l['’]accès|la permission d['’]accéder)\s+(?:à|au)\s+(?:votre\s+|ton\s+|le\s+)?(?:Google\s+)?(?:Drive|dossier|document)/i },
  { lang: 'fr', re: /\ble\s+(?:fichier|document)\s+n['’]a\s+pas\s+pu\s+être\s+(?:enregistré|créé|sauvegardé|exporté|publié)/i },
  { lang: 'fr', re: /\bl['’]export(?:ation)?\s+a\s+échoué|\béchec\s+de\s+l['’]export/i },
  // German
  { lang: 'de', re: /\bich\s+(?:konnte|kann)\s+(?:[^.\n]{0,60}?\s)?nicht\s+(?:erstellen|speichern|hochladen|exportieren|anlegen|veröffentlichen|zugreifen)\b/i },
  { lang: 'de', re: /\bich\s+habe\s+keinen\s+Zugriff\s+auf\s+(?:dein(?:en)?\s+|Ihr(?:en)?\s+|den\s+|das\s+)?(?:Google\s+)?(?:Drive|Ordner|Dokument)/i },
  { lang: 'de', re: /\b(?:die\s+Datei|das\s+Dokument)\s+konnte\s+nicht\s+(?:gespeichert|erstellt|exportiert|hochgeladen)\s+werden/i },
  { lang: 'de', re: /\b(?:der\s+)?Export\s+(?:ist\s+)?fehlgeschlagen/i },
  // Spanish
  { lang: 'es', re: /\bno\s+(?:pude|he\s+podido|puedo)\s+(?:crear|guardar|exportar|subir|acceder|publicar)\b/i },
  { lang: 'es', re: /\bno\s+tengo\s+acceso\s+a\s+(?:tu\s+|su\s+|la\s+|el\s+)?(?:Google\s+)?(?:Drive|carpeta|documento)/i },
  { lang: 'es', re: /\b(?:el\s+(?:archivo|documento)\s+no\s+se\s+pudo\s+(?:guardar|crear|exportar|subir)|no\s+se\s+pudo\s+(?:guardar|crear|exportar|subir)\s+el\s+(?:archivo|documento))/i },
  { lang: 'es', re: /\bla\s+exportación\s+(?:ha\s+)?fall(?:ó|ado)|\berror\s+al\s+exportar/i },
];

export interface DeliveryBlocker {
  /** The quoted phrase (at most 160 characters). */
  phrase: string;
  lang: 'en' | 'fr' | 'de' | 'es';
  /** Owner-facing reason, quoting the researcher. */
  message: string;
}

/** Replies above this length are only searched up to it. */
export const MAX_BLOCKER_TEXT_CHARS = 200_000;

/** The first delivery blocker the reply states, or undefined. */
export function findDeliveryBlocker(text: string | undefined): DeliveryBlocker | undefined {
  const body = (text ?? '').slice(0, MAX_BLOCKER_TEXT_CHARS);
  if (!body.trim()) return undefined;
  const hits: { at: number; phrase: string; lang: DeliveryBlocker['lang'] }[] = [];
  const drive = body.match(NO_DRIVE_RE);
  if (drive?.index !== undefined) hits.push({ at: drive.index, phrase: drive[0], lang: 'en' });
  for (const p of DELIVERY_BLOCKER_PATTERNS) {
    const m = p.re.exec(body);
    if (m) hits.push({ at: m.index, phrase: m[0], lang: p.lang });
  }
  const first = hits.sort((a, b) => a.at - b.at)[0];
  if (!first) return undefined;
  const phrase = first.phrase.replace(/\s+/g, ' ').trim().slice(0, 160);
  return { phrase, lang: first.lang, message: `The researcher reported a delivery problem: "${phrase}". Nothing was verified in Google Drive.` };
}

/**
 * Whether a finished reply holds its assignment for the owner: it states a
 * blocker and names no Drive file (a JSON receipt or a link always goes to
 * the independent Drive check first, which decides).
 */
export function deliveryBlocker(text: string | undefined, hasPointer: boolean): DeliveryBlocker | undefined {
  return hasPointer ? undefined : findDeliveryBlocker(text);
}
