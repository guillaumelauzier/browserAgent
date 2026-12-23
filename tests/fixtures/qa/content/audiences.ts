/** Synthetic audiences for the content review (#353). They describe a visitor's task, not a person. */
import type { AudienceProfile } from '../../../../src/qa/content/contract';

export const OPS: AudienceProfile = {
  id: 'ops-lead',
  label: 'Operations lead comparing tools',
  version: 'icp-3',
  locale: 'en-US',
  stage: 'comparing',
  goals: [{ id: 'g-price', topic: 'price', text: 'Know what it costs per month before talking to anyone', terms: [] }],
  objections: [
    { id: 'o-effort', topic: 'effort', text: 'Switching will take weeks', terms: [] },
    { id: 'o-commitment', topic: 'commitment', text: 'We may be locked in', terms: [] },
  ],
  vocabulary: { uses: ['invoice', 'approval'], avoids: [{ word: 'synergy' }, { word: 'webhook', instead: 'automatic update' }] },
};

export const SECURITY: AudienceProfile = {
  id: 'security-reviewer',
  label: 'IT security reviewer',
  version: 'icp-7',
  locale: 'en-GB',
  stage: 'exploring',
  goals: [{ id: 'g-security', topic: 'security', text: 'Check how customer data is protected', terms: [] }],
  objections: [
    { id: 'o-credibility', topic: 'credibility', text: 'Claims are not backed by anything', terms: [] },
    { id: 'o-support', topic: 'support', text: 'Nobody answers when something breaks', terms: [] },
  ],
  vocabulary: { uses: ['webhook', 'audit log'], avoids: [] },
};

export const FREELANCER: AudienceProfile = {
  id: 'freelancer',
  label: 'Freelancer ready to sign up',
  locale: 'en-US',
  stage: 'ready',
  goals: [{ id: 'g-invoice', topic: 'capability', text: 'Send an invoice today', terms: ['invoice', 'invoices', 'invoicing'] }],
  objections: [{ id: 'o-commitment', topic: 'commitment', text: 'Another subscription that is hard to cancel', terms: [] }],
  vocabulary: { uses: ['client'], avoids: [{ word: 'procurement' }] },
};

export const AUDIENCES = { ops: OPS, security: SECURITY, freelancer: FREELANCER } as const;
export type AudienceKey = keyof typeof AUDIENCES;
