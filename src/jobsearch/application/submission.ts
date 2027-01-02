/**
 * Submits one approved application, at most once (#364).
 *
 * The approval covers one exact payload, read from the page itself. The intent
 * is stored before the button is pressed. What cannot be proven afterwards is
 * `uncertain`: it is checked by reading and never sent again.
 */
import { AgentError, type ApplicationFormGuard, type ErrorCode } from '../../shared/types/results';
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import { fold } from '../locale';
import { employerKey, requisitionKey } from '../listing';
import { accountsOn, checkPage, identifiesJob, type ApplicationTarget, type ApprovedDocument, type FormPage, type FormPort } from './draft';
import { isFinalSubmit, keyForLabel, ownerOnly, validFieldValue } from './fields';

/** Everything the owner sees before approving, and everything the approval is bound to. */
export interface ApplicationPayload {
  jobKeys: string[];
  employer: string;
  title: string;
  requisitionId?: string;
  /** The native destination and form state reviewed by the owner. */
  destination: string;
  guard?: ApplicationFormGuard;
  applicantEmail: string;
  /** Last day the listing accepts applications, when known. */
  deadline?: string;
  answers: { label: string; section?: string; value: string }[];
  documents: { field: string; name: string; id: string; version: string; sha256: string }[];
  declarations: { label: string; section?: string; checked: boolean }[];
}

export interface PayloadReview {
  payload: ApplicationPayload;
  fingerprint: string;
  /** Reasons this cannot be sent yet. */
  problems: string[];
}

export interface SubmissionApproval {
  id: string;
  fingerprint: string;
  approvedAt: number;
  /** Earlier applications the owner looked at and says are for another job. */
  notDuplicates?: string[];
}

export interface JobContext {
  target: ApplicationTarget;
  jobKeys: readonly string[];
  documents: readonly ApprovedDocument[];
  deadline?: string;
}

export async function sha256(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Reads the payload from the page as it is now, the owner's own entries included. Sends nothing. */
export async function reviewPayload(page: FormPage, ctx: JobContext): Promise<PayloadReview> {
  const { target } = ctx;
  const problems: string[] = [];
  const buttons = finalButtons(page);
  const native = page.nativeApplications?.find((form) => form.ref === buttons[0]?.ref);
  if (page.nativeApplications) {
    if (!native) problems.push('A native submission destination could not be verified. Send this application yourself if appropriate.');
    else {
      const expected = new URL(native.guard.pageUrl);
      const destination = new URL(native.guard.destination);
      if (expected.href !== page.url || destination.origin !== expected.origin || !target.origins.includes(destination.origin) ||
          destination.username || destination.password || !['https:', 'http:'].includes(destination.protocol) ||
          native.guard.method !== 'post' || (native.target && native.target.toLowerCase() !== '_self')) {
        problems.push('This form sends to another site or window, or lacks a private POST submission. Review it and complete it yourself.');
      }
    }
  }
  const at = (f: { label: string; section?: string }) => ({ label: f.label, ...(f.section && { section: f.section }) });
  const payload: ApplicationPayload = {
    jobKeys: [...ctx.jobKeys].sort(), employer: target.employer, title: target.title, ...(target.requisitionId && { requisitionId: target.requisitionId }),
    destination: native?.guard.destination ?? page.url, ...(native && { guard: native.guard }), applicantEmail: target.applicantEmail, ...(ctx.deadline && { deadline: ctx.deadline }),
    answers: [], documents: [], declarations: [],
  };
  const refs = new Set(native?.fields.map((f) => f.ref));
  const fields = native ? page.fields.filter((f) => refs.has(f.ref)) : page.fields;
  if (native && fields.length !== refs.size) problems.push('Some controls in the native form could not be reviewed. Complete the submission yourself.');
  const groups = new Set(fields.filter((f) => f.kind === 'radio' && f.checked && f.radioGroup).map((f) => f.radioGroup));
  for (const f of fields) {
    if (f.truncated || (!f.label && (f.value || f.checked))) problems.push('A field could not be identified or read in full. Review and submit manually.');
    if (f.kind === 'radio' && f.required && f.radioGroup && !groups.has(f.radioGroup)) problems.push(`Choose a required answer under “${f.section ?? f.label}”.`);
    if (f.sensitive) problems.push(`The page asks for “${f.label || 'a password'}”. Sign in or complete that step yourself first.`);
    else if (f.kind === 'checkbox') payload.declarations.push({ ...at(f), checked: f.checked === true });
    else if (f.kind === 'radio') {
      if (f.checked) payload.answers.push({ label: f.section ?? '', value: f.label });
    } else if (f.kind === 'file') {
      const name = f.value.split(/[\\/]/).pop() ?? '';
      const uploaded = f.files ?? [];
      const exactFile = uploaded.length === 1 && uploaded[0]!.name === name ? uploaded[0] : undefined;
      const docs = ctx.documents.filter((d) => d.approved && d.name === name && (!native || d.sha256 === exactFile?.sha256));
      if (docs.length === 1) payload.documents.push({ field: f.label, name, id: docs[0]!.id, version: docs[0]!.version, sha256: docs[0]!.sha256 });
      else if (name) problems.push(docs.length ? `Several approved versions are named “${name}”.` :
        native ? `The attached “${name}” does not match one approved file version.` : `“${name}” is not an approved document.`);
    } else {
      if (f.value && !validFieldValue(f, f.value)) problems.push(`The value for “${f.label}” does not match the field's ${f.inputType} format.`);
      if (target.applicantEmail && f.value && keyForLabel(f.label) === 'email' && !ownerOnly(f) &&
          fold(f.value.trim()) !== fold(target.applicantEmail)) problems.push('The form’s applicant email differs from the approved applicant.');
      payload.answers.push({ ...at(f), value: f.value });
    }
    if (f.required && (f.kind === 'checkbox' ? !f.checked : f.kind !== 'radio' && !f.sensitive && !f.value)) problems.push(`“${f.label}” is required and empty.`);
  }
  if (!ctx.jobKeys.length) problems.push('The job has no identity to protect against a second application.');
  if (buttons.length !== 1) problems.push('There is no single submit button on this page.');
  return { payload, fingerprint: await sha256(JSON.stringify(payload)), problems };
}

const finalButtons = (page: FormPage) => page.buttons.filter((b) => isFinalSubmit(b.name) && !b.href);

export type ApplicationStatus = 'draft' | 'awaiting_approval' | 'submitting' | 'submitted' | 'confirmed' | 'uncertain' | 'rejected' | 'withdrawn';

export interface ApplicationRecord {
  id: string;
  jobKeys: string[];
  employer: string;
  title: string;
  requisitionId?: string;
  /** Origins on which a receipt may be looked for. */
  origins: string[];
  status: ApplicationStatus;
  /** Reference the employer gave, when a receipt shows one. */
  reference?: string;
  /** Document versions sent. The answers themselves are not kept. */
  documents?: { name: string; version: string }[];
  fingerprint?: string;
  usedApprovals: string[];
  /** Hashes of acknowledgements already shown before the approved click. */
  receiptBaseline?: string[];
  applicantHash?: string;
  history: { status: ApplicationStatus; at: number; evidence: string }[];
}

/** States in which the employer may already have an application. */
const SENT: readonly ApplicationStatus[] = ['submitting', 'submitted', 'confirmed', 'uncertain', 'rejected', 'withdrawn'];
const KEY = 'jobApplications';
const MAX_RECORDS = 5_000;

export type OwnerDecision = 'submitted' | 'not_sent' | 'confirmed' | 'rejected' | 'withdrawn';

export type RefusalCode = 'duplicate' | 'possible_duplicate' | 'approval_used' | 'not_ready';
const refuse = (code: RefusalCode, message: string): never => {
  throw new AgentError('INVALID_STATE', message, false, { reason: code });
};

export interface ApplicationDispatch {
  run<T>(id: string, fn: () => Promise<T>): Promise<T>;
  active(id: string): Promise<boolean>;
}

/** Local record of applications (chrome.storage.local). Updates run one after another. */
export class ApplicationLedger {
  private queue: Promise<unknown> = Promise.resolve();
  private recovered = false;

  constructor(private readonly area: KeyValueArea, private readonly now: () => number = Date.now, private readonly newId: () => string = () => crypto.randomUUID(),
    /** Runs one update at a time across windows; within one ledger the queue does. */
    private readonly exclusive: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
    private readonly dispatch?: ApplicationDispatch) {}

  private async load(): Promise<ApplicationRecord[]> {
    const raw = (await this.area.get(KEY))[KEY] as { version?: number; records?: ApplicationRecord[] } | undefined;
    if (raw && raw.version !== 1) throw new AgentError('INVALID_STATE', 'The application records were written by another version. Nothing is sent.', false);
    const records = structuredClone(raw?.records ?? []);
    for (const r of records) {
      if (r.status !== 'submitting') continue;
      const active = this.dispatch ? await this.dispatch.active(r.id) : this.recovered;
      if (!active) this.set(r, 'uncertain', 'The browser stopped before the result was read.');
    }
    return records;
  }

  private update<T>(fn: (records: ApplicationRecord[]) => T): Promise<T> {
    const run = this.queue.then(() => this.exclusive(async () => {
      const records = await this.load();
      const out = fn(records);
      await this.area.set({ [KEY]: { version: 1, records } });
      this.recovered = true;
      return structuredClone(out);
    }));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private set(r: ApplicationRecord, status: ApplicationStatus, evidence: string): void {
    r.status = status;
    r.history.push({ status, at: this.now(), evidence });
  }

  private find(records: ApplicationRecord[], id: string): ApplicationRecord {
    return records.find((r) => r.id === id) ?? refuse('not_ready', 'Application not found.');
  }

  list(): Promise<ApplicationRecord[]> {
    return this.update((records) => records);
  }

  /** For the shortlist: jobs the owner applied to, or may have. */
  async appliedKeys(): Promise<string[]> {
    return [...new Set((await this.list()).filter((r) => SENT.includes(r.status)).flatMap((r) => r.jobKeys))];
  }

  /** Opens a draft, or returns the one that exists for the same job. */
  open(job: { jobKeys: readonly string[]; target: ApplicationTarget }): Promise<ApplicationRecord> {
    return this.update((records) => {
      const existing = records.find((r) => r.jobKeys.some((k) => job.jobKeys.includes(k)));
      if (existing) {
        if (SENT.includes(existing.status)) refuse('duplicate', `You already have an application for this job (${existing.status}).`);
        existing.jobKeys = [...new Set([...existing.jobKeys, ...job.jobKeys])].sort();
        // Only sites the owner confirmed this time: a receipt is looked for there.
        existing.origins = [...job.target.origins];
        return existing;
      }
      if (records.length >= MAX_RECORDS) refuse('not_ready', 'Too many application records. Export and remove old ones.');
      const { employer, title, requisitionId, origins } = job.target;
      const r: ApplicationRecord = { id: this.newId(), jobKeys: [...job.jobKeys].sort(), employer, title, ...(requisitionId && { requisitionId }), origins: [...origins], status: 'draft', usedApprovals: [], history: [] };
      this.set(r, 'draft', 'Draft opened.');
      records.push(r);
      return r;
    });
  }

  /** The exact payload is on screen for the owner. */
  awaitApproval(id: string, review: PayloadReview): Promise<ApplicationRecord> {
    return this.update((records) => {
      const r = this.find(records, id);
      if (r.status !== 'draft' && r.status !== 'awaiting_approval') refuse('not_ready', `This application is ${r.status}.`);
      if (review.problems.length) refuse('not_ready', review.problems[0]!);
      r.fingerprint = review.fingerprint;
      this.set(r, 'awaiting_approval', 'Shown for approval.');
      return r;
    });
  }

  /** Other applications to the same employer for a job with the same title. */
  private similar(records: readonly ApplicationRecord[], r: ApplicationRecord): ApplicationRecord[] {
    return records.filter((x) => x.id !== r.id && SENT.includes(x.status) && employerKey(x.employer) === employerKey(r.employer) && fold(x.title) === fold(r.title)
      && !(x.requisitionId && r.requisitionId && requisitionKey(x.requisitionId) !== requisitionKey(r.requisitionId)));
  }

  /** Earlier applications the owner must tell apart from this one before it is sent. */
  similarTo(id: string): Promise<ApplicationRecord[]> {
    return this.update((records) => this.similar(records, this.find(records, id)));
  }

  withDispatch<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return this.dispatch ? this.dispatch.run(id, fn) : fn();
  }

  /** Stores the intent to submit. Only one caller can get past this for a job. */
  begin(id: string, review: PayloadReview, approval: SubmissionApproval, evidence?: { receiptBaseline: string[]; applicantHash?: string }): Promise<ApplicationRecord> {
    return this.update((records) => {
      const r = this.find(records, id);
      if (SENT.includes(r.status)) refuse('duplicate', `This application is ${r.status}. It is not sent again.`);
      if (r.status !== 'awaiting_approval' || r.fingerprint !== review.fingerprint || approval.fingerprint !== review.fingerprint) refuse('not_ready', 'The application changed since you approved it. Review it again.');
      const { payload } = review;
      if (employerKey(r.employer) !== employerKey(payload.employer) || !payload.jobKeys.some((key) => r.jobKeys.includes(key)) ||
          (r.requisitionId && payload.requisitionId && requisitionKey(r.requisitionId) !== requisitionKey(payload.requisitionId)) ||
          !r.origins.includes(new URL(payload.destination).origin)) {
        refuse('not_ready', 'The application record does not match the approved job or destination.');
      }
      if (review.problems.length) refuse('not_ready', review.problems[0]!);
      if (review.payload.guard && (!Number.isFinite(approval.approvedAt) || approval.approvedAt > this.now() || this.now() - approval.approvedAt > 300_000)) {
        refuse('not_ready', 'The submission approval expired. Review it again.');
      }
      if (r.usedApprovals.includes(approval.id)) refuse('approval_used', 'This approval was already used.');
      const keys = new Set([...r.jobKeys, ...review.payload.jobKeys]);
      if (records.some((x) => x.id !== r.id && SENT.includes(x.status) && x.jobKeys.some((k) => keys.has(k)))) refuse('duplicate', 'You already applied to this job through another board.');
      if (this.similar(records, r).some((x) => !approval.notDuplicates?.includes(x.id))) refuse('possible_duplicate', `You already applied to ${r.employer} for “${r.title}”. Confirm that this is another job.`);
      r.jobKeys = [...keys].sort();
      r.usedApprovals.push(approval.id);
      if (evidence) {
        r.receiptBaseline = evidence.receiptBaseline;
        if (evidence.applicantHash) r.applicantHash = evidence.applicantHash;
        else delete r.applicantHash;
      }
      r.documents = review.payload.documents.map(({ name, version }) => ({ name, version }));
      this.set(r, 'submitting', 'Approved by you. Sending.');
      return r;
    });
  }

  /** Records what a read of the employer's page proved. */
  settle(id: string, receipt: Receipt): Promise<ApplicationRecord> {
    return this.update((records) => {
      const r = this.find(records, id);
      if (!['submitting', 'uncertain', 'submitted'].includes(r.status)) refuse('not_ready', `This application is ${r.status}.`);
      // A weaker reading never takes back an earlier acknowledgement.
      const status = r.status === 'submitted' && receipt.status === 'uncertain' ? 'submitted' : receipt.status;
      if (receipt.reference && status === 'confirmed') r.reference = receipt.reference;
      this.set(r, status, receipt.evidence);
      return r;
    });
  }

  /** The submission stopped before the click. Another try needs a new review and approval. */
  notSent(id: string, evidence: string): Promise<ApplicationRecord> {
    return this.update((records) => {
      const r = this.find(records, id);
      // Another window that opened meanwhile takes a running submission for an interrupted one.
      if (r.status !== 'submitting' && r.status !== 'uncertain') refuse('not_ready', `This application is ${r.status}.`);
      delete r.fingerprint;
      this.set(r, 'draft', evidence);
      return r;
    });
  }

  /**
   * The owner's own knowledge. `submitted`: they pressed Submit themselves. `not_sent` reopens an uncertain application as a
   * draft, which needs a new review and a new approval.
   */
  ownerDecision(id: string, decision: OwnerDecision, evidence: string): Promise<ApplicationRecord> {
    return this.update((records) => {
      const r = this.find(records, id);
      if (!evidence.trim()) refuse('not_ready', 'Say how you know.');
      const from: ApplicationStatus[] = decision === 'not_sent' ? ['uncertain'] : decision === 'submitted' ? ['draft', 'awaiting_approval'] : ['uncertain', 'submitted', 'confirmed'];
      if (!from.includes(r.status)) refuse('not_ready', `This application is ${r.status}.`);
      if (decision === 'not_sent') delete r.fingerprint;
      this.set(r, decision === 'not_sent' ? 'draft' : decision, `You: ${evidence.trim().slice(0, 300)}`);
      return r;
    });
  }

  /** Forgets one application, and with it the protection against applying twice. */
  remove(id: string): Promise<void> {
    return this.update((records) => {
      const r = this.find(records, id);
      if (r.status === 'submitting') refuse('not_ready', 'This application is being sent.');
      records.splice(records.indexOf(r), 1);
    });
  }

  /** For a private Sheet: only the applications the owner chose, in the order of `EXPORT_HEADERS`; no answers. */
  async exportEntries(ids: readonly string[]): Promise<ExportRow[]> {
    const day = (at: number | undefined) => (at === undefined ? '' : new Date(at).toISOString().slice(0, 10));
    return (await this.list()).filter((r) => ids.includes(r.id)).map((r) => ({
      id: r.id,
      cells: [r.employer, r.title, r.requisitionId ?? '', r.status.replace(/_/g, ' '), day(sentAt(r)), day(r.history[r.history.length - 1]?.at), r.reference ?? ''],
    }));
  }
}

/** The first entry after the last draft state: sent from here or by the owner, the last time it was. */
function sentAt(r: ApplicationRecord): number | undefined {
  const drafts = r.history.map((h) => h.status === 'draft' || h.status === 'awaiting_approval');
  return r.history[drafts.lastIndexOf(true) + 1]?.at;
}

export const EXPORT_HEADERS = ['Employer', 'Role', 'Requisition', 'Status', 'Sent on', 'Updated on', 'Reference'] as const;
export interface ExportRow {
  id: string;
  cells: string[];
}

export interface Receipt {
  /** `confirmed` names this job. `submitted` thanks for an application without saying which. */
  status: 'confirmed' | 'submitted' | 'uncertain';
  evidence: string;
  reference?: string;
}

const RECEIVED = [
  /\b(?:thank you for (?:applying|your application)|(?:your )?application\b[^.\n]{0,120}?\b(?:has been|was|is) (?:successfully )?(?:received|submitted|sent)|we(?: have|'ve)? received your application|application (?:received|submitted))\b/,
  /\b(?:(?:vielen dank|danke) fur (?:ihre|deine) bewerbung|bewerbung\b[^.\n]{0,120}?\b(?:ist |wurde )(?:erfolgreich )?(?:eingegangen|ubermittelt|gesendet|erhalten)|haben (?:ihre|deine) bewerbung erhalten)\b/,
  /\b(?:merci (?:pour|de) votre candidature|candidature\b[^.\n]{0,120}?\b(?:a (?:bien )?ete |est (?:bien )?)(?:envoyee|recue|transmise|enregistree)|avons bien recu votre candidature)\b/,
  /\b(?:grazie per (?:la tua|la sua|esserti) candidat\w*|candidatura\b[^.\n]{0,120}?\b(?:e stata )(?:correttamente )?(?:inviata|ricevuta|registrata)|abbiamo ricevuto la (?:tua|sua) candidatura)\b/,
  /تم (?:استلام|ارسال|تقديم) (?:طلبك|طلب)|شكرا لتقديم/,
];
/** The sentence speaks about later, about a condition, or about failure. */
const NOT_YET = /\b(?:not|n't|never|once|when|if|after|until|before|unless|will|could|cannot|error|failed|nicht|sobald|wenn|nachdem|bevor|bis|wird|werden|fehler|pas|lorsque|quand|si|apres|avant|sera|erreur|non|quando|se|dopo|prima|verra|errore)\b|(?:^|\s)(?:لم|عند|بعد|اذا|قبل|سيتم)(?:\s|$)/;
const REFERENCE = /\b(?:(?:application|confirmation|candidature|reference|referenz|bewerbungs?|riferimento)[\s-]*(?:id|number|no|nummer|nr|numero|code)?|reference|referenz|riferimento)\s*[.:#°]*\s*([a-z0-9][a-z0-9-]{3,30})/g;

const RECEIPT_FAILURE = /\b(?:application|bewerbung|candidature|candidatura)\b[^.\n]{0,80}(?:\b(?:not received|not submitted|not sent|failed|incomplete|nicht gesendet|fehlgeschlagen|non envoyee|non recue|non inviata)\b)|(?:لم يتم ارسال|تعذر ارسال|فشل تقديم)/u;
const RECEIPT_ROLE = [
  /\bapplication (?:for|to) (?:(?:the )?(?:position|role|job) (?:of )?)?(.+?) (?:at|with|has been|was|is)\b/u,
  /\bbewerbung (?:als|fur(?: die stelle)?) (.+?) (?:bei|ist|wurde)\b/u,
  /\bcandidature (?:au poste de|pour) (.+?) (?:chez|a (?:bien )?ete|est (?:bien )?)\b/u,
  /\bcandidatura per (.+?) (?:presso|e stata)\b/u,
  /(?:تم (?:استلام|ارسال|تقديم) طلبك|شكرا لتقديم الطلب)\s+لوظيفة\s+(.+?)\s+لدى(?:\s|$)/u,
];
const RECEIPT_EMPLOYER = [
  /\bapplication\b.+?\b(?:at|with) (.+?) (?:has been|was|is)\b/u,
  /\bbewerbung\b.+?\bbei (.+?) (?:ist|wurde)\b/u,
  /\bcandidature\b.+?\bchez (.+?) (?:a (?:bien )?ete|est (?:bien )?)\b/u,
  /\bcandidatura\b.+?\bpresso (.+?) (?:e stata)\b/u,
  /(?:تم (?:استلام|ارسال|تقديم) طلبك|شكرا لتقديم الطلب).*?لدى\s+([^.!?\n]+)/u,
];
/** A short line that shows an application which was not sent: the page is a list, and its acknowledgement may belong to another entry. */
const UNFINISHED = /\b(?:draft|in progress|incomplete|not (?:finished|completed|submitted)|(?:continue|resume|finish) (?:your )?application|saved jobs?|entwurf|nicht abgeschlossen|unvollstandig|bewerbung fortsetzen|brouillon|non terminee|continuer la candidature|bozza|non completata|continua la candidatura)\b|مسودة|غير مكتمل/;
const MAX_STATUS_LINE = 80;
const receiptLine = (text: string) => fold(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const sentences = (page: FormPage) => `${page.title}\n${page.text}`.split(/\n|(?<=[.!?])\s+/).map((text) => text.trim());

/** "Example Robotics in Zurich" is the employer with its place. */
const sameEmployer = (named: string, employer: string) => {
  const [a, b] = [employerKey(named), employerKey(employer)];
  return a === b || (!!b && [' in ', ' a '].some((place) => a.startsWith(`${b}${place}`)));
};

function receivedSentences(page: FormPage): string[] {
  return sentences(page).filter((s) => {
    const flat = fold(s);
    return RECEIVED.some((re) => re.test(flat)) && !NOT_YET.test(flat);
  });
}

/**
 * What a page proves about one application. `before` is the form page as it was
 * before Submit: a sentence that already stood there proves nothing.
 */
export function readReceipt(page: FormPage, record: Pick<ApplicationRecord, 'employer' | 'title' | 'requisitionId' | 'origins'>, before?: FormPage): Receipt {
  const old = new Set(before ? receivedSentences(before).map(receiptLine) : []);
  return readFreshReceipt(page, record, old);
}

function readFreshReceipt(page: FormPage, record: Pick<ApplicationRecord, 'employer' | 'title' | 'requisitionId' | 'origins'>, old: ReadonlySet<string>): Receipt {
  const uncertain = (evidence: string): Receipt => ({ status: 'uncertain', evidence });
  let origin = '';
  try {
    const url = new URL(page.url);
    if (!url.username && !url.password) origin = url.origin;
  } catch { /* unreadable address */ }
  if (!record.origins.includes(origin)) return uncertain('The page is on a site you did not approve for this job.');
  if (page.challenge) return uncertain('The site asks for a human check.');
  if (finalButtons(page).length) return uncertain('The form is still open. It may or may not have been received.');
  if (RECEIPT_FAILURE.test(fold(page.text))) return uncertain('The page reports a failure or an incomplete application.');
  const acknowledgements = receivedSentences(page);
  const found = acknowledgements.filter((s) => !old.has(receiptLine(s)));
  if (!found.length) return uncertain('The page does not say that the application was received.');
  let named = false;
  for (const sentence of found) {
    const text = fold(sentence);
    const role = RECEIPT_ROLE.map((pattern) => pattern.exec(text)?.[1]).find(Boolean);
    if (role && receiptLine(role) !== receiptLine(record.title) && requisitionKey(role) !== requisitionKey(record.requisitionId)) {
      return uncertain('The acknowledgement names a different role.');
    }
    named ||= !!role || identifiesJob({ title: '', text: sentence }, record);
    const employer = RECEIPT_EMPLOYER.map((pattern) => pattern.exec(text)?.[1]).find(Boolean);
    if (employer && !sameEmployer(employer, record.employer)) return uncertain('The acknowledgement names a different employer.');
  }
  if (!named && sentences(page).some((line) => line.length <= MAX_STATUS_LINE && UNFINISHED.test(fold(line)))) {
    return uncertain('The page also lists an unfinished application, and the acknowledgement does not say which job it is for.');
  }
  // When old receipts are still present, nearby titles and references may
  // belong to them. Only fresh receipt sentences can identify the new job.
  const context = acknowledgements.length === found.length ? sentences(page).join('\n') : found.join('\n');
  const text = ` ${employerKey(context)} `;
  const names = (s: string | undefined) => !!s && !!employerKey(s) && text.includes(` ${employerKey(s)} `);
  const quote = found[0]!.slice(0, 160);
  if (!names(record.employer) || !identifiesJob({ title: '', text: context }, record)) return { status: 'submitted', evidence: `“${quote}”, without naming this job.` };
  const refs = new Set([...fold(context).matchAll(REFERENCE)].map((m) => m[1]!)
    .filter((r) => /\d/.test(r) && requisitionKey(r) !== requisitionKey(record.requisitionId)));
  if (refs.size > 1) return uncertain('The page shows several different application references.');
  const reference = [...refs][0]?.toUpperCase();
  return { status: 'confirmed', evidence: `“${quote}”`, ...(reference && { reference }) };
}

export interface SubmitDeps {
  ledger: ApplicationLedger;
  port: Pick<FormPort, 'read' | 'readForSubmit' | 'click'>;
  /** `YYYY-MM-DD` in the owner's time zone. */
  today: string;
  /** Pause between reads of the result page. */
  wait: () => Promise<void>;
  /** Reads of the result page (default 5). Reads only, never another click. */
  reads?: number;
}

export type SubmitResult = { outcome: 'paused'; reason: string } | { outcome: 'settled'; record: ApplicationRecord };

/** The browser layer refuses with these before it touches the page. */
const NOT_CLICKED: readonly ErrorCode[] = ['APPROVAL_REJECTED', 'APPROVAL_STALE', 'POLICY_BLOCKED', 'PERMISSION_REQUIRED', 'RESTRICTED_PAGE', 'STALE_REF'];

/** Presses Submit once for exactly the approved payload, then looks for proof. */
export async function submitApproved(id: string, ctx: JobContext, approval: SubmissionApproval, d: SubmitDeps): Promise<SubmitResult> {
  return d.ledger.withDispatch(id, () => send(id, ctx, approval, d));
}

async function send(id: string, ctx: JobContext, approval: SubmissionApproval, d: SubmitDeps): Promise<SubmitResult> {
  const paused = (reason: string): SubmitResult => ({ outcome: 'paused', reason });
  if (ctx.target.mode === 'manual') return paused('This site is set to manual. Submit it yourself, then record the result.');
  if (ctx.deadline && ctx.deadline < d.today) return paused(`The listing closed on ${ctx.deadline}.`);
  const page = await (d.port.readForSubmit?.() ?? d.port.read());
  const problem = checkPage(page, ctx.target);
  if (problem) return paused(problem.detail);
  const review = await reviewPayload(page, ctx);
  if (review.problems.length) return paused(review.problems[0]!);
  if (review.fingerprint !== approval.fingerprint) return paused('The application changed since you approved it. Review it again.');
  const [button] = finalButtons(page);
  const record = await d.ledger.begin(id, review, approval, {
    receiptBaseline: await Promise.all(receivedSentences(page).map((text) => sha256(receiptLine(text)))),
    ...(ctx.target.applicantEmail && { applicantHash: await sha256(fold(ctx.target.applicantEmail)) }),
  });
  // From here on the application may have been sent, whatever happens.
  try {
    await d.port.click(button!.ref, review.payload.guard);
  } catch (e) {
    // Refused before the click: nothing was sent. Any other failure may still have reached the page.
    if (e instanceof AgentError && NOT_CLICKED.includes(e.code)) return { outcome: 'settled', record: await d.ledger.notSent(id, 'The click was refused before it reached the page.') };
  }
  let receipt: Receipt = { status: 'uncertain', evidence: 'The result page could not be read.' };
  for (let i = 0; i < (d.reads ?? 5); i++) {
    if (i) await d.wait();
    try {
      const result = await d.port.read();
      receipt = accountsOn(result).some((account) => account !== fold(ctx.target.applicantEmail))
        ? { status: 'uncertain', evidence: 'The result page belongs to another account.' } : readReceipt(result, record, page);
    } catch { /* still loading, or offline */ }
    if (receipt.status !== 'uncertain') break;
  }
  return { outcome: 'settled', record: await d.ledger.settle(id, receipt) };
}

/** Looks for proof on a page the owner opened (a confirmation or status page). Never clicks. */
export async function reconcile(id: string, d: Pick<SubmitDeps, 'ledger' | 'port'>): Promise<ApplicationRecord> {
  const record = (await d.ledger.list()).find((r) => r.id === id);
  if (!record || !['uncertain', 'submitted'].includes(record.status)) return refuse('not_ready', 'There is nothing to check for this application.');
  const page = await d.port.read();
  const accounts = accountsOn(page);
  if (accounts.length && (!record.applicantHash || (await Promise.all(accounts.map(sha256))).some((hash) => hash !== record.applicantHash))) {
    return d.ledger.settle(id, { status: 'uncertain', evidence: 'The result page does not match the approved account.' });
  }
  const lines = receivedSentences(page);
  const known = new Set(record.receiptBaseline);
  const hashes = await Promise.all(lines.map((line) => sha256(receiptLine(line))));
  const outdated = new Set(lines.filter((_, i) => known.has(hashes[i]!)).map(receiptLine));
  if (lines.length && lines.every((line) => outdated.has(receiptLine(line)))) {
    return d.ledger.settle(id, { status: 'uncertain', evidence: 'The acknowledgement was already visible before submission.' });
  }
  return d.ledger.settle(id, readFreshReceipt(page, record, outdated));
}
