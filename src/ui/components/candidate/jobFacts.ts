/**
 * The owner's facts as the job modules read them (#362, #363). This is the only
 * place where the candidate profile meets job matching and form answers; the
 * job modules cannot read the profile. Pure: nothing is stored or sent.
 */
import { claimFor, type ClaimProblem } from '../../../candidate/facts';
import { words } from '../../../candidate/listing';
import type { CandidateView } from '../../../candidate/service';
import type { DraftLanguage, FactKind } from '../../../candidate/types';
import type { ApprovedDocument, ApprovedFact } from '../../../jobsearch/application/draft';
import { keyForLabel, ownerOnly, type FactKey } from '../../../jobsearch/application/fields';
import { languagesOf } from '../../../jobsearch/listing';
import { fold } from '../../../jobsearch/locale';
import type { MatchFact } from '../../../jobsearch/match';

/** Contact details, wishes and work eligibility are never evidence for a requirement. */
const EVIDENCE: Partial<Record<FactKind, MatchFact['kind']>> = { skill: 'skill', qualification: 'qualification', language: 'language', employment: 'experience', portfolio: 'experience' };

const LANGUAGE_NAMES: Record<string, string[]> = {
  en: ['English', 'Englisch', 'Englischkenntnisse', 'anglais', 'inglese', 'الإنجليزية', 'الانجليزية'],
  de: ['German', 'Deutsch', 'Deutschkenntnisse', 'allemand', 'tedesco', 'الألمانية', 'الالمانية'],
  fr: ['French', 'Französisch', 'Französischkenntnisse', 'français', 'francese', 'الفرنسية'],
  it: ['Italian', 'Italienisch', 'Italienischkenntnisse', 'italien', 'italiano', 'الإيطالية', 'الايطالية'],
  ar: ['Arabic', 'Arabisch', 'arabe', 'arabo', 'العربية'],
};
const NATIVE = /\b(?:native|mother tongue|muttersprach\w*|langue maternelle|lengua materna|nativ[oa])\b/;
const QUALIFIER = /^(?:no|not|without|learning|beginner|kein\w*|ohne|sans|pas de|nessun\w*|sin|لا|بدون)\s/u;
const YEARS = /(\d{1,2})\s*\+?\s*(?:years?|yrs?|jahren?|ans?|annees?|anos?)(?![\p{L}])/gu;
const DETAIL = /\b[ABC][12]\b|\b\d{1,2}\s*\+?\s*(?:years?|yrs?|Jahren?|ans?|années?|años?)(?:\s+(?:of\s+)?(?:experience|Erfahrung|d'expérience|de experiencia))?(?![\p{L}])/giu;
/** Longer pieces are statements, not names of a skill. */
const NAME_WORDS = 4;

const only = <T>(values: readonly T[]): T | undefined => (new Set(values).size === 1 ? values[0] : undefined);

export function matchFacts(view: Pick<CandidateView, 'facts'>): MatchFact[] {
  return view.facts.flatMap((f): MatchFact[] => {
    const kind = EVIDENCE[f.kind];
    if (!kind) return [];
    const texts = Object.values(f.texts).filter((text) => !QUALIFIER.test(fold(text)));
    const flat = fold(texts.join('\n'));
    const base = { id: f.id, kind, verified: !f.problem };
    if (kind === 'language') {
      const known = new Map<string, Set<string>>();
      for (const l of texts.flatMap((t) => languagesOf(t))) known.set(l.code, (known.get(l.code) ?? new Set()).add(l.level ?? ''));
      if (known.size) {
        const native = known.size === 1 && NATIVE.test(flat);
        return [...known].map(([code, levels]) => {
          const level = only([...levels].filter(Boolean)) ?? (native ? 'native' : undefined);
          return { ...base, value: LANGUAGE_NAMES[code]![0]!, aliases: LANGUAGE_NAMES[code]!.slice(1), ...(level && { level }) };
        });
      }
    }
    // "Python, 5 years" names a skill; "Ran the Python course for Example Ltd" only mentions one.
    const names = kind === 'experience' ? [] : texts.flatMap((t) => t.split(/[,;|•·():]|\s[–-]\s/)).map((p) => p.replace(DETAIL, ' ').replace(/\s+/g, ' ').trim()).filter((p) => /\p{L}/u.test(p) && p.split(' ').length <= NAME_WORDS);
    const years = kind === 'experience' ? undefined : only([...flat.matchAll(YEARS)].map((m) => Number(m[1])));
    const [value = '', ...aliases] = [...new Set(names)];
    // A duration in a multi-skill fact cannot be attributed to all the named skills.
    const distinctWithinWording = texts.some((text) => text.split(/[,;|•·]/)
      .map((part) => part.replace(DETAIL, '').trim()).filter((part) => /\p{L}/u.test(part)).length > 1);
    return [{ ...base, value, aliases, keywords: [...words(texts.join('\n'))].filter((w) => /\p{L}/u.test(w)), ...(years && !distinctWithinWording && { years }) }];
  });
}

export type AnswerProblem = ClaimProblem | 'owner_answers' | 'no_label';

export interface FormAnswers {
  facts: ApprovedFact[];
  documents: ApprovedDocument[];
  /** Facts permitted for forms that cannot be used as an answer now, and why. */
  open: { factId: string; problem: AnswerProblem }[];
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[\d\s().-]{7,}$/;

/** A bare address or number needs no label. */
function bareKey(text: string): FactKey | undefined {
  if (EMAIL.test(text)) return 'email';
  if (PHONE.test(text)) return 'phone';
  // "City: Zurich" also parses as an address, with the scheme "city:".
  if (!/^https?:\/\/\S+$/i.test(text)) return undefined;
  try {
    const host = new URL(text).hostname.replace(/^www\./, '');
    return host === 'github.com' ? 'github' : /(?:^|\.)linkedin\.com$/.test(host) ? 'linkedin' : 'website';
  } catch {
    return undefined;
  }
}

/**
 * Answers the owner approved for application forms: every one passes
 * `claimFor`, the profile's own gate. A form asks for a value, so a fact
 * answers one only as "Label: answer" or as a bare contact detail.
 */
export function formAnswers(view: Pick<CandidateView, 'facts' | 'attachments'>, language: DraftLanguage, today: string): FormAnswers {
  const out: FormAnswers = { facts: [], documents: [], open: [] };
  for (const f of view.facts.filter((x) => x.uses.includes('application_form'))) {
    const claim = claimFor(f, 'application_form', language, view.attachments, today);
    if ('problem' in claim) {
      out.open.push({ factId: f.id, problem: claim.problem });
      continue;
    }
    const bare = f.kind === 'contact' || f.kind === 'portfolio' ? bareKey(claim.text) : undefined;
    const [, label, answer] = /^([^:]{2,80}):\s+(\S.*)$/.exec(claim.text) ?? [];
    if (f.kind === 'work_eligibility' || f.kind === 'compensation' || (label && ownerOnly({ label, kind: 'text' }))) out.open.push({ factId: f.id, problem: 'owner_answers' });
    else if (!bare && !answer) out.open.push({ factId: f.id, problem: 'no_label' });
    else {
      const key = bare ?? keyForLabel(label!);
      out.facts.push({ id: f.id, ...(key && { key }), ...(!bare && { questions: [label!] }), value: bare ? claim.text : answer!, source: `Your fact, effective ${f.effectiveDate}`, approved: true });
    }
  }
  // A changed or missing file is not the version the owner approved.
  out.documents = view.attachments.filter((a) => a.status === 'current').map((a) => ({ id: a.id, kind: a.kind, name: a.name, version: String(a.version), sha256: a.sha256, approved: true }));
  return out;
}
