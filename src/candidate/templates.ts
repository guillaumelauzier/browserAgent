import type { DraftLanguage, FactKind } from './types';

/**
 * Fixed wording of a draft. It must state nothing about the candidate: every
 * such statement comes from a verified fact. The letter leaves the closing
 * name to the owner, because a typed name is a signature.
 */
export interface DraftTemplate {
  headings: Record<FactKind, string>;
  greeting: string;
  applying: (role: string, employer: string) => string;
  facts: string;
  closing: string;
}

export const TEMPLATES: Record<DraftLanguage, DraftTemplate> = {
  en: {
    headings: { contact: 'Contact', employment: 'Experience', skill: 'Skills', qualification: 'Qualifications', portfolio: 'Portfolio', language: 'Languages', location: 'Location', work_eligibility: 'Work eligibility', compensation: 'Compensation' },
    greeting: 'Dear hiring team,',
    applying: (r, e) => `I would like to apply for the position of ${r} at ${e}.`,
    facts: 'From my background:',
    closing: 'I would welcome a conversation about the role.',
  },
  fr: {
    headings: { contact: 'Coordonnées', employment: 'Expérience', skill: 'Compétences', qualification: 'Formation et qualifications', portfolio: 'Réalisations', language: 'Langues', location: 'Lieu', work_eligibility: 'Autorisation de travail', compensation: 'Rémunération' },
    greeting: 'Madame, Monsieur,',
    applying: (r, e) => `Je souhaite poser ma candidature au poste de ${r} chez ${e}.`,
    facts: 'Extraits de mon parcours :',
    closing: 'J’aimerais échanger avec vous au sujet du poste.',
  },
  es: {
    headings: { contact: 'Contacto', employment: 'Experiencia', skill: 'Competencias', qualification: 'Formación y títulos', portfolio: 'Portafolio', language: 'Idiomas', location: 'Ubicación', work_eligibility: 'Permiso de trabajo', compensation: 'Remuneración' },
    greeting: 'Estimado equipo de selección:',
    applying: (r, e) => `Deseo presentar mi candidatura al puesto de ${r} en ${e}.`,
    facts: 'De mi trayectoria:',
    closing: 'Me gustaría conversar con ustedes sobre el puesto.',
  },
  de: {
    headings: { contact: 'Kontakt', employment: 'Berufserfahrung', skill: 'Kenntnisse', qualification: 'Ausbildung und Qualifikationen', portfolio: 'Arbeitsproben', language: 'Sprachen', location: 'Ort', work_eligibility: 'Arbeitserlaubnis', compensation: 'Vergütung' },
    greeting: 'Guten Tag,',
    applying: (r, e) => `hiermit bewerbe ich mich auf die Stelle „${r}“ bei ${e}.`,
    facts: 'Aus meinem Werdegang:',
    closing: 'Über ein Gespräch zu der Stelle würde ich mich freuen.',
  },
  it: {
    headings: { contact: 'Contatti', employment: 'Esperienza', skill: 'Competenze', qualification: 'Formazione e qualifiche', portfolio: 'Portfolio', language: 'Lingue', location: 'Località', work_eligibility: 'Autorizzazione al lavoro', compensation: 'Retribuzione' },
    greeting: 'Gentile team di selezione,',
    applying: (r, e) => `Desidero candidarmi per la posizione di ${r} presso ${e}.`,
    facts: 'Dal mio percorso professionale:',
    closing: 'Sarei lieto di discutere la posizione con voi.',
  },
  ar: {
    headings: { contact: 'بيانات الاتصال', employment: 'الخبرة المهنية', skill: 'المهارات', qualification: 'المؤهلات', portfolio: 'نماذج الأعمال', language: 'اللغات', location: 'الموقع', work_eligibility: 'أهلية العمل', compensation: 'التعويضات' },
    greeting: 'فريق التوظيف المحترم،',
    applying: (r, e) => `أرغب في التقدم لشغل وظيفة ${r} لدى ${e}.`,
    facts: 'من خبراتي ومؤهلاتي:',
    closing: 'أتطلع إلى فرصة مناقشة هذه الوظيفة معكم.',
  },
};
