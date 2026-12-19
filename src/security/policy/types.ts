export type RiskLevel = 'low' | 'sensitive' | 'blocked';

export interface RiskAssessment {
  level: RiskLevel;
  reasons: string[];
}

/**
 * A per-domain permission profile (M5 phase 5.4). Profiles only ever tighten
 * the global policy, never relax it:
 *  read_only       — on matching pages, actions that change the page (click,
 *                    type, select, check, pressKey, clickAt) are blocked;
 *                    reading, scrolling, waiting and navigating stay allowed;
 *  approve_changes — the same page-changing actions always need a person's
 *                    approval, whatever the execution mode.
 * `domain` is a hostname or `*.host`, matched like the global domain lists.
 */
export type DomainProfileMode = 'read_only' | 'approve_changes';

export interface DomainProfile {
  domain: string;
  mode: DomainProfileMode;
}
