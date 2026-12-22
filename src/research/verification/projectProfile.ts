/**
 * Project verification profiles (Session 03, part of #5; consumers #37/#38/#42).
 *
 * A research project (Session 02's `RegistryProject`) already names its Drive
 * research root, master register and library folders. This module adds the
 * per-project settings that decide how deliveries are verified and admitted,
 * kept in a separate local record so Session 02's registry schema is not
 * changed:
 *
 *  - the Google account the project is bound to (an opaque ID, never shown,
 *    logged or exported);
 *  - researcher submission folder mappings (researcher ID → Drive folder ID);
 *  - the master register worksheet;
 *  - the delivery verification policy and the admission requirements.
 *
 * Every folder, spreadsheet and account ID here is private owner
 * configuration (#44). Profiles live only in `chrome.storage.local`
 * (`./profileStore.ts`); they are never synced, exported in diagnostics or
 * written to logs. Messages produced here never contain those IDs.
 *
 * Pure functions only.
 */
import { INTEGRATED_STATUSES } from '../orchestration/registerGate';
import { STABLE_ID_RE, type RegistryProject } from '../orchestration/registry';

export const PROFILE_SCHEMA = 1 as const;

export const PROFILE_LIMITS = {
  maxSubmissionFolders: 200,
  maxDeliverables: 50,
  maxSections: 50,
  maxAccountIdChars: 200,
  maxWorksheetChars: 100,
  maxAgeDays: 3_650,
  maxMinChars: 1_000_000,
  maxMinRows: 1_000_000,
};

/** Drive folder and file IDs, as Session 02's `parseDriveFolder` accepts them. */
export const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
/** Spreadsheet IDs, as Session 02's `validateProject` accepts them. */
export const SPREADSHEET_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;

export interface DeliverableRequirement {
  /** `document` (a Drive document) or `sheet` (a spreadsheet tab). */
  kind: 'document' | 'sheet';
  /** Expected file or tab name. */
  name: string;
  /** For sheets: data rows required (enforced by the sheet deliverable check, not here). */
  minRows?: number;
}

export interface DeliveryVerificationPolicy {
  /** Declared deliverables; documents are checked at admission, sheets by the sheet deliverable check. */
  requiredDeliverables?: DeliverableRequirement[];
  /** Default minimum rows for sheet deliverables. */
  minRows?: number;
  /** When false, a document must sit directly in its submission folder, not in a subfolder. */
  allowSubfolders: boolean;
  /** A receipt whose document revision is older than this is not admitted and fails recheck. */
  maxAgeDays?: number;
  /** Passed to Session 02's `verifyDelivery`. */
  minChars?: number;
  expectedSections?: string[];
  /** Passed to Session 02's `evaluateWaveDeliveries` as its `WaveDeliveryPolicy`. */
  requireIndependent: boolean;
  requireContent: boolean;
  requireMarker: boolean;
}

export interface AdmissionRequirements {
  /** Every required assignment must hold a verified, project-scoped receipt. */
  requireReceipt: boolean;
  /** Every receipt must be backed by a register row (read through this project's gate). */
  requireRegisterRow: boolean;
  /** Register statuses that admit a row (a subset of Session 02's integrated statuses). */
  admittedStatuses: string[];
}

/**
 * How the master register spreadsheet may be shared with other projects.
 * `exclusive`: no other project may use the same spreadsheet and worksheet.
 * `project_id_column`: several projects share one worksheet; every row must
 * name its project in the optional `project_id` column (Session 02's gate
 * ignores rows of other projects).
 */
export type RegisterSharing = 'exclusive' | 'project_id_column';

export interface ProjectVerificationProfile {
  schema: typeof PROFILE_SCHEMA;
  /** The `RegistryProject.id` this profile belongs to. */
  projectId: string;
  /**
   * Opaque ID of the Google account the project is bound to (from the Google
   * account identity work; for example a hash of the OpenID `sub`). When set,
   * verification refuses to run under any other or an unknown account.
   */
  accountId?: string;
  /** Researcher ID → Drive folder ID researchers submit into. */
  submissionFolders: Record<string, string>;
  /** Explicit owner consent snapshot; changed account, root or mapping invalidates it. */
  recovery?: { accountId: string; rootFolderId: string; submissionFolders: Record<string, string> };
  /** Worksheet (tab) of the master register; combined with the registry's A1 range. */
  registerWorksheet?: string;
  registerSharing: RegisterSharing;
  deliveryPolicy: DeliveryVerificationPolicy;
  admission: AdmissionRequirements;
  updatedAt: number;
}

export type ProfileInput = Partial<Omit<ProjectVerificationProfile, 'deliveryPolicy' | 'admission' | 'schema'>> & {
  projectId: string;
  deliveryPolicy?: Partial<DeliveryVerificationPolicy>;
  admission?: Partial<AdmissionRequirements>;
};

export const DEFAULT_DELIVERY_POLICY: Readonly<DeliveryVerificationPolicy> = Object.freeze({
  allowSubfolders: true,
  requireIndependent: true,
  requireContent: true,
  requireMarker: true,
});

export const DEFAULT_ADMISSION: Readonly<AdmissionRequirements> = Object.freeze({
  requireReceipt: true,
  requireRegisterRow: true,
  admittedStatuses: [...INTEGRATED_STATUSES],
});

/** The strictest safe profile: no account binding, no submission folders, content verification required. */
export function defaultProfile(projectId: string, now: number): ProjectVerificationProfile {
  return {
    schema: PROFILE_SCHEMA,
    projectId,
    submissionFolders: {},
    registerSharing: 'exclusive',
    deliveryPolicy: { ...DEFAULT_DELIVERY_POLICY },
    admission: { ...DEFAULT_ADMISSION, admittedStatuses: [...DEFAULT_ADMISSION.admittedStatuses] },
    updatedAt: now,
  };
}

/** A complete profile from a partial one, with defaults for everything not given. */
export function normalizeProfile(input: ProfileInput, now: number): ProjectVerificationProfile {
  const base = defaultProfile(input.projectId, input.updatedAt ?? now);
  return {
    ...base,
    ...(input.accountId !== undefined && { accountId: input.accountId }),
    submissionFolders: { ...(input.submissionFolders ?? {}) },
    ...(input.recovery !== undefined && { recovery: structuredClone(input.recovery) }),
    ...(input.registerWorksheet !== undefined && { registerWorksheet: input.registerWorksheet }),
    registerSharing: input.registerSharing ?? base.registerSharing,
    deliveryPolicy: { ...base.deliveryPolicy, ...(input.deliveryPolicy ?? {}) },
    admission: { ...base.admission, ...(input.admission ?? {}) },
  };
}

const isWhole = (n: unknown, min: number, max: number) => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;

/** The sheet name of an A1 range (`'My Tab'!A1:H` → `My Tab`), or undefined when it has none. */
export function rangeSheet(range: string | undefined): string | undefined {
  if (!range) return undefined;
  const m = range.match(/^(?:'((?:[^']|'')+)'|([^!']+))!/);
  if (!m) return undefined;
  return m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2];
}

const quoteSheet = (name: string) => `'${name.replace(/'/g, "''")}'`;

/**
 * The A1 range this project's register is read from: the registry's range,
 * moved onto the profile's worksheet when one is set. Undefined when the
 * worksheet and the range name different sheets (a configuration error) or
 * nothing is configured.
 */
export function effectiveRegisterRange(drive: Pick<RegistryProject['drive'], 'registerRange'>, profile: Pick<ProjectVerificationProfile, 'registerWorksheet'>): string | undefined {
  const range = drive.registerRange?.trim();
  const ws = profile.registerWorksheet?.trim();
  if (!ws) return range || undefined;
  if (!range) return `${quoteSheet(ws)}!A:Z`;
  const sheet = rangeSheet(range);
  if (sheet === undefined) return `${quoteSheet(ws)}!${range}`;
  return sheet === ws ? range : undefined;
}

/**
 * Problems with one profile; empty when valid. With `project`, it is also
 * checked against that project. Messages name researcher IDs and fields, never
 * folder, spreadsheet or account IDs.
 */
export function validateProfile(p: ProjectVerificationProfile, project?: Pick<RegistryProject, 'id' | 'drive' | 'researchers' | 'retiredAgentIds'>): string[] {
  const out: string[] = [];
  if (p.schema !== PROFILE_SCHEMA) out.push('Unsupported verification profile schema.');
  if (!STABLE_ID_RE.test(p.projectId)) out.push('The profile does not name a valid project ID.');
  if (project && project.id !== p.projectId) out.push('The profile belongs to another project.');
  if (p.accountId !== undefined && (typeof p.accountId !== 'string' || !p.accountId.trim() || p.accountId.length > PROFILE_LIMITS.maxAccountIdChars)) out.push('The bound Google account ID is not valid.');
  if (!isWhole(p.updatedAt, 0, Number.MAX_SAFE_INTEGER)) out.push('The profile has no valid update time.');

  const folders = Object.entries(p.submissionFolders ?? {});
  if (folders.length > PROFILE_LIMITS.maxSubmissionFolders) out.push('Too many submission folders.');
  const known = project ? new Set([...project.researchers.map((r) => r.id)]) : undefined;
  const retired = project ? new Set(project.retiredAgentIds) : undefined;
  for (const [agentId, folderId] of folders) {
    if (!STABLE_ID_RE.test(agentId)) out.push('A submission folder is mapped to an invalid researcher ID.');
    else if (retired?.has(agentId)) out.push(`Researcher ${agentId} was removed but still has a submission folder.`);
    else if (known && !known.has(agentId)) out.push(`Researcher ${agentId} is not in this project.`);
    if (typeof folderId !== 'string' || !DRIVE_ID_RE.test(folderId)) out.push(`The submission folder of researcher ${STABLE_ID_RE.test(agentId) ? agentId : '(invalid)'} is not a Drive folder ID.`);
    else if (project?.drive.libraryFolderIds.includes(folderId)) out.push(`The submission folder of researcher ${agentId} is one of the project's library folders.`);
  }

  if (p.recovery !== undefined) {
    const r = p.recovery;
    if (!r || typeof r !== 'object' || !r.accountId || r.accountId !== p.accountId || !DRIVE_ID_RE.test(r.rootFolderId ?? '') ||
        !r.submissionFolders || typeof r.submissionFolders !== 'object' ||
        Object.keys(r.submissionFolders).length !== folders.length || !folders.length ||
        folders.some(([id, folder]) => r.submissionFolders[id] !== folder || folder === r.rootFolderId) ||
        new Set(folders.map(([, folder]) => folder)).size !== folders.length) out.push('The recovery authorization does not match the account and unique submission folders.');
  }

  if (p.registerWorksheet !== undefined) {
    const ws = p.registerWorksheet;
    if (!ws.trim() || ws.length > PROFILE_LIMITS.maxWorksheetChars || /[[\]:*?/\\]/.test(ws)) out.push('The register worksheet name is not valid.');
    else if (project && effectiveRegisterRange(project.drive, p) === undefined) out.push("The register worksheet and the registry's register range name different sheets.");
  }
  if (p.registerSharing !== 'exclusive' && p.registerSharing !== 'project_id_column') out.push('Register sharing must be "exclusive" or "project_id_column".');

  const d = p.deliveryPolicy;
  if (!d || typeof d !== 'object') out.push('The delivery policy is missing.');
  else {
    for (const k of ['allowSubfolders', 'requireIndependent', 'requireContent', 'requireMarker'] as const) if (typeof d[k] !== 'boolean') out.push(`Delivery policy "${k}" must be true or false.`);
    if (d.maxAgeDays !== undefined && !isWhole(d.maxAgeDays, 1, PROFILE_LIMITS.maxAgeDays)) out.push(`Delivery policy "maxAgeDays" must be a whole number from 1 to ${PROFILE_LIMITS.maxAgeDays}.`);
    if (d.minChars !== undefined && !isWhole(d.minChars, 0, PROFILE_LIMITS.maxMinChars)) out.push('Delivery policy "minChars" must be a whole number of 0 or more.');
    if (d.minRows !== undefined && !isWhole(d.minRows, 0, PROFILE_LIMITS.maxMinRows)) out.push('Delivery policy "minRows" must be a whole number of 0 or more.');
    if (d.expectedSections !== undefined && (!Array.isArray(d.expectedSections) || d.expectedSections.length > PROFILE_LIMITS.maxSections || d.expectedSections.some((s) => typeof s !== 'string' || !s.trim()))) out.push('Delivery policy "expectedSections" must be a short list of headings.');
    const dl = d.requiredDeliverables;
    if (dl !== undefined) {
      if (!Array.isArray(dl) || dl.length > PROFILE_LIMITS.maxDeliverables) out.push('Too many required deliverables.');
      else
        for (const x of dl) {
          if (x.kind !== 'document' && x.kind !== 'sheet') out.push('A required deliverable must be a "document" or a "sheet".');
          if (typeof x.name !== 'string' || !x.name.trim() || x.name.length > 200) out.push('A required deliverable needs a name.');
          if (x.minRows !== undefined && (x.kind !== 'sheet' || !isWhole(x.minRows, 0, PROFILE_LIMITS.maxMinRows))) out.push('Only sheet deliverables take "minRows", as a whole number.');
        }
    }
  }

  const a = p.admission;
  if (!a || typeof a !== 'object') out.push('The admission requirements are missing.');
  else {
    if (typeof a.requireReceipt !== 'boolean' || typeof a.requireRegisterRow !== 'boolean') out.push('Admission "requireReceipt" and "requireRegisterRow" must be true or false.');
    const allowed = new Set<string>(INTEGRATED_STATUSES);
    if (!Array.isArray(a.admittedStatuses) || !a.admittedStatuses.length) out.push('Admission needs at least one admitted register status.');
    else if (a.admittedStatuses.some((s) => !allowed.has(String(s).trim().toLowerCase()))) out.push(`Admitted register statuses must be among: ${INTEGRATED_STATUSES.join(', ')}.`);
  }
  if (project && !project.drive.folderId) out.push('The project has no Drive research root.');
  return out;
}

/* ------------------------------------------------------------------ */
/* Cross-project isolation                                             */
/* ------------------------------------------------------------------ */

export interface ScopeEntry {
  project: Pick<RegistryProject, 'id' | 'drive'> & Partial<Pick<RegistryProject, 'archived' | 'researchers' | 'retiredAgentIds'>>;
  /** Absent: the defaults apply (no submission folders, exclusive register). */
  profile?: ProjectVerificationProfile;
}

export type IsolationCode =
  | 'duplicate_project'
  | 'invalid_profile'
  | 'missing_root'
  | 'missing_register'
  | 'shared_root'
  | 'shared_folder'
  | 'shared_register'
  | 'shared_spreadsheet'
  | 'nested_root'
  | 'library_overlap'
  | 'submission_outside_root'
  | 'shared_submission_folder';

export interface IsolationProblem {
  severity: 'error' | 'warning';
  code: IsolationCode;
  /** Projects involved (project IDs are stable, not private resource IDs). */
  projectIds: string[];
  message: string;
}

export interface IsolationReport {
  ok: boolean;
  problems: IsolationProblem[];
}

/** Folders a project verifies against: its root and its submission folders. */
export function verificationFolders(entry: ScopeEntry): string[] {
  const out = new Set<string>();
  if (entry.project.drive.folderId) out.add(entry.project.drive.folderId);
  for (const f of Object.values(entry.profile?.submissionFolders ?? {})) if (f) out.add(f);
  return [...out];
}

/** Every folder a project owns: root, submission folders and library folders. */
export function ownedFolders(entry: ScopeEntry): string[] {
  return [...new Set([...verificationFolders(entry), ...entry.project.drive.libraryFolderIds])];
}

/**
 * Pure configuration check across projects. Errors make verification unsafe
 * (two projects could prove each other's deliveries); warnings are worth the
 * owner's attention. Archived projects are still checked: their receipts and
 * folders keep their history.
 *
 * `parentOf` optionally gives known folder parents (folder → parent folder),
 * for example from a read-only setup probe; with it, nested roots and
 * submission folders outside their project root are found. Without it, only
 * direct ID overlaps are.
 */
export function checkProjectIsolation(entries: readonly ScopeEntry[], opts: { parentOf?: Readonly<Record<string, string | undefined>>; maxDepth?: number } = {}): IsolationReport {
  const problems: IsolationProblem[] = [];
  const add = (severity: IsolationProblem['severity'], code: IsolationCode, projectIds: string[], message: string) => problems.push({ severity, code, projectIds: [...new Set(projectIds)].sort(), message });

  const ids = new Map<string, number>();
  for (const e of entries) ids.set(e.project.id, (ids.get(e.project.id) ?? 0) + 1);
  for (const [id, n] of ids) if (n > 1) add('error', 'duplicate_project', [id], `Project ${id} is configured ${n} times.`);

  for (const e of entries) {
    if (e.profile) {
      const probs = validateProfile(e.profile, e.project.researchers && e.project.retiredAgentIds ? (e.project as Parameters<typeof validateProfile>[1]) : undefined);
      for (const m of probs) add('error', 'invalid_profile', [e.project.id], `Project ${e.project.id}: ${m}`);
    }
    if (!e.project.drive.folderId) add('error', 'missing_root', [e.project.id], `Project ${e.project.id} has no Drive research root.`);
    if (!e.project.drive.registerSpreadsheetId || !e.project.drive.registerRange) add('warning', 'missing_register', [e.project.id], `Project ${e.project.id} has no master register; its register gate stays closed.`);
    const sub = Object.entries(e.profile?.submissionFolders ?? {});
    const byFolder = new Map<string, string[]>();
    for (const [agent, f] of sub) byFolder.set(f, [...(byFolder.get(f) ?? []), agent]);
    for (const [, agents] of byFolder) if (agents.length > 1) add('warning', 'shared_submission_folder', [e.project.id], `Project ${e.project.id}: researchers ${agents.sort().join(', ')} share one submission folder, so their deliveries are not separated by folder.`);
  }

  // Folder overlaps between projects.
  const roots = new Map<string, string[]>();
  const verif = new Map<string, string[]>();
  const owned = new Map<string, string[]>();
  for (const e of entries) {
    if (e.project.drive.folderId) roots.set(e.project.drive.folderId, [...(roots.get(e.project.drive.folderId) ?? []), e.project.id]);
    for (const f of verificationFolders(e)) verif.set(f, [...(verif.get(f) ?? []), e.project.id]);
    for (const f of ownedFolders(e)) owned.set(f, [...(owned.get(f) ?? []), e.project.id]);
  }
  for (const [, ps] of roots) if (new Set(ps).size > 1) add('error', 'shared_root', ps, `Projects ${[...new Set(ps)].sort().join(', ')} use the same Drive research root.`);
  for (const [f, ps] of verif) {
    const distinct = [...new Set(ps)];
    if (distinct.length > 1 && !(roots.get(f) && new Set(roots.get(f)).size === distinct.length)) add('error', 'shared_folder', distinct, `Projects ${distinct.sort().join(', ')} verify deliveries in the same Drive folder.`);
  }
  for (const e of entries) {
    for (const lib of e.project.drive.libraryFolderIds) {
      const others = [...new Set((verif.get(lib) ?? []).filter((p) => p !== e.project.id))];
      if (others.length) add('error', 'library_overlap', [e.project.id, ...others], `A library folder of project ${e.project.id} is a delivery folder of ${others.sort().join(', ')}.`);
    }
  }

  // Nesting, with known parents only.
  const parentOf = opts.parentOf;
  if (parentOf) {
    const maxDepth = opts.maxDepth ?? 16;
    const ancestors = (folder: string): string[] => {
      const out: string[] = [];
      let p = parentOf[folder];
      for (let i = 0; p && i < maxDepth && !out.includes(p); i++) {
        out.push(p);
        p = parentOf[p];
      }
      return out;
    };
    for (const e of entries) {
      const own = new Set(ownedFolders(e));
      for (const f of verificationFolders(e)) {
        for (const a of ancestors(f)) {
          const others = [...new Set((owned.get(a) ?? []).filter((p) => p !== e.project.id))];
          if (others.length && !own.has(a)) {
            add('error', 'nested_root', [e.project.id, ...others], `A delivery folder of project ${e.project.id} lies inside a folder of ${others.sort().join(', ')}.`);
            break;
          }
        }
      }
      const root = e.project.drive.folderId;
      if (!root) continue;
      for (const [agent, f] of Object.entries(e.profile?.submissionFolders ?? {})) {
        if (f === root) continue;
        const chain = ancestors(f);
        if (f in parentOf && !chain.includes(root)) add('warning', 'submission_outside_root', [e.project.id], `Project ${e.project.id}: the submission folder of researcher ${agent} is not inside the project's research root.`);
      }
    }
  }

  // Registers.
  const sheets = new Map<string, ScopeEntry[]>();
  for (const e of entries) {
    const id = e.project.drive.registerSpreadsheetId;
    if (id) sheets.set(id, [...(sheets.get(id) ?? []), e]);
  }
  for (const [, list] of sheets) {
    if (new Set(list.map((e) => e.project.id)).size < 2) continue;
    const bySheet = new Map<string, ScopeEntry[]>();
    for (const e of list) {
      const range = effectiveRegisterRange(e.project.drive, e.profile ?? {});
      const tab = (rangeSheet(range) ?? '(first sheet)').toLowerCase();
      bySheet.set(tab, [...(bySheet.get(tab) ?? []), e]);
    }
    for (const [, same] of bySheet) {
      const ps = [...new Set(same.map((e) => e.project.id))];
      if (ps.length < 2) continue;
      const allShared = same.every((e) => e.profile?.registerSharing === 'project_id_column');
      if (allShared) add('warning', 'shared_register', ps, `Projects ${ps.sort().join(', ')} share one register worksheet; every row must name its project in the project_id column.`);
      else add('error', 'shared_register', ps, `Projects ${ps.sort().join(', ')} use the same master register worksheet. Give each project its own register, or set register sharing to "project_id_column" for all of them.`);
    }
    if (bySheet.size > 1) {
      const ps = [...new Set(list.map((e) => e.project.id))];
      add('warning', 'shared_spreadsheet', ps, `Projects ${ps.sort().join(', ')} keep their registers in one spreadsheet (different worksheets).`);
    }
  }

  return { ok: !problems.some((p) => p.severity === 'error'), problems };
}
