export type RiskLevel = 'low' | 'sensitive' | 'blocked';

export interface RiskAssessment {
  level: RiskLevel;
  reasons: string[];
}
