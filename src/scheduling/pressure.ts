import type { ResourceMonitor, ResourceSample } from '../research/loop/resourceMonitor';
import type { Pressure } from './types';

/** The levels at which the resource monitor (audit item 69) warns the owner, and any research tab Chrome discarded to save memory. */
export function pressureOf(s: ResourceSample | undefined): Pressure {
  if (!s) return 'normal';
  return (s.heap?.percent ?? 0) >= 80 || (s.eventLoopLagMs ?? 0) >= 250 || s.tabs.loopBoundDiscarded > 0 ? 'high' : 'normal';
}

/** Pressure as of the monitor's last sample; asks for a new one, which the monitor takes at most once per interval. */
export const monitorPressure = (m: Pick<ResourceMonitor, 'latest' | 'request'>) => (): Pressure => {
  void m.request('reads').catch(() => undefined);
  return pressureOf(m.latest());
};
