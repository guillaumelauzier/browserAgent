import type { BusinessWorkbench, CaptureRequest, ExtractRequest } from '../../business/workbench';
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
  | ({ type: 'businessIndividualReview'; requested: boolean } & CompanyScope);

type Returns<K extends keyof BusinessWorkbench> = Awaited<ReturnType<BusinessWorkbench[K]>>;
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
}
