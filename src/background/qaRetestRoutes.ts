import type { RetestService } from '../qa/retest/RetestService';
import type { UiRequest } from '../shared/types/messages';
import type { QaRetestRequest, QaRetestResponseMap } from '../shared/types/qaRetestMessages';

export const isQaRetestRequest = (req: UiRequest): req is QaRetestRequest => req.type.startsWith('qaRetest');

/** Retests of QA findings (#357). The service checks every value. */
export async function routeQaRetest(req: QaRetestRequest, s: RetestService): Promise<QaRetestResponseMap[QaRetestRequest['type']]> {
  switch (req.type) {
    case 'qaRetestState':
      return s.state();
    case 'qaRetestDetail':
      return s.detail(req.runId);
    case 'qaRetestSaveProject':
      await s.saveProject(req.runId, req.project);
      return null;
    case 'qaRetestSaveConditions':
      await s.saveConditions(req.runId, req.conditions);
      return null;
    case 'qaRetestPlan':
      return s.plan(req.input);
    case 'qaRetestStart':
      return s.start(req.input, req.digest, req.confirmChanges === true);
    case 'qaRetestBuild':
      return s.buildNotified({ projectKey: req.projectKey, build: req.build });
    case 'qaRetestStop':
      await s.stop();
      return null;
    case 'qaRetestAllow':
      await s.allow();
      return null;
    case 'qaRetestRecord':
      return s.record(req.runId, req.fingerprint, req.requestId, req.result);
    case 'qaRetestCompare':
      return s.compare(req.before, req.after);
    case 'qaRetestSaveComparison':
      return s.saveComparison(req.before, req.after);
    case 'qaRetestPortfolio':
      return s.portfolio();
  }
}
