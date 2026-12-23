import { scrubSecrets } from '../security/credentials';

/**
 * Content that is never a candidate fact (#342): voluntary demographic
 * answers, credentials, identity documents and signatures. The structural
 * guard is that no fact kind exists for them; these patterns catch the usual
 * ways of writing them inside another kind. They need a labelled or
 * first-person statement, so "Disability services coordinator" or "race
 * condition debugging" stay valid facts.
 */
export type RefusedCategory = 'demographic' | 'credential' | 'identity_document' | 'signature';

export const REFUSED_TEXT: Record<RefusedCategory, string> = {
  demographic: 'Voluntary demographic answers are not kept as candidate facts. Give them yourself, on the form, if you choose to.',
  credential: 'Credentials are not kept as candidate facts.',
  identity_document: 'Identity documents and their numbers are not kept as candidate facts.',
  signature: 'Signatures are not kept as candidate facts. Sign yourself.',
};

/** Lower case, without accents or invisible characters, so neither hides a word from the patterns. */
const plain = (s: string) => s.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').replace(/[‘’]/g, "'").toLowerCase();

const IS = String.raw`\s*(?:[:=]|\s[–-]\s|\bis\b|\best\b|\bes\b|\bist\b)\s*\S`;
const DEMOGRAPHIC_LABEL = new RegExp(
  String.raw`\b(?:gender(?: identity)?|sex|pronouns|race|ethnicity|ethnic (?:origin|group|background)|religion|sexual orientation|disability(?: status)?|veteran status|marital status|date of birth|birth ?date|dob|age` +
    String.raw`|genre|sexe|origine ethnique|orientation sexuelle|handicap|situation de famille|etat civil|date de naissance` +
    String.raw`|genero|sexo|raza|etnia|orientacion sexual|discapacidad|estado civil|fecha de nacimiento|edad` +
    String.raw`|geschlecht|ethnische herkunft|sexuelle orientierung|behinderung|familienstand|geburtsdatum|alter)${IS}`,
);
const DEMOGRAPHIC_TERM = String.raw`(?:disabled|gay|lesbian|bisexual|heterosexual|transgender|non-?binary|male|female|hispanic|latin[oax]|black|white|asian|christian|muslim|jewish|hindu|buddhist|atheist|pregnant|married|divorced|widowed|(?:protected |disabled )?veteran)`;
const DEMOGRAPHIC_SELF = new RegExp(String.raw`^${DEMOGRAPHIC_TERM}[.!]?$|\bi(?: am|'m| identify as)\s+(?:an?\s+)?${DEMOGRAPHIC_TERM}(?=\s*(?:[.,;!]|$))`);
const CREDENTIAL = new RegExp(String.raw`\b(?:password|passcode|passphrase|pin(?: code)?|security answer|mother'?s maiden name|cvv|otp|recovery code|mot de passe|contrasena|passwort|kennwort)${IS}`);
const IDENTITY = new RegExp(
  String.raw`\b(?:passport|social security|ssn|national id(?:entity)?|identity card|id card|driv(?:er|ing)(?:'?s)? licen[cs]e|passeport|carte d'identite|permis de conduire|securite sociale|pasaporte|dni|nie|reisepass|personalausweis|sozialversicherungsnummer|fuhrerschein)` +
    String.raw`(?:\s*(?:no|nr|number|num|numero|nummer))?\s*[.:=#]?\s*[a-z]{0,3}\d[\d -]{4,}|\b\d{3}-\d{2}-\d{4}\b`,
);
const SIGNATURE = /\bsignature\s*[:=]|^(?:signed|signe|firmado|unterschrift|gezeichnet)(?: by)?\s*[:=]|^\/s\/|data:image\/|<svg/;

/** The refused category this text states, or undefined. */
export function refusedCategory(text: string): RefusedCategory | undefined {
  const t = plain(text);
  if (DEMOGRAPHIC_LABEL.test(t) || DEMOGRAPHIC_SELF.test(t)) return 'demographic';
  if (IDENTITY.test(t)) return 'identity_document';
  if (SIGNATURE.test(t)) return 'signature';
  // The shared scrubber reads "Basic knowledge" as an authorization header; an ordinary word after it is not one.
  const s = text.replace(/\b(?:bearer|basic|token)\s+(?=[a-z]+(?:[\s,.;:)]|$))/gi, '');
  if (CREDENTIAL.test(t) || scrubSecrets(s) !== s) return 'credential';
  return undefined;
}

/** File names that announce an identity scan, a signature or a credential. */
export function refusedFileName(name: string): RefusedCategory | undefined {
  const t = plain(name).replace(/[\s._-]+/g, ' ');
  if (/\b(?:passport|passeport|pasaporte|reisepass|personalausweis|(?:id|identity) (?:card|scan|document)|carte (?:d'?)? ?identite|driv\w* licen[cs]e|permis de conduire|fuhrerschein|ssn)\b/.test(t)) return 'identity_document';
  if (/\b(?:signature|unterschrift|firma escaneada)\b/.test(t)) return 'signature';
  if (/\b(?:passwords?|credentials|recovery codes|mot de passe|contrasena|passwort)\b/.test(t)) return 'credential';
  return undefined;
}

/** Whether listing text touches these topics at all (broad): no question ever invites the owner to answer them. */
export function mentionsRefusedTopic(text: string): boolean {
  return /password|passcode|\bpin\b|mot de passe|contrasena|passwort|kennwort|credential|login|bank|iban|credit card|passport|passeport|pasaporte|reisepass|ausweis|identity|\bid card|social security|\bssn\b|licen[cs]e number|signature|unterschrift|gender|\bsex|\brace\b|ethnic|religio|disab|handicap|veteran|marital|pregnan|date of birth|birth ?date|naissance|nacimiento|geburtsdatum|geschlecht|behinderung/.test(plain(text));
}
