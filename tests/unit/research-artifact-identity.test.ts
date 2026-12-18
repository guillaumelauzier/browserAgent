import { describe, expect, it } from 'vitest';
import { artifactIdentity, IDENTITY_PROPS, identityAppProperties, staleReportReason, verifyDriveArtifact } from '../../src/research/artifactIdentity';
import type { ArtifactIdentity, ResearchArtifact, ResearchRun } from '../../src/research/types';

const identity: ArtifactIdentity = { projectId: 'p1', artifactId: 'art1', runId: 'run3', round: 3, assignmentId: 'ca3' };
const file = (id: string, props?: Record<string, string>) => ({ id, name: 'R.md', ...(props && { appProperties: props }) });
const labelled = (key: string, over: Partial<ArtifactIdentity> = {}) => identityAppProperties(key, { ...identity, ...over });

describe('Drive artifact identity', () => {
  it('stamps the key, project, report, round and coordinator assignment', () => {
    expect(identityAppProperties('k1', identity)).toEqual({ biaPublishKey: 'k1', biaProject: 'p1', biaArtifact: 'art1', biaRun: 'run3', biaRound: '3', biaAssignment: 'ca3' });
    expect(identityAppProperties('k1', undefined)).toEqual({ biaPublishKey: 'k1' });
    // Google limits each app property (key + value) to 124 bytes: UUID values fit.
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    for (const [k, v] of Object.entries(identityAppProperties(uuid, { projectId: uuid, artifactId: uuid, runId: uuid, round: 10, assignmentId: uuid }))) {
      expect(new TextEncoder().encode(k + v).length).toBeLessThanOrEqual(124);
    }
  });

  it('reads the identity of a report, and none for reports saved before round labels', () => {
    const a: ResearchArtifact = { id: 'art1', projectId: 'p1', kind: 'report', title: 'T', markdown: 'M', runId: 'run3', round: 3, assignmentId: 'ca3', createdAt: 1 };
    expect(artifactIdentity(a)).toEqual(identity);
    expect(artifactIdentity({ ...a, runId: undefined })).toBeUndefined();
  });

  it('verifies only a single file with the same key and identity', () => {
    expect(verifyDriveArtifact({ key: 'k1', identity }, [file('f1', labelled('k1'))], 5)).toMatchObject({ status: 'verified', fileIds: ['f1'], at: 5 });
    // Unrelated files with other keys are ignored.
    expect(verifyDriveArtifact({ key: 'k1', identity }, [file('f0', labelled('k0')), file('f1', labelled('k1'))], 5)).toMatchObject({ status: 'verified', fileIds: ['f1'] });
    // Key-only verification for legacy reports.
    expect(verifyDriveArtifact({ key: 'k1' }, [file('f1', { biaPublishKey: 'k1' })], 5)).toMatchObject({ status: 'verified', detail: expect.stringContaining('before round labels') });
  });

  it('rejects stale rounds, other projects, other reports, other coordinator turns, duplicates and unlabelled files', () => {
    const cases: [Partial<ArtifactIdentity>, string][] = [
      [{ projectId: 'p2' }, 'wrong_project'],
      [{ artifactId: 'art0' }, 'wrong_artifact'],
      [{ runId: 'run2', round: 2 }, 'stale_round'],
      [{ round: 2 }, 'stale_round'],
      [{ runId: 'run2' }, 'stale_round'],
      [{ assignmentId: 'ca2' }, 'wrong_assignment'],
    ];
    for (const [over, status] of cases) expect(verifyDriveArtifact({ key: 'k1', identity }, [file('f1', labelled('k1', over))], 5).status).toBe(status);
    expect(verifyDriveArtifact({ key: 'k1', identity }, [file('f1', labelled('k1')), file('f2', labelled('k1'))], 5)).toMatchObject({ status: 'duplicate', fileIds: ['f1', 'f2'] });
    expect(verifyDriveArtifact({ key: 'k1', identity }, [file('f1')], 5)).toMatchObject({ status: 'unlabelled', fileIds: ['f1'] });
    expect(verifyDriveArtifact({ key: 'k1', identity }, [], 5)).toMatchObject({ status: 'missing', fileIds: [] });
    // A labelled file with another identity is not adopted even without an expected identity mismatch in key.
    expect(verifyDriveArtifact({ key: 'k1', identity }, [file('f1', { ...labelled('k1'), [IDENTITY_PROPS.round]: '03' })], 5).status).toBe('stale_round');
  });

  it('accepts only the report of the project\'s completed final round', () => {
    const a: ResearchArtifact = { id: 'art1', projectId: 'p1', kind: 'report', title: 'T', markdown: 'M', runId: 'run3', round: 3, assignmentId: 'ca3', createdAt: 1 };
    const run: ResearchRun = {
      id: 'run3',
      projectId: 'p1',
      round: 3,
      status: 'completed',
      corrections: 0,
      final: true,
      coordinatorAssignmentId: 'ca3',
      delegation: { assignments: [], done: true, report: 'R', warnings: [] },
      startedAt: 1,
    };
    expect(staleReportReason(a, run, [a])).toBeUndefined();
    expect(staleReportReason({ ...a, runId: undefined }, undefined, [])).toBeUndefined();
    expect(staleReportReason(a, undefined, [a])).toMatch(/no longer exists/);
    expect(staleReportReason(a, { ...run, projectId: 'p2' }, [a])).toMatch(/no longer exists/);
    expect(staleReportReason(a, { ...run, round: 4 }, [a])).toMatch(/labelled round 3, but its run is round 4/);
    expect(staleReportReason(a, { ...run, status: 'coordinating' }, [a])).toMatch(/did not end with the coordinator's report/);
    expect(staleReportReason(a, { ...run, delegation: { assignments: [], done: false, warnings: [] } }, [a])).toMatch(/did not end/);
    expect(staleReportReason(a, { ...run, coordinatorAssignmentId: 'ca4' }, [a])).toMatch(/not written by the coordinator's last turn/);
    expect(staleReportReason(a, run, [a, { ...a, id: 'art2', round: 4 }])).toMatch(/newer report \(round 4\)/);
    // Another project's newer report does not make this one stale.
    expect(staleReportReason(a, run, [a, { ...a, id: 'art2', projectId: 'p2', round: 9 }])).toBeUndefined();
  });
});
