import type { ApplicationFormGuard, NativeApplicationForm, PageSnapshot } from '../../shared/types/results';
import { sensitiveFieldKind } from './DOMInspector';
import { inspectDocument } from './pageInspection';

type Submitter = HTMLButtonElement | HTMLInputElement;
type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement;

const MAX_FORM_CONTROLS = 250;
const MAX_FORM_TEXT = 256_000;
const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;

const nativeSubmit = (e: Element): Submitter | undefined => {
  if ((e.tagName === 'BUTTON' || e.tagName === 'INPUT') && (e as Submitter).type === 'submit') return e as Submitter;
  return undefined;
};

async function digest(bytes: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function capture(element: Element) {
  const submitter = nativeSubmit(element);
  const form = submitter?.form;
  if (!submitter || !form || !submitter.isConnected || submitter.matches(':disabled') || form.elements.length > MAX_FORM_CONTROLS) return undefined;
  const pageUrl = element.ownerDocument.URL;
  const destination = submitter.hasAttribute('formaction') ? submitter.formAction : form.action || pageUrl;
  const method = submitter.hasAttribute('formmethod') ? submitter.formMethod : form.method;
  const target = submitter.getAttribute('formtarget') ?? form.getAttribute('target') ??
    element.ownerDocument.querySelector('base[target]')?.getAttribute('target') ?? '';
  const encoding = submitter.hasAttribute('formenctype') ? submitter.formEnctype : form.enctype;
  const controls = Array.from(form.elements).filter((control): control is Control => ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(control.tagName));
  if (controls.some((control) => !control.matches(':disabled') && sensitiveFieldKind(control))) return undefined;
  const uploads = controls.flatMap((control) => {
    if (control.matches(':disabled') || control.tagName !== 'INPUT' || control.type !== 'file') return [];
    return Array.from((control as HTMLInputElement).files ?? [], (file) => ({ control, file }));
  });
  if (uploads.reduce((sum, { file }) => sum + file.size, 0) > MAX_ATTACHMENT_BYTES) return undefined;
  // The approval must survive the same rendered employer, role and account
  // evidence that the Applications page checked. Keep it in the digest only.
  const { title, headings, text } = inspectDocument(element.ownerDocument, {
    include: ['headings', 'text'], maxLinks: 0, maxTextLength: 20_000,
  });
  // A session countdown or a clock changes every second and identifies nobody.
  const evidence = JSON.stringify([title, headings, text]).replace(/\b\d{1,2}(?::\d{2}){1,2}\b/g, '#:#');
  const payload = JSON.stringify([
    pageUrl, destination, method, target, encoding, form.noValidate, submitter.formNoValidate, controls.indexOf(submitter),
    evidence,
    controls.map((control) => [
      control.tagName, control.type, control.name, control.value, control.matches(':disabled'), 'required' in control && control.required,
      control.tagName === 'INPUT' ? (control as HTMLInputElement).checked : undefined,
      control.tagName === 'SELECT' ? Array.from((control as HTMLSelectElement).selectedOptions, (option) => [option.value, option.text, option.disabled]) : undefined,
    ]),
    uploads.map(({ file }) => [file.name, file.size, file.lastModified]),
  ]);
  if (payload.length > MAX_FORM_TEXT) return undefined;
  return { pageUrl, destination, method, target, payload, controls, uploads };
}

async function verifiedCapture(element: Element) {
  const before = capture(element);
  if (!before) return undefined;
  const hashes = await Promise.all(before.uploads.map(async ({ file }) => digest(await file.arrayBuffer())));
  const fingerprint = await digest(new TextEncoder().encode(JSON.stringify([before.payload, hashes])).buffer);
  const after = capture(element);
  if (!after || after.payload !== before.payload || after.controls.some((control, index) => control !== before.controls[index]) ||
      after.uploads.some(({ file }, index) => file !== before.uploads[index]?.file)) return undefined;
  return { ...after, fingerprint, hashes };
}

/** Opt-in top-frame evidence. Hidden controls are included in the hash only. */
export async function inspectNativeApplications(snapshot: PageSnapshot, resolve: (ref: string) => Element | undefined): Promise<NativeApplicationForm[]> {
  const resolved = new Map<string, Element>();
  for (const element of snapshot.elements.filter((item) => item.visible)) {
    const current = resolve(element.ref);
    if (current) resolved.set(element.ref, current);
  }
  const refs = new Map([...resolved].map(([ref, element]) => [element, ref]));
  const candidates = [...resolved].filter(([, element]) => nativeSubmit(element)?.form);
  if (candidates.length > 4) return [];
  const forms: NativeApplicationForm[] = [];
  for (const [ref, element] of candidates) {
    const captured = await verifiedCapture(element).catch(() => undefined);
    if (!captured || captured.pageUrl !== snapshot.url) continue;
    const { destination, method, pageUrl, fingerprint, target, controls, uploads, hashes } = captured;
    forms.push({
      ref, guard: { destination, method, pageUrl, fingerprint }, target,
      fields: controls.flatMap((control) => {
        const fieldRef = refs.get(control);
        if (!fieldRef || control.matches(':disabled') || control.tagName === 'BUTTON' || ['submit', 'reset', 'button', 'image'].includes(control.type)) return [];
        const files = uploads.flatMap(({ control: owner, file }, index) => owner === control ? [{ name: file.name, sha256: hashes[index]! }] : []);
        return [{ ref: fieldRef, required: 'required' in control && control.required, ...(control.tagName === 'INPUT' && control.type === 'radio' && { radioGroup: control.name }), ...(files.length > 0 && { files }) }];
      }),
    });
  }
  return forms;
}

/** Called after controller approvals, immediately before dispatching the native click. */
export async function applicationGuardCheck(element: Element, expected: ApplicationFormGuard): Promise<() => boolean> {
  const seen = await verifiedCapture(element).catch(() => undefined);
  if (!seen || seen.pageUrl !== expected.pageUrl || seen.destination !== expected.destination || seen.method !== expected.method ||
      seen.fingerprint !== expected.fingerprint) return () => false;
  return () => {
    const current = capture(element);
    return !!current && current.payload === seen.payload && current.controls.every((control, index) => seen.controls[index] === control) &&
      current.uploads.every(({ file }, index) => seen.uploads[index]?.file === file);
  };
}
