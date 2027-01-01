import { useCallback, useEffect, useState } from 'react';
import { browserForm } from '../../../jobsearch/application/browserForm';
import { ApplicationLedger, type ApplicationRecord } from '../../../jobsearch/application/submission';
import type { FormPort } from '../../../jobsearch/application/draft';
import { request } from '../../api/client';

const dispatchKey = (id: string) => `jobApplicationDispatch:${id}`;
let shared: ApplicationLedger | undefined;
/** One ledger per panel; the lock keeps panels of several windows apart. */
export const applicationLedger = (): ApplicationLedger =>
  (shared ??= new ApplicationLedger(chrome.storage.local, Date.now, () => crypto.randomUUID(),
    async (fn) => await navigator.locks.request('jobApplications', fn), {
      run: <T,>(id: string, fn: () => Promise<T>) => navigator.locks.request(dispatchKey(id), fn),
      active: async (id) => (await navigator.locks.query()).held?.some((lock) => lock.name === dispatchKey(id)) ?? false,
    }));

/** The page in a tab. What it holds stays out of the timeline and the logs. */
export const pageInTab = (tabId: number): FormPort => browserForm((action) => request({ type: 'executeAction', action, initiator: 'user', confidential: true }), tabId);

export interface Applications {
  records: ApplicationRecord[];
  /** Jobs the owner applied to, or may have. */
  applied: string[];
  error: string;
  reload: () => Promise<void>;
}

export function useApplications(): Applications {
  const [state, setState] = useState<Omit<Applications, 'reload'>>({ records: [], applied: [], error: '' });
  const reload = useCallback(async () => {
    try {
      const ledger = applicationLedger();
      setState({ records: await ledger.list(), applied: await ledger.appliedKeys(), error: '' });
    } catch (e) {
      setState({ records: [], applied: [], error: e instanceof Error ? e.message : 'The application records could not be read.' });
    }
  }, []);
  useEffect(() => void reload(), [reload]);
  return { ...state, reload };
}
