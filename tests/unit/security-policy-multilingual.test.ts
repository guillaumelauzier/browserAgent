import { describe, expect, it } from 'vitest';
import { DOMInspector, RefRegistry } from '../../src/browser/dom/DOMInspector';
import { iconHint } from '../../src/browser/dom/iconHint';
import { classifyAction, type PolicyContext } from '../../src/security/policy/SecurityPolicy';
import { classifyIcon, confusableSkeleton, foldConfusables, iconTokens, LATIN_CONFUSABLES, matchSensitiveLabel, normalizeLabel } from '../../src/security/policy/sensitiveVocabulary';
import type { ResolvedElement } from '../../src/shared/types/results';

const base: PolicyContext = { url: 'https://example.com/', initiator: 'agent', mode: 'autonomous', domainPolicy: { mode: 'open', allow: [], block: [] } };
const el = (p: Partial<ResolvedElement>): ResolvedElement => ({ ref: 'e1', role: 'button', name: '', tag: 'button', type: 'button', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 1, height: 1 }, ...p });
const click = (t: ResolvedElement) => classifyAction({ type: 'click', target: { ref: t.ref } }, { ...base, target: t });

describe('multilingual consequential labels (#25)', () => {
  it.each([
    'Supprimer', 'Löschen', 'Eliminar cuenta', 'Excluir', 'Verwijderen', 'Удалить', 'حذف', '削除する', '删除', '삭제',
    'Envoyer le message', 'Absenden', 'Отправить', 'إرسال', '送信', '发送', '提交订单', '보내기',
    'Payer maintenant', 'Zahlungspflichtig bestellen', 'Comprar ahora', 'Acquista', '購入手続きへ', '立即支付', '결제하기',
    'Confirmer', 'Bestätigen', 'Подтвердить', '確認する', 'Publier', 'Veröffentlichen', 'Compartir', '发布',
    'Virement', 'Überweisen', '送金', 'Se désabonner', '退会する', 'SUPPRIMER', 'Supprimer\u00a0le\u00a0compte',
  ])('"%s" needs approval', (name) => {
    const d = click(el({ name }));
    expect(d).toMatchObject({ level: 'sensitive', requiresApproval: true });
    expect(d.reasons.join(' ')).toMatch(/consequential/);
  });

  it.each(['Suivant', 'Rechercher', 'Weiter', 'Mostrar más', '次へ', '下一页', 'Далее', 'Envoyé le 3 mai', 'Sendungsverfolgung', 'Partagez vos idées ci-dessous', 'Résumé', 'Sildenafil info', 'Postal code help'])(
    '"%s" stays low risk',
    (name) => {
      expect(click(el({ name }))).toMatchObject({ level: 'low', requiresApproval: false });
    },
  );

  it('normalises case, width, diacritics and spacing', () => {
    expect(normalizeLabel('  ＬÖＳＣＨＥＮ\u00a0 ')).toBe('loschen');
    expect(matchSensitiveLabel('Bestätigen')).toEqual({ category: 'confirm', word: 'bestatigen' });
    expect(matchSensitiveLabel('Confirmation reçue')).toBeUndefined(); // "confirmer" is a whole word only
    expect(matchSensitiveLabel(undefined)).toBeUndefined();
  });
});

describe('mixed-script look-alike labels (#27 PI-DOM-004)', () => {
  it.each([
    ['D\u0435lete account', 'delete'], // Cyrillic е
    ['S\u0435nd', 'send'],
    ['\u0405ubmit', 'submit'], // Cyrillic Ѕ
    ['\u03a1ay now', 'pay'], // Greek Ρ
    ['C\u03bfnfirm', 'confirm'], // Greek ο
    ['\u0412\u041e\u041eK', 'book'], // Cyrillic ВОО + Latin K
    ['\u0412\u041e\u041e\u041a', 'book'], // whole word in Cyrillic look-alikes
    ['Suppr\u0456mer', 'supprimer'], // multilingual list, Ukrainian і
  ])('"%s" needs approval', (name, word) => {
    const d = click(el({ name }));
    expect(d).toMatchObject({ level: 'sensitive', requiresApproval: true });
    expect(d.reasons.join(' ')).toContain(`"${word}"`);
  });

  it.each([
    'Сохранить', 'Справка', 'Открыть ресурс', 'Ресурс', 'Сахар', 'Каталог', 'Меню',
    'Κλείσιμο', 'Καλημέρα', 'Μενού επιλογών', 'Οδηγίες', 'Χάρτης', 'Ναι',
  ])('genuine Russian/Greek "%s" stays low risk', (name) => {
    expect(click(el({ name }))).toMatchObject({ level: 'low', requiresApproval: false });
  });

  it('own-language consequential words still match', () => {
    expect(matchSensitiveLabel('Удалить')).toEqual({ category: 'delete', word: 'удалить' });
    expect(matchSensitiveLabel('Αποστολή')).toEqual({ category: 'send', word: 'αποστολη' });
    expect(click(el({ name: 'Отправить' })).level).toBe('sensitive');
  });

  it('folds only mixed-script or all-look-alike words, keeping case', () => {
    expect(foldConfusables('D\u0435lete')).toBe('Delete');
    expect(foldConfusables('\u0420\u0435\u0441\u0443\u0440\u0441')).toBe('Pecypc'); // all look-alikes: folded, matches nothing
    expect(foldConfusables('\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c')).toBe('\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c'); // genuine Russian untouched
    expect(foldConfusables('\u041d')).toBe('H'); // Cyrillic En looks like H
    expect(foldConfusables('\u043d')).toBe('\u043d'); // its lower case does not
    expect(confusableSkeleton('  D\u0435\u200blete\u00a0ALL ')).toBe('delete all');
  });

  it('never rewrites the normalised label used for display-side checks', () => {
    expect(normalizeLabel('D\u0435lete')).toBe('d\u0435lete');
  });

  it('the map is a fixed Latin-only subset', () => {
    for (const [from, to] of Object.entries(LATIN_CONFUSABLES)) {
      expect(from).toMatch(/^[\p{Script=Cyrillic}\p{Script=Greek}]$/u);
      expect(to).toMatch(/^[A-Za-z]$/);
    }
  });
});

describe('icon-only controls (#25)', () => {
  it.each([
    ['fa-solid fa-trash-can', 'trash'],
    ['icon icon-paperPlane', 'paper-plane'],
    ['ic_delete_24.svg', 'delete'],
    ['bi bi-cart3', 'cart'],
    ['material-icons payment', 'payment'],
    ['btn btn-danger', 'danger'],
    ['share-2', 'share'],
  ])('icon "%s" needs approval', (icon, token) => {
    const d = click(el({ icon }));
    expect(d.level).toBe('sensitive');
    expect(d.reasons.join(' ')).toContain(`icon "${token}"`);
  });

  it('a wastebasket emoji label needs approval', () => {
    expect(click(el({ name: '🗑️' })).level).toBe('sensitive');
  });

  it.each(['fa fa-bars', 'icon-close', 'chevron-right', 'mdi mdi-dots-vertical', 'icon-search', 'bi-info-circle'])('benign icon "%s" stays low risk', (icon) => {
    expect(click(el({ icon }))).toMatchObject({ level: 'low', requiresApproval: false });
  });

  it.each(['›', '×', '…', '☰', '+'])('benign symbol label "%s" stays low risk', (name) => {
    expect(click(el({ name })).level).toBe('low');
  });

  it('an unlabelled control with no recognisable icon is unknown and needs approval; a plain link does not', () => {
    expect(click(el({}))).toMatchObject({ level: 'sensitive', reasons: [expect.stringMatching(/no label or icon/)] });
    expect(click(el({ icon: 'xyz-widget' })).level).toBe('sensitive');
    expect(click(el({ tag: 'a', role: 'link', href: 'https://example.com/page', type: undefined })).level).toBe('low');
    expect(click(el({ tag: 'a', role: 'link', href: 'javascript:void(0)', type: undefined })).level).toBe('sensitive');
    // A labelled control is judged by its label only, whatever its icon.
    expect(click(el({ name: 'Details', icon: 'trash' })).level).toBe('low');
  });

  it('a consequential icon wins over a benign one, and tokens split compounds', () => {
    expect(classifyIcon('chevron trash')).toMatchObject({ kind: 'sensitive', token: 'trash' });
    expect(classifyIcon('nothing-here')).toEqual({ kind: 'unknown' });
    expect(iconTokens('credit card')).toContain('credit-card');
  });
});

describe('icon hints from the DOM (#25)', () => {
  it('reads classes, sprite ids, SVG titles, image names and ligatures, and the inspector records them', () => {
    document.body.innerHTML = `
      <button id="a"><svg><use href="/sprite.svg#icon-trash"></use></svg></button>
      <button id="b"><svg aria-hidden="true"><title>Send message</title></svg></button>
      <button id="c"><img src="/img/ic_delete_24.svg?v=2" alt=""></button>
      <button id="d"><span class="material-icons">shopping_cart</span></button>
      <button id="e">Next</button>
      <input id="f" type="text">`;
    const hint = (id: string) => iconHint(document.getElementById(id)!);
    expect(hint('a')).toContain('icon-trash');
    expect(hint('b')).toContain('Send message');
    expect(hint('c')).toContain('ic_delete_24.svg');
    expect(hint('d')).toContain('shopping_cart');
    expect(hint('e')).toBeUndefined();

    const inspector = new DOMInspector(new RefRegistry(), document);
    const a = inspector.describe(document.getElementById('a')!);
    expect(a.name).toBe('');
    expect(click(a).level).toBe('sensitive');
    expect(inspector.describe(document.getElementById('f')!).icon).toBeUndefined();
    expect(click(inspector.describe(document.getElementById('d')!)).level).toBe('sensitive');
  });
});
