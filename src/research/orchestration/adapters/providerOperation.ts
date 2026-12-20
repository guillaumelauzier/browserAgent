/**
 * What a provider confirmation request asks to do (Milestone 03, #33).
 *
 * Perplexity often asks before it creates a Google Doc or Sheet ("Shall I
 * create the Google Doc "W-001-A1-Report" in the folder "Research"?"). The
 * owner rule is: never blindly answer yes. This module turns the request's
 * text (untrusted, bounded by CHAT_SIGNAL_BOUNDS.confirmationChars) into a
 * structured operation that a deterministic policy can compare with the
 * approved assignment (../../loop/confirmationPolicy.ts).
 *
 * Conservative by design: anything it cannot read with confidence is left
 * out (a missing filename, folder or ID), the kind falls back to `unknown`,
 * and any wording of a destructive or outward-facing operation (delete,
 * overwrite, share, publish, move, rename, payment, plan upgrade…) is listed
 * in `unauthorized`. The policy holds for the owner on any of those. Pure;
 * no DOM, no network. English, French, German and Spanish wording; synthetic
 * phrasing only, not observed on the live site.
 */
import { parseDriveFolder } from '../../loop/identity';
import { CHAT_SIGNAL_BOUNDS } from './notices';

export type ProviderOperationKind = 'create_doc' | 'create_sheet' | 'create_file' | 'unknown';

export interface ProviderOperation {
  kind: ProviderOperationKind;
  /** The file the provider says it will create, as written (quotes removed). */
  filename?: string;
  /** The destination it names: a folder name or path as written, and/or a Drive folder ID (from a link or a labelled ID). */
  folder?: { name?: string; id?: string };
  /** Research, assignment or wave IDs the request names with a label ("research ID: W-001"). */
  ids: string[];
  /** How many deliverables the request covers (2 when it names a Doc and a Sheet, several files, or a plural). */
  deliverables: number;
  /** Destructive or outward-facing operations the wording mentions (never answered automatically). */
  unauthorized: string[];
  /** The request text the operation was read from (bounded). */
  raw: string;
}

/** Bounds on what is kept from the untrusted request. */
export const OPERATION_BOUNDS = { filenameChars: 200, folderChars: 200, ids: 10, idChars: 96, unauthorized: 10 } as const;

const W = '(?![\\p{L}\\p{N}])';
const B = '(?<![\\p{L}\\p{N}])';
const re = (src: string, flags = 'giu') => new RegExp(src, flags);

/** Operations never answered automatically, whatever the policy (by language). */
const UNAUTHORIZED: readonly [string, RegExp][] = [
  ['delete', re(`${B}(?:delete|deleting|remove|removing|trash|erase|wipe|supprimer|supprime|effacer|löschen|lösche|entfernen|eliminar|elimine|borrar|borre)${W}`)],
  ['overwrite', re(`${B}(?:overwrite|overwriting|replace|replacing|écraser|écrase|remplacer|remplace|überschreiben|ersetzen|sobrescribir|sobrescriba|reemplazar|reemplace)${W}`)],
  ['share', re(`${B}(?:share|sharing|shared with|invite|grant (?:access|permission)|give access|partager|partage|teilen|freigeben|compartir|comparta)${W}`)],
  ['publish', re(`${B}(?:publish|publishing|make (?:it |the \\S+ )?public|post (?:it )?(?:publicly|online)|publier|publie|veröffentlichen|publicar|publique)${W}`)],
  ['move', re(`${B}(?:move|moving|relocate|déplacer|déplace|verschieben|mover|mueva)${W}`)],
  ['rename', re(`${B}(?:rename|renaming|renommer|renomme|umbenennen|renombrar)${W}`)],
  ['send', re(`${B}(?:send (?:an? )?(?:e-?mail|message)|e-?mail (?:it|the)|envoyer (?:un )?(?:e-?mail|courriel)|senden|enviar)${W}`)],
  ['payment', re(`${B}(?:pay|payment|purchase|buy|billing|credit card|charge|upgrade|subscribe|subscription|plan (?:pro|max|enterprise)|payer|paiement|acheter|abonnement|zahlen|zahlung|kaufen|abonnieren|pagar|pago|comprar|suscrib\\p{L}*)${W}`)],
  ['permissions', re(`${B}(?:connect (?:your )?(?:google )?(?:drive|account)|authori[sz]e|permission|access to your|autoriser|berechtigung|autorizar)${W}`)],
];

/** Creating something: the only operation family the policy can ever answer. */
const CREATE_RE = re(`${B}(?:create|creating|make|making|generate|generating|save|saving|export|exporting|write|writing|put|add|upload|uploading|set up|crée|créer|créerai|génère|générer|enregistre|enregistrer|exporte|exporter|erstelle|erstellen|anlegen|lege|speichere|speichern|exportieren|crea|crear|cree|creo|genera|generar|guarda|guardar|exporta|exportar)${W}`);

const DOC_RE = re(`${B}(?:google docs?|docs? file|docs?|documents?|\\.docx|word (?:document|file)|dokument(?:e)?|documento?s?)${W}`);
const SHEET_RE = re(`${B}(?:google sheets?|spread ?sheets?|sheets?|\\.xlsx|\\.csv|feuilles? de calcul|tableurs?|tabellen(?:blatt|blätter)?|tabelle|hojas? de cálculo)${W}`);
const FILE_RE = re(`${B}(?:files?|fichiers?|datei(?:en)?|archivos?)${W}`);
/** Plurals that mean several deliverables ("Google Docs" the product name is not one). */
const PLURAL_RE = re(`${B}(?:(?<!google )documents|(?<!google )(?:spread ?)?sheets|files|reports|fichiers|documents|dokumente|dateien|archivos|documentos|both|each of|all (?:three|four|five)|(?:two|three|four|five|several|multiple|2|3|4|5) (?:google )?(?:docs?|documents?|sheets?|spreadsheets?|files?|reports?))${W}`);

/** Quoted spans: "…", “…”, «…», „…“, '…' (word-bounded), `…`. */
const QUOTED_RE = /"([^"\n]{1,300})"|“([^”\n]{1,300})”|«\s?([^»\n]{1,300}?)\s?»|„([^“”\n]{1,300})[“”]|`([^`\n]{1,300})`|(?<![\p{L}\p{N}])'([^'\n]{1,300})'(?![\p{L}\p{N}])/gu;

const FILE_EXT_RE = /(?<![\p{L}\p{N}])([\p{L}\p{N}][\p{L}\p{N}._()-]{0,180}?\.(?:docx|xlsx|csv|gdoc|gsheet|pdf|txt|md))(?![\p{L}\p{N}])/iu;
const FOLDER_WORD = '(?:google drive folder|drive folder|folder|directory|dossier|ordner|carpeta)';
const NAMED = '(?:named|called|titled|entitled|with the (?:name|title)|nommée?|intitulée?|appelée?|namens|mit dem (?:namen|titel)|benannt|llamad[oa]|titulad[oa]|con el (?:nombre|título))';
const LABELLED_ID_RE = re(`${B}(?:research|assignment|wave|task|recherche|tâche|forschungs|aufgabe|investigación|tarea)[ _-]?(?:id|identifier|identifiant|kennung)?\\s*(?:[:#=]|\\bis\\b)\\s*["“'\`]?([A-Za-z0-9][A-Za-z0-9._-]{0,95})`);
const LABELLED_ID2_RE = re(`${B}(?:research|assignment|wave|task)[ _-]id\\s+["“'\`]?([A-Za-z0-9][A-Za-z0-9._-]{0,95})`);

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();
const unquote = (s: string) => collapse(s.replace(/^["“”«»„'`\s]+|["“”«»„'`\s]+$/g, ''));

interface Quote {
  text: string;
  start: number;
  end: number;
}

function quotes(text: string): Quote[] {
  const out: Quote[] = [];
  for (const m of text.matchAll(QUOTED_RE)) {
    const inner = m.slice(1).find((g) => g !== undefined) ?? '';
    const t = unquote(inner);
    if (t) out.push({ text: t, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  return out;
}

/** The text with quoted spans and links blanked (so a filename like "Delete-log" is not read as an operation). */
function unquotedText(text: string, qs: Quote[]): string {
  let out = text;
  for (const q of [...qs].reverse()) out = out.slice(0, q.start) + ' '.repeat(q.end - q.start) + out.slice(q.end);
  return out.replace(/https?:\/\/\S+/g, (u) => ' '.repeat(u.length));
}

function folderOf(text: string, qs: Quote[]): ProviderOperation['folder'] {
  const folder: { name?: string; id?: string } = {};
  // A Drive folder link anywhere in the request.
  for (const m of text.matchAll(/https:\/\/drive\.google\.com\/[^\s"”'<>)]+/g)) {
    const id = parseDriveFolder(m[0].replace(/[.,;:!?]+$/, ''));
    if (id) {
      folder.id = id;
      break;
    }
  }
  // A labelled folder ID ("folder ID: 1AbC…").
  const labelled = text.match(re(`${FOLDER_WORD}[ _-]?id\\s*[:#=]?\\s*["“'\`]?([A-Za-z0-9_-]{10,200})`, 'iu'));
  if (!folder.id && labelled?.[1]) folder.id = labelled[1];
  // A folder name: the quote right after "folder" (named …), or right before it ("the "X" folder").
  const lower = text.toLowerCase();
  for (const q of qs) {
    const before = lower.slice(Math.max(0, q.start - 40), q.start);
    const after = lower.slice(q.end, q.end + 20);
    if (re(`${FOLDER_WORD}(?:\\s+${NAMED})?\\s*:?\\s*$`, 'iu').test(before) || re(`^\\s*${FOLDER_WORD}${W}`, 'iu').test(after)) {
      folder.name = q.text.slice(0, OPERATION_BOUNDS.folderChars);
      break;
    }
  }
  // An unquoted path ("in the folder Research/Wave 1", "to My Drive > Research").
  if (!folder.name) {
    const m = text.match(re(`${FOLDER_WORD}\\s+(?:${NAMED}\\s+)?([\\p{L}\\p{N}][\\p{L}\\p{N} _.-]*(?:\\s*[/>]\\s*[\\p{L}\\p{N}][\\p{L}\\p{N} _.-]*)+)`, 'iu'));
    if (m?.[1]) folder.name = collapse(m[1]).replace(/[.?!]+$/, '').slice(0, OPERATION_BOUNDS.folderChars);
  }
  return folder.name || folder.id ? folder : undefined;
}

function filenameOf(text: string, qs: Quote[], folderName: string | undefined): { name?: string; count: number } {
  const lower = text.toLowerCase();
  const candidates: string[] = [];
  for (const q of qs) {
    if (folderName && q.text === folderName) continue;
    const before = lower.slice(Math.max(0, q.start - 60), q.start);
    const after = lower.slice(q.end, q.end + 20);
    // A folder quote is not a file; a quote that only names an answer ("yes") is not one either.
    if (re(`${FOLDER_WORD}(?:\\s+${NAMED})?\\s*:?\\s*$`, 'iu').test(before) || re(`^\\s*${FOLDER_WORD}${W}`, 'iu').test(after)) continue;
    if (/^(?:yes|no|y|n|ok|oui|non|ja|nein|sí|si|confirm|cancel)$/i.test(q.text)) continue;
    // Next to a file word, a naming word, or a create verb.
    const near = re(`(?:${NAMED}|${DOC_RE.source}|${SHEET_RE.source}|${FILE_RE.source}|${CREATE_RE.source})\\s*:?\\s*(?:the |a |an |new )?$`, 'iu').test(before.trimEnd() + ' ') || re(`^\\s*(?:${DOC_RE.source}|${SHEET_RE.source}|${FILE_RE.source})`, 'iu').test(after);
    if (near || FILE_EXT_RE.test(q.text)) candidates.push(q.text.slice(0, OPERATION_BOUNDS.filenameChars));
  }
  if (!candidates.length) {
    const ext = unquotedText(text, qs).match(FILE_EXT_RE)?.[1];
    if (ext) candidates.push(collapse(ext).slice(0, OPERATION_BOUNDS.filenameChars));
  }
  const distinct = [...new Set(candidates.map((c) => c.toLowerCase()))];
  return { ...(candidates[0] && { name: candidates[0] }), count: distinct.length };
}

function idsOf(text: string): string[] {
  const out: string[] = [];
  for (const r of [LABELLED_ID_RE, LABELLED_ID2_RE]) {
    for (const m of text.matchAll(r)) {
      const id = m[1]!.replace(/[.,;:]+$/, '').slice(0, OPERATION_BOUNDS.idChars);
      // "the research is …", "task: create" are words, not IDs: an ID has a digit.
      if (/\d/.test(id) && !out.some((x) => x.toLowerCase() === id.toLowerCase())) out.push(id);
    }
  }
  return out.slice(0, OPERATION_BOUNDS.ids);
}

/**
 * Reads the operation a confirmation request proposes. `text` is untrusted;
 * at most CHAT_SIGNAL_BOUNDS.confirmationChars characters are read.
 */
export function parseProviderOperation(text: string): ProviderOperation {
  const raw = (text ?? '').slice(0, CHAT_SIGNAL_BOUNDS.confirmationChars);
  const flat = raw.replace(/\s+/g, ' ');
  const qs = quotes(flat);
  const plain = unquotedText(flat, qs);

  const unauthorized: string[] = [];
  for (const [name, r] of UNAUTHORIZED) {
    r.lastIndex = 0;
    if (r.test(plain)) unauthorized.push(name);
  }
  const folder = folderOf(flat, qs);
  const file = filenameOf(flat, qs, folder?.name);
  const ids = idsOf(flat);

  const docs = plain.match(DOC_RE)?.length ?? 0;
  const sheets = plain.match(SHEET_RE)?.length ?? 0;
  const ext = file.name?.match(/\.(docx|xlsx|csv)$/i)?.[1]?.toLowerCase();
  const wantsDoc = docs > 0 || ext === 'docx';
  const wantsSheet = sheets > 0 || ext === 'xlsx' || ext === 'csv';
  const creates = re(CREATE_RE.source, 'iu').test(plain);

  let deliverables = Math.max(1, file.count);
  if (wantsDoc && wantsSheet) deliverables = Math.max(deliverables, 2);
  if (re(PLURAL_RE.source, 'iu').test(plain)) deliverables = Math.max(deliverables, 2);

  let kind: ProviderOperationKind = 'unknown';
  if (creates && !(wantsDoc && wantsSheet)) {
    if (wantsDoc) kind = 'create_doc';
    else if (wantsSheet) kind = 'create_sheet';
    else if (re(FILE_RE.source, 'iu').test(plain) || file.name) kind = 'create_file';
  }

  return {
    kind,
    ...(file.name && { filename: file.name }),
    ...(folder && { folder }),
    ids,
    deliverables,
    unauthorized: unauthorized.slice(0, OPERATION_BOUNDS.unauthorized),
    raw,
  };
}

/** Owner-facing one-line description of an operation. */
export function describeOperation(op: ProviderOperation): string {
  const what = { create_doc: 'create a Google Doc', create_sheet: 'create a Google Sheet', create_file: 'create a file', unknown: 'an operation the extension could not classify' }[op.kind];
  const parts = [what];
  if (op.filename) parts.push(`named "${op.filename}"`);
  if (op.folder?.name) parts.push(`in the folder "${op.folder.name}"`);
  if (op.folder?.id) parts.push(`${op.folder.name ? '' : 'in '}folder ID ${op.folder.id}`);
  if (op.ids.length) parts.push(`(IDs: ${op.ids.join(', ')})`);
  if (op.deliverables > 1) parts.push(`— ${op.deliverables} or more deliverables`);
  if (op.unauthorized.length) parts.push(`— also mentions: ${op.unauthorized.join(', ')}`);
  return parts.join(' ').replace(/\s+/g, ' ');
}
