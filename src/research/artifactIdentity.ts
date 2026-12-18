import type { DriveFileRef } from '../integrations/google-drive/DriveClient';
import type { ArtifactIdentity, DriveVerification, ResearchArtifact, ResearchRun } from './types';

/**
 * Drive artifact identity (#22).
 *
 * Every report uploaded to Drive carries app properties naming the project,
 * report, round (run id and number) and the coordinator assignment that wrote
 * it, next to the upload's own key. A file read back from Drive is accepted as
 * this upload only when all of them match: a file from another project, an
 * earlier round, another report or another coordinator turn is never adopted,
 * and two files with the same key are reported as duplicates (nothing is
 * deleted). App properties are private to the extension under drive.file.
 */

export const IDENTITY_PROPS = {
  key: 'biaPublishKey',
  project: 'biaProject',
  artifact: 'biaArtifact',
  run: 'biaRun',
  round: 'biaRound',
  assignment: 'biaAssignment',
} as const;

/** The identity a report carries, or undefined for reports saved before #22 (verified by key only). */
export function artifactIdentity(a: ResearchArtifact): ArtifactIdentity | undefined {
  if (!a.runId || a.round === undefined || !a.assignmentId) return undefined;
  return { projectId: a.projectId, artifactId: a.id, runId: a.runId, round: a.round, assignmentId: a.assignmentId };
}

export function identityAppProperties(key: string, id: ArtifactIdentity | undefined): Record<string, string> {
  const props: Record<string, string> = { [IDENTITY_PROPS.key]: key };
  if (!id) return props;
  return {
    ...props,
    [IDENTITY_PROPS.project]: id.projectId,
    [IDENTITY_PROPS.artifact]: id.artifactId,
    [IDENTITY_PROPS.run]: id.runId,
    [IDENTITY_PROPS.round]: String(id.round),
    [IDENTITY_PROPS.assignment]: id.assignmentId,
  };
}

const DETAIL: Record<DriveVerification['status'], string> = {
  verified: 'The file in Google Drive carries this report\'s project, round and assignment.',
  missing: 'No file with this upload\'s key was found in Google Drive.',
  duplicate: 'More than one file in Google Drive carries this upload\'s key. Review them in Google Drive; nothing was deleted.',
  unlabelled: 'The file\'s labels could not be read back, so it could not be matched to this report.',
  wrong_project: 'The file with this upload\'s key belongs to another research project; it was not taken as this report.',
  wrong_artifact: 'The file with this upload\'s key belongs to another report; it was not taken as this report.',
  stale_round: 'The file with this upload\'s key is from a different research round; it was not taken as this report.',
  wrong_assignment: 'The file with this upload\'s key was written for another coordinator turn; it was not taken as this report.',
};

/**
 * Matches the files Google Drive returned against the upload's key and the
 * report's identity. `files` may include unrelated files: only those labelled
 * with `key` are considered.
 */
export function verifyDriveArtifact(expected: { key: string; identity?: ArtifactIdentity }, files: readonly DriveFileRef[], at: number): DriveVerification {
  const done = (status: DriveVerification['status'], fileIds: string[], detail = DETAIL[status]): DriveVerification => ({ status, fileIds, detail, at });
  const labelled = files.filter((f) => f.appProperties);
  const mine = labelled.filter((f) => f.appProperties![IDENTITY_PROPS.key] === expected.key);
  if (!mine.length) return labelled.length < files.length ? done('unlabelled', files.filter((f) => !f.appProperties).map((f) => f.id)) : done('missing', []);
  if (mine.length > 1) return done('duplicate', mine.map((f) => f.id));
  const f = mine[0]!;
  const id = expected.identity;
  if (!id) return done('verified', [f.id], 'The file in Google Drive carries this upload\'s key (report saved before round labels existed).');
  const p = f.appProperties!;
  if (p[IDENTITY_PROPS.project] !== id.projectId) return done('wrong_project', [f.id]);
  if (p[IDENTITY_PROPS.artifact] !== id.artifactId) return done('wrong_artifact', [f.id]);
  if (p[IDENTITY_PROPS.run] !== id.runId || p[IDENTITY_PROPS.round] !== String(id.round)) return done('stale_round', [f.id]);
  if (p[IDENTITY_PROPS.assignment] !== id.assignmentId) return done('wrong_assignment', [f.id]);
  return done('verified', [f.id]);
}

/**
 * Whether a report is the one its project's completed round produced: the run
 * it names exists, belongs to the project, ended with the coordinator's
 * report, was answered by the named coordinator assignment, and no later
 * report exists for the project. Returns a reason when it is not.
 */
export function staleReportReason(a: ResearchArtifact, run: ResearchRun | undefined, projectReports: readonly ResearchArtifact[]): string | undefined {
  const id = artifactIdentity(a);
  if (!id) return undefined; // before #22: no round recorded
  if (!run || run.projectId !== a.projectId || run.id !== id.runId) return 'The research round this report came from no longer exists.';
  if (run.round !== id.round) return `This report is labelled round ${id.round}, but its run is round ${run.round}.`;
  if (run.status !== 'completed' || !run.delegation?.done) return `Round ${run.round} did not end with the coordinator's report.`;
  if (run.coordinatorAssignmentId !== id.assignmentId) return `This report was not written by the coordinator's last turn in round ${run.round}.`;
  const newer = projectReports.find((r) => r.id !== a.id && r.projectId === a.projectId && (r.round ?? -1) > id.round);
  if (newer) return `A newer report (round ${newer.round}) exists for this project.`;
  return undefined;
}
