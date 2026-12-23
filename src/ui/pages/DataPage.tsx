import { useEffect, useState } from 'react';
import type { TableSourceRef } from '../../integrations/table/types';
import { ACTIVE_JOB_STATUSES } from '../../jobs/types';
import { request } from '../api/client';
import { useBackground } from '../hooks/useBackground';
import { Badge, Button, Card } from '../components/primitives';
import { JobCard, jobStatusLabel, jobStatusTone } from '../components/data/JobCard';
import { JobSetup } from '../components/data/JobSetup';
import { JobSources } from '../components/data/JobSources';
import { SourcePicker } from '../components/data/SourcePicker';

/** Row-by-row work over Google Sheets or local CSV tables. */
export function DataPage() {
  const { jobs, refreshJobs } = useBackground();
  const [source, setSource] = useState<TableSourceRef | null>(null);
  const [shownId, setShownId] = useState<string | null>(null);

  const live = jobs.find((j) => ACTIVE_JOB_STATUSES.includes(j.status) || j.status === 'paused');
  // Keep showing a job after it finishes, until "New job".
  useEffect(() => {
    if (live && shownId !== live.id) setShownId(live.id);
  }, [live, shownId]);
  const shown = (shownId && jobs.find((j) => j.id === shownId)) || live;

  return (
    <div className="page">
      {shown && (
        <>
          <JobCard job={shown} />
          {!ACTIVE_JOB_STATUSES.includes(shown.status) && shown.status !== 'paused' && (
            <div className="row end">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setShownId(null);
                  setSource(null);
                }}
              >
                New job
              </Button>
            </div>
          )}
        </>
      )}
      {!live && !shown && (source ? <JobSetup source={source} onCancel={() => setSource(null)} /> : <SourcePicker onPick={setSource} />)}
      {jobs.length > 0 && (
        <Card title="Jobs">
          <ul className="task-list">
            {jobs.map((j) => (
              <li key={j.id} className="task-row">
                <button type="button" className="task-row-main" onClick={() => setShownId(j.id)}>
                  <span className="truncate">{j.name}</span>
                  <span className="muted small">
                    {new Date(j.createdAt).toLocaleString()} · {j.stats.done}/{j.stats.total} done
                  </span>
                </button>
                <Badge tone={jobStatusTone(j.status)}>{jobStatusLabel(j.status)}</Badge>
                {!ACTIVE_JOB_STATUSES.includes(j.status) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="Delete job"
                    onClick={() => {
                      if (shownId === j.id) setShownId(null);
                      void request({ type: 'jobDelete', id: j.id }).then(refreshJobs);
                    }}
                  >
                    ×
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <JobSources />
    </div>
  );
}
