/**
 * Prepares one application form step at a time (#363).
 *
 * plan → owner review → fill → read back. A plan fills only fields it can
 * name, with facts and documents the owner approved, and leaves the rest to
 * the owner. Before every change the page is checked again: same approved
 * origin, employer and applicant. Nothing here can press the final button.
 */
import { AgentError, type ApplicationFormGuard, type NativeApplicationForm } from '../../shared/types/results';
import { fold } from '../locale';
import { employerKey, requisitionKey } from '../listing';
import { documentFor, factFor, isFinalSubmit, isNextStep, ownerOnly, validFieldValue, type DocumentKind, type FactKey, type FormField, type OwnerOnly } from './fields';

/** One answer the owner approved for applications. The profile itself belongs to #342. */
export interface ApprovedFact {
  id: string;
  key?: FactKey;
  questions?: string[];
  value: string;
  /** Other spellings of the same answer, for dropdowns ("Switzerland", "Schweiz"). */
  aliases?: string[];
  /** Where it comes from, shown in the review. */
  source: string;
  approved: boolean;
}

export interface ApprovedDocument {
  id: string;
  kind: DocumentKind;
  name: string;
  version: string;
  sha256: string;
  approved: boolean;
}

/** The job this application is for, as the owner selected it. */
export interface ApplicationTarget {
  employer: string;
  title: string;
  requisitionId?: string;
  /** Origins the owner approved for this job: the employer's site and its application system. */
  origins: readonly string[];
  /** The applicant's address. An account shown on the page must match it. */
  applicantEmail: string;
  /** `manual`: the site may not be automated. Nothing is read or changed there. */
  mode: 'assisted' | 'manual';
}

export interface FormPage {
  url: string;
  title: string;
  /** Visible text (untrusted), used to recognize the employer, account and notices. */
  text: string;
  fields: FormField[];
  buttons: { ref: string; name: string; href?: string }[];
  /** A browser read requires a complete native submission, unlike injected fixture ports. */
  nativeApplications?: NativeApplicationForm[];
  requireJobEvidence?: true;
  /** A human-verification challenge is showing. */
  challenge?: boolean;
}

export interface FormEffect {
  /** The page sent a form while the field was set. */
  submitted?: boolean;
}

/** What the workflow needs from a page. `browserForm` implements it over the existing browser actions. */
export interface FormPort {
  read(): Promise<FormPage>;
  readForSubmit?(): Promise<FormPage>;
  type(ref: string, text: string): Promise<FormEffect>;
  select(ref: string, option: string): Promise<FormEffect>;
  check(ref: string): Promise<FormEffect>;
  click(ref: string, guard?: ApplicationFormGuard): Promise<void>;
  /** Attaches an approved file and reports what the page now holds. Absent: the owner attaches it. */
  attach?(ref: string, doc: ApprovedDocument): Promise<{ name: string; sha256: string }>;
}

/** Ways applicant data can leave the browser before the final submission. */
export type TransmissionKind = 'autosave' | 'upload' | 'next_step';

export interface PlanEntry {
  field: string;
  label: string;
  section?: string;
  kind: FormField['kind'];
  required: boolean;
  action: 'fill' | 'attach' | 'keep' | 'owner';
  before: string;
  /** Proposed answer: field text, option label or file name. */
  after?: string;
  attachmentHash?: string;
  /** Fact or document it comes from. */
  sourceId?: string;
  source?: string;
  /** Why the owner has to answer. */
  reason?: string;
  topic?: OwnerOnly;
}

export interface StepPlan {
  id: string;
  origin: string;
  pageUrl: string;
  entries: PlanEntry[];
  /** What would leave the browser, and to where. Each kind needs its own authorization. */
  transmissions: { kind: TransmissionKind; origin: string; detail: string }[];
}

/** The owner's answer to one plan. A different plan needs a new one. */
export interface StepAuthorization {
  planId: string;
  allow: readonly TransmissionKind[];
}

export type StopReason = 'manual_only' | 'unapproved_origin' | 'wrong_employer' | 'wrong_job' | 'changed_applicant' | 'challenge' | 'not_authorized' | 'field_changed' | 'page_submitted' | 'attachment_mismatch' | 'value_not_kept' | 'no_next_step';

export interface StepResult {
  status: 'prepared' | 'stopped';
  stopped?: { reason: StopReason; detail: string };
  verified: string[];
  /** Fields only the owner can answer, required ones first. */
  owner: PlanEntry[];
  /** Fields that appeared while filling: a new plan to review. */
  next?: StepPlan;
}

const same = (a: string, b: string) => fold(a).replace(/\s+/g, ' ') === fold(b).replace(/\s+/g, ' ');
const phoneLike = (v: string) => /^\+?[\d\s().-]{7,}$/.test(v);
/** Pages reformat phone numbers; the digits must be the same. */
const kept = (shown: string, wanted: string) => shown.replace(/\r\n/g, '\n') === wanted.replace(/\r\n/g, '\n') || (phoneLike(wanted) && shown.replace(/\D/g, '') === wanted.replace(/\D/g, ''));
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu;
const ACCOUNT = /(?:signed in as|logged in as|angemeldet als|connecte en tant que|accesso effettuato come|مسجل الدخول باسم)[^\n]{0,80}/g;
/** Accounts explicitly identified by the page, excluding links and contact copy elsewhere. */
export function accountsOn(page: Pick<FormPage, 'text'>): string[] {
  return [...fold(page.text).matchAll(ACCOUNT)].flatMap((match) => match[0].match(EMAIL) ?? []);
}

const AUTOSAVE = /\b(?:auto-?saved?|saved automatically|draft saved|automatisch gespeichert|entwurf gespeichert|enregistre automatiquement|brouillon enregistre|salvat[oa] automaticamente|bozza salvata)\b|حفظ تلقا[ئي]ي|تم حفظ المسودة/;

const originOf = (url: string): string => {
  try {
    const address = new URL(url);
    return ['https:', 'http:'].includes(address.protocol) && !address.username && !address.password ? address.origin : '';
  } catch {
    return '';
  }
};

function includesWords(text: string, phrase: string | undefined): boolean {
  const words = (value: string) => fold(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return !!phrase && !!words(phrase) && ` ${words(text)} `.includes(` ${words(phrase)} `);
}

export function identifiesJob(page: Pick<FormPage, 'title' | 'text'>, target: Pick<ApplicationTarget, 'title' | 'requisitionId'>): boolean {
  const text = `${page.title}\n${page.text}`;
  if (!includesWords(text, target.title) && !includesWords(text, target.requisitionId)) return false;
  // "REQ 12" is one reference. In "REQ-12 80-100%" the number after it is not part of it.
  const labels = /(?:requisition(?:[ \t]+(?:id|number|no\.?))?|job (?:id|reference)|stellen(?:nummer|[- \t]*nr\.?)|numero de reference|الرقم المرجعي)[ \t]*[:#]?[ \t]*(\p{L}+[ \t]+\p{N}+(?:[-_][\p{L}\p{N}]+)*|[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*)/gu;
  const named = [...fold(text).matchAll(labels)].map((hit) => hit[1]!).filter((id) => /\p{N}/u.test(id));
  return !target.requisitionId || named.every((id) => requisitionKey(id) === requisitionKey(target.requisitionId));
}

/** Whether the page still belongs to this application. Undefined when it does. */
export function checkPage(page: FormPage, target: ApplicationTarget): { reason: StopReason; detail: string } | undefined {
  if (target.mode === 'manual') return { reason: 'manual_only', detail: 'This site is set to manual.' };
  const origin = originOf(page.url);
  if (!origin || !target.origins.includes(origin)) return { reason: 'unapproved_origin', detail: `The page is now on ${origin || 'an unreadable address'}, which you did not approve for this job.` };
  if (page.challenge) return { reason: 'challenge', detail: 'The site asks for a human check. Complete it yourself.' };
  const words = (s: string) => ` ${employerKey(s)} `;
  if (!employerKey(target.employer) || !words(`${page.title}\n${page.text}`).includes(words(target.employer))) return { reason: 'wrong_employer', detail: `The page does not name ${target.employer}.` };
  if (page.requireJobEvidence && !identifiesJob(page, target)) return { reason: 'wrong_job', detail: 'The current page does not confirm the selected role or requisition. Continue by hand.' };
  const accounts = accountsOn(page);
  if (accounts.some((a) => a !== fold(target.applicantEmail))) return { reason: 'changed_applicant', detail: 'The site is signed in with another account.' };
  return undefined;
}

function hash(s: string): string {
  let h = 0x811c9dc5;
  let g = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    g = Math.imul(g ^ s.charCodeAt(i), 0x5bd1e995);
  }
  return (h >>> 0).toString(16).padStart(8, '0') + (g >>> 0).toString(16).padStart(8, '0');
}

function planField(f: FormField, facts: readonly ApprovedFact[], docs: readonly ApprovedDocument[], twin: boolean, canAttach: boolean): PlanEntry {
  const base = { field: f.key, label: f.label, ...(f.section && { section: f.section }), kind: f.kind, required: f.required, before: f.sensitive ? '' : f.kind === 'radio' || f.kind === 'checkbox' ? (f.checked ? 'checked' : '') : f.value };
  const owner = (reason: string, topic?: OwnerOnly): PlanEntry => ({ ...base, action: 'owner', reason, ...(topic && { topic }) });
  const topic = ownerOnly(f);
  if (topic) return owner(TOPIC_TEXT[topic], topic);
  if (f.truncated) return owner('The current value could not be read in full.');
  if (twin) return owner('Another field has the same name and section.');
  if (f.kind === 'file') {
    const kind = documentFor(f);
    const hits = docs.filter((d) => d.kind === kind);
    if (!kind || !hits.length) return owner('No approved document for this field.');
    const usable = hits.filter((d) => d.approved);
    if (usable.length !== 1) return owner(usable.length ? 'Several approved documents fit. Choose one.' : 'This document version is not approved.');
    const [doc] = usable;
    const entry = { ...base, after: doc!.name, sourceId: doc!.id, source: `${doc!.name}, version ${doc!.version}` };
    return canAttach ? { ...entry, action: 'attach', attachmentHash: doc!.sha256 } : { ...entry, action: 'owner', reason: 'Attach this file yourself.' };
  }
  if (f.kind === 'checkbox') return owner('Checkboxes are yours to decide.');
  const hits = factFor(f, facts);
  const usable = hits.filter((x) => x.approved);
  if (!usable.length) return owner(hits.length ? 'Your answer to this is not approved yet.' : 'Nothing approved answers this.');
  if (new Set(usable.map((x) => fold(x.value))).size > 1) return owner('Several approved answers fit. Choose one.');
  const fact = usable[0]!;
  const from = { sourceId: fact.id, source: fact.source };
  const spellings = [fact.value, ...(fact.aliases ?? [])];
  if (f.kind === 'radio') {
    if (!spellings.some((v) => same(v, f.label))) return { ...base, action: 'keep' };
    return { ...base, ...from, after: 'checked', action: f.checked ? 'keep' : 'fill' };
  }
  const after = fact.value;
  if (f.kind === 'select') {
    const option = f.options?.filter((o) => spellings.some((v) => same(v, o))) ?? [];
    if (option.length !== 1) return owner(`No single option matches “${fact.value}”.`);
    const selected = option[0]!;
    if (same(f.value, selected)) return { ...base, ...from, after: selected, action: 'keep' };
    // The first option of a dropdown is a placeholder ("Please choose") unless it is an answer.
    return f.value && !same(f.value, f.options![0]!) ? { ...owner('Already holds another answer.'), ...from, after: selected } : { ...base, ...from, after: selected, action: 'fill' };
  }
  if (!validFieldValue(f, after)) return { ...owner(`The approved answer does not match the field's ${f.inputType} format.`), ...from, after };
  if (f.value && kept(f.value, after)) return { ...base, ...from, after, action: 'keep' };
  if (f.value) return { ...owner('Already holds another answer.'), ...from, after };
  return { ...base, ...from, after, action: 'fill' };
}

const TOPIC_TEXT: Record<OwnerOnly, string> = {
  eligibility: 'Work eligibility is yours to answer.',
  salary: 'Salary expectations are yours to answer.',
  legal: 'Legal statements are yours to make.',
  demographic: 'Personal characteristics are yours to share or not.',
  credentials: 'Passwords, identity and bank details are never filled in.',
  signature: 'Only you can sign.',
  third_party: 'This asks for someone else’s details.',
};

const fieldGroup = (field: FormField) => JSON.stringify([
  field.kind, fold(field.section ?? ''),
  fold(field.label).replace(/(?:\s*\*+|\s*\((?:required|pflichtfeld|obligatoire|obbligatorio)\))\s*$/, '').trim(),
]);

/** The proposed answer to every field of the current step, for the owner to review. Changes nothing. */
export function planStep(page: FormPage, target: ApplicationTarget, facts: readonly ApprovedFact[], docs: readonly ApprovedDocument[], canAttach = false): StepPlan {
  const problem = checkPage(page, target);
  if (problem) throw new AgentError('INVALID_STATE', problem.detail, false, { reason: problem.reason });
  const origin = originOf(page.url);
  const count = new Map<string, number>();
  for (const f of page.fields) {
    const group = fieldGroup(f);
    count.set(group, (count.get(group) ?? 0) + 1);
  }
  const entries = page.fields.map((f) => planField(f, facts, docs, count.get(fieldGroup(f))! > 1, canAttach));
  const files = entries.filter((e) => e.action === 'attach');
  const transmissions: StepPlan['transmissions'] = [
    ...(AUTOSAVE.test(fold(page.text)) ? [{ kind: 'autosave' as const, origin, detail: 'The page says it saves while you fill it in. Every answer is sent at once.' }] : []),
    ...(files.length ? [{ kind: 'upload' as const, origin, detail: `Attaching may upload at once: ${files.map((f) => f.source).join('; ')}` }] : []),
  ];
  return { id: hash(JSON.stringify([target.employer, target.title, target.requisitionId, target.applicantEmail, page.url, entries, transmissions])), origin, pageUrl: page.url, entries, transmissions };
}

/** The same plan without fields the owner leaves out: a different plan, so it needs its own approval. */
export function withoutFields(plan: StepPlan, fields: ReadonlySet<string>): StepPlan {
  const entries = plan.entries.map((e): PlanEntry => {
    if (!fields.has(e.field) || (e.action !== 'fill' && e.action !== 'attach')) return e;
    const { after: _after, sourceId: _id, source: _source, attachmentHash: _hash, ...rest } = e;
    return { ...rest, action: 'owner', reason: 'You left this out.' };
  });
  return { ...plan, id: hash(JSON.stringify([plan.id, entries])), entries };
}

const pick = (page: FormPage, key: string) => page.fields.find((f) => f.key === key);

function holds(f: FormField, e: PlanEntry): boolean {
  if (f.kind === 'radio') return f.checked === true;
  if (f.kind === 'select') return same(f.value, e.after!);
  return kept(f.value, e.after!);
}

/**
 * Carries out one reviewed plan and reads every value back. Stops at the first
 * surprise; values already set stay on the page for the owner to see.
 */
export async function fillStep(port: FormPort, target: ApplicationTarget, facts: readonly ApprovedFact[], docs: readonly ApprovedDocument[], plan: StepPlan, auth: StepAuthorization): Promise<StepResult> {
  const owner = plan.entries.filter((e) => e.action === 'owner').sort((a, b) => Number(b.required) - Number(a.required));
  const verified: string[] = [];
  const stopped = (reason: StopReason, detail: string): StepResult => ({ status: 'stopped', stopped: { reason, detail }, verified, owner });
  if (target.mode === 'manual') return stopped('manual_only', 'This site is set to manual.');
  if (auth.planId !== plan.id) return stopped('not_authorized', 'The plan changed since you reviewed it.');
  const denied = plan.transmissions.find((t) => !auth.allow.includes(t.kind));
  if (denied) return stopped('not_authorized', denied.detail);

  let page = await port.read();
  for (const e of plan.entries.filter((x) => x.action === 'fill' || x.action === 'attach')) {
    for (let attempt = 0; ; attempt++) {
      const problem = checkPage(page, target);
      if (problem) return stopped(problem.reason, problem.detail);
      if (originOf(page.url) !== plan.origin) return stopped('unapproved_origin', 'The form moved to another site. Review it again.');
      if (page.url !== plan.pageUrl) return stopped('field_changed', 'The form moved to another page. Review it again.');
      // An autosave notice that appears later was not part of the review.
      if (!auth.allow.includes('autosave') && AUTOSAVE.test(fold(page.text))) return stopped('not_authorized', 'The page now says it saves while you fill it in.');
      const f = pick(page, e.field);
      if (!f || f.kind !== e.kind) return stopped('field_changed', `“${e.label}” is no longer on the page.`);
      const group = fieldGroup(f);
      const twin = page.fields.some((other) => other !== f && fieldGroup(other) === group);
      const current = planField(f, facts, docs, twin, !!port.attach);
      if (current.action === 'owner' || current.sourceId !== e.sourceId || current.after !== e.after ||
          current.attachmentHash !== e.attachmentHash) {
        return stopped('field_changed', `The field or approved answer for “${e.label}” changed. Read the form again.`);
      }
      if (e.kind !== 'file' && (f.kind === 'radio' ? f.checked : f.value !== e.before && holds(f, e))) break;
      if (f.kind !== 'radio' && f.value !== e.before) return stopped('field_changed', `“${e.label}” changed since the review.`);
      try {
        if (e.action === 'attach') {
          const doc = docs.find((d) => d.id === e.sourceId && d.approved);
          if (!doc || !port.attach) return stopped('attachment_mismatch', `“${e.after}” is not available.`);
          const shown = await port.attach(f.ref, doc);
          if (shown.name !== doc.name || shown.sha256 !== doc.sha256) return stopped('attachment_mismatch', `The page holds “${shown.name}”, which is not the approved version of “${doc.name}”.`);
        } else {
          const effect = f.kind === 'select' ? await port.select(f.ref, e.after!) : f.kind === 'radio' ? await port.check(f.ref) : await port.type(f.ref, e.after!);
          if (effect.submitted) return stopped('page_submitted', 'The page sent the form by itself. Check with the employer before going on.');
        }
      } catch (err) {
        // The element was replaced before anything happened: find it again, once.
        if (!(err instanceof AgentError) || err.code !== 'STALE_REF' || attempt > 0) throw err;
        page = await port.read();
        continue;
      }
      break;
    }
    page = await port.read();
    const problem = checkPage(page, target);
    if (problem) return stopped(problem.reason, problem.detail);
    if (page.url !== plan.pageUrl) return stopped('field_changed', 'The form moved to another page. Review it again.');
    const now = pick(page, e.field);
    if (e.kind === 'file' ? !(now && now.value.split(/[\\/]/).pop() === e.after) : !(now && holds(now, e))) {
      return stopped(e.kind === 'file' ? 'attachment_mismatch' : 'value_not_kept', `The page does not show the answer for “${e.label}”.`);
    }
    verified.push(e.field);
  }
  // A later field may have reset an earlier one.
  for (const e of plan.entries.filter((x) => verified.includes(x.field) && x.kind !== 'file')) {
    const now = pick(page, e.field);
    if (!now || !holds(now, e)) return stopped('value_not_kept', `The page changed the answer for “${e.label}”.`);
  }
  const known = new Set(plan.entries.map((e) => e.field));
  const added = page.fields.some((f) => !known.has(f.key));
  return { status: 'prepared', verified, owner, ...(added && { next: planStep(page, target, facts, docs, !!port.attach) }) };
}

/**
 * Presses "Next" on a multi-step form, only when the owner allowed it: the
 * step is usually sent. Refuses a button that also submits.
 */
export async function goToNextStep(port: FormPort, target: ApplicationTarget, allow: readonly TransmissionKind[]): Promise<{ page?: FormPage; stopped?: { reason: StopReason; detail: string } }> {
  const page = await port.read();
  const problem = checkPage(page, target);
  if (problem) return { stopped: problem };
  if (!allow.includes('next_step')) return { stopped: { reason: 'not_authorized', detail: `Going to the next step sends this step to ${originOf(page.url)}.` } };
  const buttons = page.buttons.filter((b) => isNextStep(b.name) && !isFinalSubmit(b.name));
  if (buttons.length !== 1) return { stopped: { reason: 'no_next_step', detail: 'No single “Next” button. Continue yourself.' } };
  const [next] = buttons;
  if (next!.href && !target.origins.includes(originOf(new URL(next!.href, page.url).href))) return { stopped: { reason: 'unapproved_origin', detail: `The next step is on ${originOf(new URL(next!.href, page.url).href)}, which you did not approve for this job.` } };
  await port.click(next!.ref);
  const after = await port.read();
  const moved = checkPage(after, target);
  return moved ? { page: after, stopped: moved } : { page: after };
}

/** The approved answers to copy by hand, for a site that may not be automated. Reads no page. */
export function manualHandoff(facts: readonly ApprovedFact[], docs: readonly ApprovedDocument[]): { label: string; value: string; source: string }[] {
  return [
    ...facts.filter((f) => f.approved).map((f) => ({ label: f.questions?.[0] ?? (f.key ?? 'answer').replace(/_/g, ' '), value: f.value, source: f.source })),
    ...docs.filter((d) => d.approved).map((d) => ({ label: d.kind.replace(/_/g, ' '), value: d.name, source: `version ${d.version}` })),
  ];
}
