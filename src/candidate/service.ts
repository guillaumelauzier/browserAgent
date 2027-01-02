import { importDigest as sha256 } from '../storage/memory/importFile';
import { draftText, planDraft, renderDraft, type DraftPlan, type DraftView } from './draft';
import { checkAttachment, checkedName, checkFactInput, checkSha256, factProblem, localDay, type FactProblem } from './facts';
import { exportProfile, planImport, type ImportRow } from './importFile';
import type { CandidateStore } from './store';
import {
  conflict, DRAFT_LANGUAGES, LIMITS, notFound, refuse,
  type CandidateAttachment, type CandidateDraft, type CandidateFact, type CandidateProfile, type CandidateSnapshot, type DraftInput, type DraftLanguage, type FactInput,
} from './types';

export type FactView = CandidateFact & { problem?: FactProblem };
export type SavedDraftView = CandidateDraft & DraftView;
export interface CandidateView {
  profile: CandidateProfile;
  facts: FactView[];
  attachments: CandidateAttachment[];
  drafts: SavedDraftView[];
}
/** `digest` names exactly this plan: saving is refused when the facts or the request changed since. */
export type DraftPreview = DraftView & Pick<DraftPlan, 'changes' | 'questions'> & { digest: string };
export interface CandidateImportPreview {
  digest: string;
  rows: ImportRow[];
}

export interface CandidateServiceDeps {
  store: CandidateStore;
  now?: () => number;
  newId?: () => string;
}

/**
 * The owner's candidate profile (#342). Local only: this module has no access
 * to a model, the network, the CRM, the audit log or the logger, and its
 * errors are fixed texts.
 */
export class CandidateService {
  private readonly store: CandidateStore;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(d: CandidateServiceDeps) {
    this.store = d.store;
    this.now = d.now ?? Date.now;
    this.newId = d.newId ?? (() => crypto.randomUUID());
  }

  profiles(): Promise<CandidateProfile[]> {
    return this.store.listProfiles();
  }

  async createProfile(name: unknown): Promise<CandidateProfile> {
    const profile = { id: this.newId(), name: checkedName(name, 'The profile name'), createdAt: this.now() };
    await this.store.createProfile(profile);
    return profile;
  }

  deleteProfile(profileId: string): Promise<void> {
    return this.store.deleteProfile(profileId);
  }

  async view(profileId: string): Promise<CandidateView> {
    const s = await this.store.load(profileId);
    const today = this.today();
    return {
      profile: s.profile,
      facts: s.facts.map((f) => {
        const problem = factProblem(f, s.attachments, today);
        return { ...f, ...(problem && { problem }) };
      }),
      attachments: s.attachments,
      drafts: s.drafts.sort((a, b) => b.createdAt - a.createdAt).map((d) => ({ ...d, ...renderDraft(d, s.facts, s.attachments, today) })),
    };
  }

  /** Adds a fact, or corrects one at the revision the owner saw. Either way it is unverified afterwards. */
  async saveFact(profileId: string, input: unknown, edit?: { id: string; revision: number }): Promise<CandidateFact> {
    const fact = checkFactInput(input);
    return this.store.update(profileId, (s, w) => {
      checkSourceExists(fact, s);
      const old = edit && atRevision(s, edit.id, edit.revision);
      if (!old && s.facts.length >= LIMITS.facts) throw refuse(`A profile holds at most ${LIMITS.facts} facts.`);
      const now = this.now();
      const saved: CandidateFact = { ...fact, profileId, id: old?.id ?? this.newId(), revision: (old?.revision ?? 0) + 1, createdAt: old?.createdAt ?? now, updatedAt: now };
      w.put('facts', saved);
      return saved;
    });
  }

  /** The owner confirms the text, date and uses they saw, against the current version of its source file. */
  verifyFact(profileId: string, id: string, revision: number): Promise<CandidateFact> {
    return this.store.update(profileId, (s, w) => {
      const f = atRevision(s, id, revision);
      let sourceSha256: string | undefined;
      if (f.source.kind === 'attachment') {
        const { attachmentId } = f.source;
        const a = s.attachments.find((x) => x.id === attachmentId);
        if (a?.status !== 'current') throw conflict('The file this fact was taken from was removed or changed. Approve its new version or correct the source first.');
        sourceSha256 = a.sha256;
      }
      const now = this.now();
      const saved: CandidateFact = { ...f, verified: { at: now, revision, ...(sourceSha256 && { sourceSha256 }) }, updatedAt: now };
      w.put('facts', saved);
      return saved;
    });
  }

  deleteFact(profileId: string, id: string): Promise<void> {
    return this.store.update(profileId, (_s, w) => w.delete('facts', id));
  }

  /** Approves a file, or with `id` a new version of it: facts and drafts bound to the old version stop being usable. */
  async saveAttachment(profileId: string, kind: unknown, file: unknown, id?: string): Promise<CandidateAttachment> {
    const checked = checkAttachment(kind, file);
    return this.store.update(profileId, (s, w) => {
      const old = id !== undefined ? s.attachments.find((a) => a.id === id) : undefined;
      if (id !== undefined && !old) throw notFound('Attachment');
      if (!old && s.attachments.length >= LIMITS.attachments) throw refuse(`A profile holds at most ${LIMITS.attachments} attachments.`);
      const now = this.now();
      const version = old ? old.version + (old.sha256 === checked.sha256 ? 0 : 1) : 1;
      const saved: CandidateAttachment = { ...checked, profileId, id: old?.id ?? this.newId(), version, approvedAt: now, status: 'current', checkedAt: now };
      w.put('attachments', saved);
      return saved;
    });
  }

  /** Records what the owner found: the hash of the file they picked again, or null when it no longer exists. */
  async checkAttachment(profileId: string, id: string, sha256Now: unknown): Promise<CandidateAttachment> {
    const found = sha256Now === null ? null : checkSha256(sha256Now);
    return this.store.update(profileId, (s, w) => {
      const a = s.attachments.find((x) => x.id === id);
      if (!a) throw notFound('Attachment');
      const saved: CandidateAttachment = { ...a, status: found === null ? 'removed' : found === a.sha256 ? 'current' : 'changed', checkedAt: this.now() };
      w.put('attachments', saved);
      return saved;
    });
  }

  deleteAttachment(profileId: string, id: string): Promise<void> {
    return this.store.update(profileId, (_s, w) => w.delete('attachments', id));
  }

  async previewImport(profileId: string, file: { fileName: unknown; text: unknown; language: unknown }): Promise<CandidateImportPreview> {
    const { facts } = await this.store.load(profileId);
    const rows = planImport({ ...file, today: this.today(), existing: facts });
    return { digest: await importDigestOf(file), rows };
  }

  /** Writes only the file the owner previewed, re-planned against the facts as they are now. */
  async applyImport(profileId: string, file: { fileName: unknown; text: unknown; language: unknown }, digest: unknown): Promise<{ added: number; skipped: number }> {
    if ((await importDigestOf(file)) !== digest) throw conflict('The file to import is not the one you previewed. Preview it again.');
    return this.store.update(profileId, (s, w) => {
      const rows = planImport({ ...file, today: this.today(), existing: s.facts });
      const add = rows.flatMap((r) => (r.action === 'add' ? [r.fact] : []));
      if (s.facts.length + add.length > LIMITS.facts) throw refuse(`A profile holds at most ${LIMITS.facts} facts.`);
      const now = this.now();
      for (const fact of add) w.put('facts', { ...fact, profileId, id: this.newId(), revision: 1, createdAt: now, updatedAt: now });
      return { added: add.length, skipped: rows.length - add.length };
    });
  }

  async export(profileId: string): Promise<{ name: string; json: string }> {
    return exportProfile(await this.store.load(profileId), this.now());
  }

  async previewDraft(profileId: string, inputIn: unknown): Promise<DraftPreview> {
    const input = checkDraftInput(inputIn);
    const s = await this.store.load(profileId);
    const today = this.today();
    const plan = plannedDraft(input, s, today);
    return { ...renderDraft({ ...input, ...plan }, s.facts, s.attachments, today), changes: plan.changes, questions: plan.questions, digest: await sha256(fingerprint(profileId, input, plan)) };
  }

  /** Saves the previewed draft; refused when it would now differ, state nothing, or rest on an unsupported fact or file. */
  async saveDraft(profileId: string, inputIn: unknown, digest: unknown): Promise<SavedDraftView> {
    const input = checkDraftInput(inputIn);
    const stale = () => conflict('Your facts or files changed since the preview. Preview the draft again.');
    const today = this.today();
    // Hashing cannot run inside an IndexedDB transaction: hash first, then compare the same fingerprint inside it.
    const seen = fingerprint(profileId, input, plannedDraft(input, await this.store.load(profileId), today));
    if ((await sha256(seen)) !== digest) throw stale();
    return this.store.update(profileId, (s, w) => {
      const plan = plannedDraft(input, s, today);
      if (fingerprint(profileId, input, plan) !== seen) throw stale();
      if (!plan.claims.length) throw refuse('No verified fact supports this draft yet. Answer the questions first.');
      if (s.drafts.length >= LIMITS.drafts) throw refuse(`A profile holds at most ${LIMITS.drafts} drafts.`);
      const draft: CandidateDraft = { profileId, id: this.newId(), kind: input.kind, language: input.language, role: input.role, employer: input.employer, claims: plan.claims, attachments: plan.attachments, createdAt: this.now() };
      const view = renderDraft(draft, s.facts, s.attachments, today);
      if (!view.ready) throw conflict('An attached file was removed or changed. Approve its new version or leave it out.');
      w.put('drafts', draft);
      return { ...draft, ...view };
    });
  }

  /** Saves a draft made from the facts as they are now (#370). A draft for the same job, kind and language stays as it is. */
  async prepareDraft(profileId: string, input: Omit<DraftInput, 'exclude' | 'attachmentIds'>): Promise<'saved' | 'exists' | 'unsupported'> {
    const { role, employer, kind, language } = input;
    if (!role.trim() || !employer.trim() || input.listing.length > LIMITS.listing) return 'unsupported';
    const checked = checkDraftInput({ ...input, exclude: [], attachmentIds: [] });
    const same = (d: CandidateDraft) => d.kind === kind && d.language === language && d.role === checked.role && d.employer === checked.employer;
    if ((await this.store.load(profileId)).drafts.some(same)) return 'exists';
    const preview = await this.previewDraft(profileId, checked);
    if (!preview.lines.some((l) => l.role === 'claim')) return 'unsupported';
    await this.saveDraft(profileId, checked, preview.digest);
    return 'saved';
  }

  deleteDraft(profileId: string, id: string): Promise<void> {
    return this.store.update(profileId, (_s, w) => w.delete('drafts', id));
  }

  async exportDraft(profileId: string, id: string): Promise<{ name: string; text: string }> {
    const s = await this.store.load(profileId);
    const d = s.drafts.find((x) => x.id === id);
    if (!d) throw notFound('Draft');
    return { name: `candidate-${d.kind === 'cv' ? 'cv' : 'letter'}-${d.language}-${this.today()}.txt`, text: draftText(renderDraft(d, s.facts, s.attachments, this.today())) };
  }

  private today(): string {
    return localDay(this.now());
  }
}

function atRevision(s: CandidateSnapshot, id: string, revision: number): CandidateFact {
  const f = s.facts.find((x) => x.id === id);
  if (!f) throw notFound('Fact');
  if (f.revision !== revision) throw conflict('This fact changed since you opened it. Review it again.');
  return f;
}

function checkSourceExists(fact: FactInput, s: CandidateSnapshot): void {
  const { source } = fact;
  if (source.kind === 'attachment' && !s.attachments.some((a) => a.id === source.attachmentId)) throw notFound('Source attachment');
}

const importDigestOf = (f: { fileName: unknown; text: unknown; language: unknown }) => sha256(JSON.stringify([f.fileName, f.text, f.language]));

/** Everything a saved draft would hold, so what is saved is what was shown. */
const fingerprint = (profileId: string, i: DraftInput, p: DraftPlan) => JSON.stringify([profileId, i.kind, i.language, i.role, i.employer, p.claims, p.attachments]);

function plannedDraft(input: DraftInput, s: CandidateSnapshot, today: string): DraftPlan {
  if (input.attachmentIds.some((id) => !s.attachments.some((a) => a.id === id))) throw notFound('Attachment');
  return planDraft(input, s.facts, s.attachments, today);
}

const ids = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string'))] : []);

function checkDraftInput(v: unknown): DraftInput {
  const d = (v ?? {}) as Record<string, unknown>;
  if (d.kind !== 'cv' && d.kind !== 'cover_letter') throw refuse('Choose a CV or a cover letter.');
  const language = DRAFT_LANGUAGES.find((l): l is DraftLanguage => l === d.language);
  if (!language) throw refuse('Unknown language.');
  const listing = typeof d.listing === 'string' ? d.listing : '';
  if (listing.length > LIMITS.listing) throw refuse('The listing is too long.');
  return { kind: d.kind, language, role: checkedName(d.role, 'The role'), employer: checkedName(d.employer, 'The employer'), listing, exclude: ids(d.exclude), attachmentIds: ids(d.attachmentIds) };
}

