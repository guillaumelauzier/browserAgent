import type { BusinessWorkbench, CaptureRequest, ExtractRequest } from '../../business/workbench';
import type { BusinessDirectory } from '../../business/sheets/directory';
import type { MarketBrief, MarketDecision } from '../../business/sheets/market';
import type { View } from '../../business/sheets/views';
import type { DecisionInput } from '../../business/registry/queue';

type CompanyScope = { ventureId: string; companyId: string };

export type BusinessRequest =
  | { type: 'businessVentures' }
  | { type: 'businessCreateVenture'; name: string }
  | { type: 'businessVenture'; ventureId: string }
  | ({ type: 'businessCompany' } & CompanyScope)
  | { type: 'businessAddCompany'; ventureId: string; input: Parameters<BusinessWorkbench['addCompany']>[1] }
  | { type: 'businessRemove'; ventureId: string; companyId?: string }
  | ({ type: 'businessCapture'; input: CaptureRequest } & CompanyScope)
  | ({ type: 'businessRegistry'; input: ExtractRequest } & CompanyScope)
  | ({ type: 'businessDecide'; input: Omit<DecisionInput, 'reviewerRole'> } & CompanyScope)
  | ({ type: 'businessIndividualReview'; requested: boolean } & CompanyScope)
  | { type: 'businessMarket'; ventureId: string }
  | { type: 'businessBrief'; ventureId: string; input: MarketBrief }
  | ({ type: 'businessMarketDecision'; digest: string; verdict: MarketDecision['verdict'] } & CompanyScope)
  | { type: 'businessConnectDirectory'; ventureId: string; view: View; url: string }
  | { type: 'businessDisconnectDirectory'; ventureId: string; view: View }
  | { type: 'businessPreviewDirectory'; ventureId: string; view: View }
  | { type: 'businessApplyDirectory'; ventureId: string; view: View; hash: string }
  | { type: 'businessReconcileDirectory'; ventureId: string; view: View }
  | { type: 'businessGiveUpDirectory'; ventureId: string; view: View; accepted: boolean };

type Returns<K extends keyof BusinessWorkbench> = Awaited<ReturnType<BusinessWorkbench[K]>>;
type DirectoryReturns<K extends keyof BusinessDirectory> = Awaited<ReturnType<BusinessDirectory[K]>>;
export interface BusinessResponseMap {
  businessVentures: Returns<'ventures'>;
  businessVenture: Returns<'get'>;
  businessCompany: Returns<'view'>;
  businessCreateVenture: Returns<'createVenture'>;
  businessAddCompany: Returns<'addCompany'>;
  businessRemove: Returns<'remove'>;
  businessCapture: Returns<'capture'>;
  businessRegistry: Returns<'registry'>;
  businessDecide: Returns<'decision'>;
  businessIndividualReview: Returns<'individualReview'>;
  businessMarket: DirectoryReturns<'view'>;
  businessBrief: DirectoryReturns<'brief'>;
  businessMarketDecision: DirectoryReturns<'decide'>;
  businessConnectDirectory: DirectoryReturns<'link'>;
  businessDisconnectDirectory: DirectoryReturns<'unlink'>;
  businessPreviewDirectory: DirectoryReturns<'preview'>;
  businessApplyDirectory: DirectoryReturns<'apply'>;
  businessReconcileDirectory: DirectoryReturns<'reconcile'>;
  businessGiveUpDirectory: DirectoryReturns<'giveUp'>;
}
