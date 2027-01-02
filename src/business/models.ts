import { BUSINESS_MODELS, type BusinessModel } from './types';

const labels: Record<BusinessModel, readonly string[]> = {
  subscription: ['subscription', 'subscription based', 'abonnement', 'abonnementmodell', 'abbonamento', 'suscripción'],
  software_as_a_service: ['saas', 'software as a service', 'logiciel en tant que service'],
  usage_based: ['usage based', 'pay per use', 'pay as you go', 'à l’usage', 'nutzungsabhängig', 'a consumo'],
  licensing: ['licensing', 'software licensing', 'licence', 'lizenzierung', 'licenza', 'licenciamiento'],
  marketplace: ['marketplace', 'online marketplace', 'place de marché', 'marktplatz', 'mercato online'],
  professional_services: ['professional services', 'consulting', 'conseil', 'beratung', 'consulenza', 'consultoría'],
  retail: ['retail', 'vente au détail', 'einzelhandel', 'vendita al dettaglio', 'venta minorista'],
  advertising: ['advertising', 'publicité', 'werbung', 'pubblicità', 'publicidad'],
  freemium: ['freemium'],
  hardware_sales: ['hardware sales', 'vente de matériel', 'hardwareverkauf', 'vendita hardware'],
};

const key = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/[-_’']/g, ' ').replace(/\s+/g, ' ');
const codes = new Map(BUSINESS_MODELS.flatMap((model) => [model, ...labels[model]].map((label) => [key(label), model] as const)));

/** An explicit label in a company statement or a venture brief. */
export const businessModel = (value: string): BusinessModel | undefined => codes.get(key(value));
