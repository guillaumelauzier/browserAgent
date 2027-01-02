/**
 * The application form over the existing browser actions (#239, #363). Every
 * change goes through the caller's `perform`, so site access, policy, approvals
 * and the audit log apply as for any other action. Files are attached by the
 * owner: the browser has no action for that.
 */
import type { BrowserAction } from '../../shared/types/actions';
import { AgentError, type ActionResult, type PageInspection, type PageSnapshot, type ResolvedElement } from '../../shared/types/results';
import { fold } from '../locale';
import type { FormField } from './fields';
import type { FormEffect, FormPage, FormPort } from './draft';

const kindOf = (e: ResolvedElement): FormField['kind'] | undefined => {
  if (e.tag === 'select') return 'select';
  if (e.type === 'file') return 'file';
  if (e.role === 'checkbox' || e.role === 'switch') return 'checkbox';
  if (e.role === 'radio') return 'radio';
  return e.editable || e.sensitiveField ? 'text' : undefined;
};

/** Fields of a complete, document-ordered snapshot. Exported for tests. */
export function fieldsOf(elements: readonly ResolvedElement[]): FormField[] {
  const seen = new Map<string, number>();
  return elements.flatMap((e) => {
    const kind = e.visible && !e.disabled ? kindOf(e) : undefined;
    if (!kind) return [];
    const label = (e.name || e.placeholder || '').trim();
    const section = e.sections?.[0]?.trim();
    const key = [kind, fold(section ?? ''), fold(label)].join('|');
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return [{
      ref: e.ref, key: n ? `${key}#${n}` : key, kind, label, ...(section && { section }),
      ...(e.tag === 'input' && e.type && { inputType: e.type }),
      value: e.sensitiveField ? '' : kind === 'select' ? (e.selectedText ?? '') : (e.value ?? ''),
      ...(e.checked !== undefined && { checked: e.checked }),
      ...(e.options && { options: e.options.filter((o) => !o.disabled).map((o) => o.text) }),
      required: /\*\s*$|\((?:required|pflichtfeld|obligatoire|obbligatorio)\)/i.test(label),
      ...(e.sensitiveField && { sensitive: true }),
      ...(e.valueTruncated && { truncated: true }),
    }];
  });
}

export function browserForm(perform: (action: BrowserAction) => Promise<ActionResult>, tabId: number): FormPort {
  const run = async <T>(action: BrowserAction): Promise<T> => {
    const r = await perform({ ...action, tabId });
    if (!r.success) throw new AgentError(r.error?.code ?? 'INTERNAL', r.error?.message ?? 'The browser action failed.', r.error?.retryable ?? false, r.error?.details);
    return r.result as T;
  };
  const change = async (action: BrowserAction): Promise<FormEffect> => ((await run<{ formSubmitted?: boolean } | undefined>(action))?.formSubmitted ? { submitted: true } : {});
  // The ref must still be the reviewed element, never one that merely looks alike.
  const exact = (ref: string) => ({ ref, noRebind: true });
  const read = async (final: boolean): Promise<FormPage> => {
    const snap = await run<PageSnapshot>({ type: 'snapshot', includeHidden: true, ...(final && { applicationForms: true }) });
    if (snap.truncated) throw new AgentError('INVALID_STATE', 'The form is too large to read completely. Fill it in yourself.', false);
    const page = await run<PageInspection>({ type: 'inspectPage', include: ['headings', 'text'], maxTextLength: 20_000 });
    if (page.url !== snap.url) throw new AgentError('APPROVAL_STALE', 'The page changed while it was read. Review it again.', false);
    const nativeApplications = snap.nativeApplications ?? [];
    const nativeFields = new Map(nativeApplications.flatMap((form) => form.fields.map((field) => [field.ref, field] as const)));
    const fields = fieldsOf(snap.elements).map((field) => {
      const native = nativeFields.get(field.ref);
      return native ? { ...field, required: field.required || native.required, radioGroup: native.radioGroup, files: native.files } : field;
    });
    return {
      url: snap.url, title: snap.title, text: [...(page.headings ?? []).map((h) => h.text), page.text ?? ''].join('\n'),
      fields, requireJobEvidence: true, ...(final && { nativeApplications }),
      buttons: snap.elements.filter((e) => e.visible && !e.disabled && (e.role === 'button' || e.role === 'link')).map((e) => ({ ref: e.ref, name: e.name, ...(e.href && { href: e.href }) })),
      ...(snap.challenge && { challenge: true }),
    };
  };
  return {
    read: () => read(false),
    readForSubmit: () => read(true),
    type: (ref, text) => change({ type: 'type', target: exact(ref), text, clear: true, pressEnter: false }),
    select: (ref, option) => change({ type: 'select', target: exact(ref), value: option }),
    check: (ref) => change({ type: 'check', target: exact(ref), checked: true }),
    click: async (ref, guard) => void (await run({ type: 'click', target: exact(ref), ...(guard && { expectedApplication: guard }) })),
  };
}
