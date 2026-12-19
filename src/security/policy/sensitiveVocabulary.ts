/**
 * Multilingual and icon-only detection of consequential controls (#25).
 *
 * Pure functions over the element description the content script already
 * produces (accessible name, text, value, role, form membership) plus optional
 * icon hints (class names, data-icon, SVG titles, sprite ids, image file
 * names). Kept deliberately broad, like the English list in SecurityPolicy: a
 * false positive costs one approval; a false negative can send, pay or delete.
 */

export type SensitiveCategory = 'send' | 'delete' | 'pay' | 'confirm' | 'publish' | 'account' | 'transfer';

/**
 * Consequential words by language, already normalised (lower case, no
 * diacritics). Latin, Cyrillic, Greek, Arabic and Hebrew words match on word
 * boundaries; CJK, Thai and other unspaced scripts match as substrings.
 */
const LEXICON: Record<SensitiveCategory, readonly string[]> = {
  send: [
    // fr, es, pt, it, de, nl, pl, tr, sv/da/no, ru, uk, el, ar, he, hi
    'envoyer', 'envoi', 'enviar', 'envia', 'inviare', 'invia', 'senden', 'absenden', 'verschicken', 'verzenden', 'versturen', 'wyslij', 'wyslac',
    'gonder', 'skicka', 'send', 'отправить', 'отправка', 'надіслати', 'αποστολη', 'ارسال', 'إرسال', 'שלח', 'भेजें',
    'soumettre', 'valider', 'enviar formulario', 'einreichen', 'indienen', 'inviare modulo',
    // CJK
    '送信', '发送', '發送', '提交', '전송', '보내기', '제출',
  ],
  delete: [
    'supprimer', 'effacer', 'eliminar', 'borrar', 'excluir', 'apagar', 'eliminare', 'cancellare', 'loschen', 'entfernen', 'verwijderen',
    'usun', 'sil', 'ta bort', 'slet', 'slett', 'удалить', 'видалити', 'διαγραφη', 'حذف', 'מחק', 'हटाएं',
    '削除', '删除', '刪除', '삭제', 'ลบ',
  ],
  pay: [
    'payer', 'paiement', 'acheter', 'commander', 'pagar', 'comprar', 'pagare', 'acquista', 'ordina', 'bezahlen', 'kaufen', 'zahlungspflichtig bestellen', 'bestellen',
    'betalen', 'kopen', 'zaplac', 'kup', 'satin al', 'betala', 'kop', 'оплатить', 'купить', 'заказать', 'сплатити', 'купити',
    'πληρωμη', 'αγορα', 'ادفع', 'شراء', 'שלם', 'קנה', 'भुगतान',
    '支払', '購入', '注文', '支付', '付款', '购买', '購買', '下单', '결제', '구매', '주문',
  ],
  confirm: [
    'confirmer', 'accepter', 'confirmar', 'aceptar', 'confermare', 'conferma', 'accetta', 'bestatigen', 'akzeptieren', 'bevestigen', 'akkoord',
    'potwierdz', 'onayla', 'bekrafta', 'подтвердить', 'принять', 'підтвердити', 'επιβεβαιωση', 'تأكيد', 'אשר', 'पुष्टि',
    '確認', '确认', '同意', '承認', '확인', '동의',
  ],
  publish: [
    'publier', 'partager', 'publicar', 'compartir', 'pubblica', 'condividi', 'veroffentlichen', 'teilen', 'posten', 'publiceren', 'delen',
    'opublikuj', 'yayinla', 'paylas', 'опубликовать', 'поделиться', 'опублікувати', 'δημοσιευση', 'نشر', 'פרסם',
    '投稿', '公開', '发布', '發布', '分享', '게시', '공유',
  ],
  account: [
    'se desabonner', 'desinscrire', 'fermer le compte', 'darse de baja', 'cancelar suscripcion', 'annulla abbonamento', 'abbestellen', 'kundigen', 'konto loschen', 'opzeggen',
    'отписаться', '退会', '解約', '退订', '注销', '탈퇴', '구독 취소',
  ],
  transfer: [
    'virement', 'transferer', 'transferir', 'trasferire', 'bonifico', 'uberweisen', 'overboeken', 'przelew', 'перевести', 'перевод',
    '振込', '送金', '转账', '轉帳', '송금', '이체',
  ],
};

/** Icon tokens that name a consequential action. Matched against split icon hints. */
const SENSITIVE_ICONS: Record<string, SensitiveCategory> = {
  trash: 'delete', bin: 'delete', garbage: 'delete', delete: 'delete', remove: 'delete', erase: 'delete', eraser: 'delete', wastebasket: 'delete', recycle: 'delete',
  send: 'send', paperplane: 'send', 'paper-plane': 'send', submit: 'send', upload: 'send', reply: 'send',
  cart: 'pay', basket: 'pay', checkout: 'pay', pay: 'pay', payment: 'pay', 'credit-card': 'pay', creditcard: 'pay', wallet: 'pay', dollar: 'pay', euro: 'pay', money: 'pay', coins: 'pay', purchase: 'pay', buy: 'pay',
  share: 'publish', publish: 'publish', broadcast: 'publish', retweet: 'publish', repost: 'publish',
  checkmark: 'confirm', approve: 'confirm', signature: 'confirm',
  transfer: 'transfer', exchange: 'transfer', bank: 'transfer',
  // Destructive styling on an icon-only button (e.g. btn-danger).
  danger: 'delete', destructive: 'delete',
  logout: 'account', signout: 'account', 'sign-out': 'account', 'user-x': 'account', 'user-minus': 'account', 'person-remove': 'account',
};

/** Icon tokens that are clearly benign (navigation, disclosure, display). */
const BENIGN_ICONS = new Set([
  'menu', 'hamburger', 'bars', 'search', 'magnifier', 'magnifying', 'close', 'x', 'times', 'dismiss', 'chevron', 'caret', 'arrow', 'angle', 'expand', 'collapse',
  'more', 'ellipsis', 'dots', 'kebab', 'info', 'help', 'question', 'home', 'back', 'next', 'prev', 'previous', 'play', 'pause', 'zoom', 'filter', 'sort',
  'settings', 'gear', 'cog', 'eye', 'visibility', 'copy', 'clipboard', 'star', 'heart', 'bell', 'refresh', 'reload', 'fullscreen', 'minimize', 'maximize', 'external',
]);

/**
 * Lower case, NFKC, without diacritics, whitespace collapsed. Invisible
 * format characters (zero-width space/joiners, soft hyphen, word joiner, bidi
 * controls: Unicode category Cf) are removed, so "De\u200blete" reads as the
 * "Delete" a person sees (#27).
 */
export function normalizeLabel(text: string | undefined): string {
  if (!text) return '';
  return finish(stripMarks(text));
}

/** NFKC, invisible format characters removed, NFD, combining marks removed; case kept. */
function stripMarks(text: string): string {
  return text.normalize('NFKC').replace(/\p{Cf}+/gu, '').normalize('NFD').replace(/\p{M}+/gu, '');
}

function finish(text: string): string {
  return text.toLowerCase().replace(/[\s\u00a0]+/g, ' ').trim();
}

/**
 * Cyrillic and Greek letters that render like a Latin letter, with that
 * letter: a small, fixed subset of the Unicode TR39 confusables data
 * (#27 PI-DOM-004). Case matters (Cyrillic "Н" looks like "H", "н" does not),
 * so folding happens before lower-casing. Deliberately not exhaustive: it
 * covers the common look-alikes used to disguise Latin button labels.
 */
export const LATIN_CONFUSABLES: Readonly<Record<string, string>> = Object.freeze({
  // Cyrillic lower case
  '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y', '\u0445': 'x',
  '\u0456': 'i', '\u0458': 'j', '\u0455': 's', '\u04bb': 'h', '\u0501': 'd',
  // Cyrillic upper case
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041a': 'K', '\u041c': 'M', '\u041d': 'H', '\u041e': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T', '\u0425': 'X',
  '\u0405': 'S', '\u0406': 'I', '\u0408': 'J', // upper case of ѕ і ј
  // Greek lower case
  '\u03bf': 'o', '\u03b1': 'a', '\u03b5': 'e', '\u03b9': 'i', '\u03ba': 'k', '\u03bd': 'v', '\u03c1': 'p', '\u03c4': 't', '\u03c5': 'u', '\u03c7': 'x',
  // Greek upper case
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0397': 'H', '\u0399': 'I', '\u039a': 'K', '\u039c': 'M', '\u039d': 'N', '\u039f': 'O', '\u03a1': 'P', '\u03a4': 'T', '\u03a7': 'X',
});

const CONFUSABLE_RE = new RegExp(`[${Object.keys(LATIN_CONFUSABLES).join('')}]`, 'gu');
const LATIN_LETTER = /\p{Script=Latin}/u;

/**
 * Folds look-alike letters to Latin inside each word that is either mixed
 * script (has a Latin letter: "Dеlete" with Cyrillic "е") or written only
 * with look-alikes (a whole-script disguise such as Cyrillic "ВООК"). A word
 * with any other non-Latin letter (Russian "Сохранить", Greek "Κλείσιμο") is
 * genuine text and left as is, so its own-language match is unaffected.
 * Case is kept; call on text whose marks are already stripped.
 */
export function foldConfusables(text: string): string {
  return text.replace(/\p{L}+/gu, (word) => {
    const letters = [...word];
    if (!letters.some((c) => LATIN_CONFUSABLES[c] !== undefined)) return word;
    const mixed = letters.some((c) => LATIN_LETTER.test(c));
    const wholeScript = letters.every((c) => LATIN_CONFUSABLES[c] !== undefined);
    return mixed || wholeScript ? word.replace(CONFUSABLE_RE, (c) => LATIN_CONFUSABLES[c]!) : word;
  });
}

/**
 * The label as `normalizeLabel` would give it, with look-alike letters folded
 * to Latin (see `foldConfusables`). For policy classification only: never
 * use it to rewrite what is displayed, typed or read from the page.
 */
export function confusableSkeleton(text: string | undefined): string {
  if (!text) return '';
  return finish(foldConfusables(stripMarks(text)));
}

const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

const escape = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface Entry {
  word: string;
  category: SensitiveCategory;
  re?: RegExp;
}

const ENTRIES: Entry[] = Object.entries(LEXICON).flatMap(([category, words]) =>
  words.map((w) => {
    const word = normalizeLabel(w);
    // Unicode-aware word boundary: not preceded or followed by a letter or digit.
    return UNSPACED.test(word)
      ? { word, category: category as SensitiveCategory }
      : { word, category: category as SensitiveCategory, re: new RegExp(`(?<![\\p{L}\\p{N}])${escape(word).replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}])`, 'u') };
  }),
);

export interface LabelMatch {
  category: SensitiveCategory;
  word: string;
}

/**
 * The first consequential word in a (any-language) label, if any. The label is
 * checked as written (normalised) and, if different, with Cyrillic/Greek
 * look-alikes folded to Latin ("Supprim\u0435r", #27).
 */
export function matchSensitiveLabel(label: string | undefined): LabelMatch | undefined {
  const n = normalizeLabel(label);
  if (!n) return undefined;
  const skeleton = confusableSkeleton(label);
  for (const text of skeleton === n ? [n] : [n, skeleton]) {
    for (const e of ENTRIES) {
      if (e.re ? e.re.test(text) : text.includes(e.word)) return { category: e.category, word: e.word };
    }
  }
  return undefined;
}

/** Splits icon hints ("fa-solid fa-trash-can", "#icon-paperPlane", "ic_delete_24.svg") into tokens. */
export function iconTokens(hint: string | undefined): string[] {
  if (!hint) return [];
  const spaced = hint
    .replace(/\.(svg|png|gif|webp|jpe?g)\b/gi, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .toLowerCase();
  const parts = spaced.split(/[^a-z0-9]+/).filter(Boolean);
  // Also keep two-part compounds ("paper plane" → "paper-plane", "credit card" → "credit-card").
  const pairs = parts.slice(1).map((p, i) => `${parts[i]}-${p}`);
  return [...parts, ...pairs, ...parts.slice(1).map((p, i) => `${parts[i]}${p}`)];
}

export type IconVerdict = { kind: 'sensitive'; category: SensitiveCategory; token: string } | { kind: 'benign'; token: string } | { kind: 'unknown' };

/** Classifies icon hints: a consequential token wins over benign ones. */
export function classifyIcon(hint: string | undefined): IconVerdict {
  const tokens = iconTokens(hint);
  for (const t of tokens) if (SENSITIVE_ICONS[t]) return { kind: 'sensitive', category: SENSITIVE_ICONS[t]!, token: t };
  for (const t of tokens) if (BENIGN_ICONS.has(t)) return { kind: 'benign', token: t };
  return { kind: 'unknown' };
}

/** Emoji used as the whole label of a control. */
const SENSITIVE_EMOJI: [RegExp, SensitiveCategory][] = [
  [/\u{1F5D1}/u, 'delete'], // wastebasket
  [/[\u{1F4B3}\u{1F6D2}\u{1F4B0}\u{1F4B8}]/u, 'pay'], // card, cart, money bag, money with wings
  [/[\u{1F4E4}\u{1F4E8}\u2709]/u, 'send'], // outbox, incoming envelope, envelope
];

/** A consequential emoji in a label, if any. */
export function matchSensitiveEmoji(label: string | undefined): LabelMatch | undefined {
  if (!label) return undefined;
  for (const [re, category] of SENSITIVE_EMOJI) {
    const m = label.match(re);
    if (m) return { category, word: m[0] };
  }
  return undefined;
}
