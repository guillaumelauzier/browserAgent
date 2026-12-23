/**
 * English wording rules (#353). Rules of thumb: they can miss a problem worded
 * another way and can flag an honest sentence, so nothing found with them is
 * more than a hypothesis. A new language needs its own file and its own tests.
 */
import type { Topic } from './contract';

const re = (source: string) => new RegExp(source, 'giu');

/** `never`, `no` or `not` shortly before a match turns it around: "No setup fee applies". */
const NEGATED = /(?:\b(?:no|not|never|without|zero)\b|n[’']t\b)(?:\s+\S+){0,2}\s*$/i;

/** First match of `pattern` that is not negated. */
export function found(pattern: RegExp, text: string): boolean {
  for (const m of text.matchAll(pattern)) if (!NEGATED.test(text.slice(0, m.index))) return true;
  return false;
}

export const SUPERLATIVE = re(String.raw`\bthe best\b(?!\s+(?:time|way|moment|practice|before|fit|place|part|day))|\bbest[- ]in[- ]class\b|#1\b|\bnumber one\b|\bworld[- ]class\b|\b(?:market|industry|world)[- ]leading\b|\bleading\s+(?:provider|platform|software|solution|choice)\b|\b(?:unrivall?ed|unmatched|unbeatable|unparalleled|revolutionary)\b|\bmost\s+(?:advanced|trusted|powerful|popular|reliable|loved)\b|\bthe\s+(?:fastest|easiest|cheapest|safest|smartest|simplest)\b|\bworld[’']s\s+(?:first|best|most|leading|fastest)\b`);

const PEOPLE = '(?:customers|users|clients|teams|companies|businesses|students|people|members|subscribers|downloads|developers|brands|stores|reviews)';
export const CLAIM_NUMBER = re(String.raw`\b\d+(?:[.,]\d+)?\s?%(?!\s*(?:off|discount|vat|tax))|\b\d+(?:\.\d+)?\s?(?:x|times)\s+(?:faster|more|better|cheaper|less|higher)\b|\b\d[\d.,]*\s?(?:k|m|million|thousand)?\+?\s+(?:\p{L}+\s+)?${PEOPLE}\b(?=[^.]*(?:$|[.!]))|\brated\s+\d(?:\.\d)?\b|\b\d(?:\.\d)?\s?(?:/|out of)\s?5\b`);
export const NAMED_SOURCE = re(String.raw`\b(?:source|according to|survey of|study by|measured (?:by|on|in)|based on|audited by)\b`);

export const VAGUE_PROOF = re(String.raw`\b(?:trusted|loved|used|chosen|recommended)\s+by\s+(?:the\s+)?(?:leading|top|thousands|millions|hundreds|many|companies|teams|businesses|professionals|experts|brands|people|everyone)\b|\b(?:studies|research|science)\s+(?:shows?|proves?|says?)\b|\bexperts\s+(?:agree|say|recommend)\b|\b(?:scientifically|clinically)\s+proven\b|\bproven\s+(?:results|track record)\b|\baward[- ]winning\b|\bguaranteed\s+results\b`);

export const CERTIFICATE = re(String.raw`\bISO(?:/IEC)?\s?\d{4,5}\b|\bSOC\s?[123]\b|\bPCI[- ]DSS\b|\bCyber Essentials\b|\bB Corp\b|\bFedRAMP\b|\bHITRUST\b`);

export const URGENCY = re(String.raw`\bonly\s+\d+\s+(?:\p{L}+\s+)?(?:left|remaining|available)\b|\b(?:ends?|clos(?:e|es|ing)|expires?)\s+(?:today|tonight|soon|at midnight|in\s+\d+\s+(?:minutes?|hours?))\b|\blast chance\b|\bhurry\b|\bact now\b|\bflash sale\b|\blimited[- ]time\b|\bwhile\s+(?:stocks?|supplies)\s+lasts?\b|\b\d+\s+(?:people|others|visitors)\s+(?:are\s+)?(?:viewing|looking|watching)\b`);

export const CONTINUITY = re(String.raw`\b(?:automatically|auto)[- ]?\s*(?:renews?|renewed|charged?|billed|converts?|continues?)\b|\b(?:renews?|renewed|charged|billed|converts?|continues?)\s+automatically\b|\b(?:card|you)\s+(?:is|are|will be)\s+(?:charged|billed)\b[^.]*\b(?:after|once|when|unless|until)\b|\bunless you cancel\b|\bcancel\s+by\s+(?:phone|post|letter|fax)\b`);

const COST = '(?:fees?|charges?|shipping|delivery|tax(?:es)?|vat)';
export const EXTRA_COST = re(String.raw`\b${COST}\b[^.]{0,25}\b(?:apply|applies|extra|added|not included|excluded)\b|(?:\bexcluding|\bexcl\.?|\bplus|\+)\s*(?:setup\s+|set-up\s+)?${COST}\b|\badditional\s+(?:fees|charges|costs)\b`);

export const SHAMING = /^\s*no\b[\s,.!–—-]*(?:thanks|thank you)?[\s,.!–—-]*\bi\b(?![^.]*\balready\b)|^\s*i\s+(?:don[’']t|do not)\s+(?:want|like|need|care)\b|\bi(?:[’']d| would)\s+rather\b|\bi\s+(?:hate|prefer\s+(?:paying|to pay|losing))\b/iu;

export const CONSENT = /\b(?:offers?|news|newsletters?|marketing|partners?|promotions?|promotional|updates|subscribe|agree|consent|share)\b/iu;

export const SENSITIVE_FIELD = /\b(?:phone|mobile|telephone|date of birth|birthday|age|gender|revenue|turnover|income|salary|budget|company size|number of employees|(?:home|postal|street)\s+address|tax|passport|social security)\b/iu;

export const TRUST = re(String.raw`\b(?:privacy|refund|money[- ]back|guarantee|secure|security|encrypt(?:ed|ion)|terms|imprint|data protection|gdpr)\b`);
export const LOGIN = /^(?:log|sign)[ -]?in\b|^my account$/iu;
const ACTION = /^(?:get|start|try|buy|book|sign up|join|request|order|subscribe|download|create|register)\b/iu;
export const isAction = (text: string) => ACTION.test(text) && !LOGIN.test(text);

/** What answers a need when the audience gives no words of its own. `credibility` is judged on proof, `capability` only on the audience's words. */
export const TOPIC_WORDS: Record<Exclude<Topic, 'price' | 'credibility' | 'capability'>, RegExp> = {
  security: re(String.raw`\bencrypt(?:ed|ion|s)?\b|\bISO(?:/IEC)?\s?27001\b|\bSOC\s?2\b|\bgdpr\b|\bdata protection\b|\btwo-factor\b|\bsingle sign-on\b|\bpenetration test|\baudit logs?\b|\bdata (?:is|are) (?:stored|deleted|protected)\b`),
  effort: re(String.raw`\b(?:migrat(?:e|es|ion)|import)\b|\bset[- ]?up\s+(?:takes|in|is)\b|\bin\s+(?:a|an|one|\d+|a few)\s+(?:minutes?|hours?|afternoon|day|days|weekend)\b|\bno\s+(?:code|coding|installation)\b|\bintegrates?\s+(?:in|with)\b|\bswitching\s+(?:takes|is)\b`),
  commitment: re(String.raw`\bcancel|\brefund|\bmoney[- ]back\b|\bno\s+(?:contract|commitment)\b|\bmonth[- ]to[- ]month\b|\bfree trial\b`),
  support: re(String.raw`\bwe\s+(?:reply|respond|answer)\b|\bresponse time\b|\b(?:email|phone|chat|live)\s+(?:support|chat)\b|\bsupport\s+(?:team|hours|is)\b|\b(?:chat|talk|speak)\s+(?:with|to)\b|\bhelp ?desk\b|\bcontact us\b`),
};

const CURRENCY = String.raw`(?:[$€£¥]|\b(?:USD|EUR|GBP|CHF|CAD|AUD|JPY)\b)`;
export const PRICE = new RegExp(String.raw`${CURRENCY}\s?\d[\d.,]*|\b\d[\d.,]*\s?${CURRENCY}|\bfree\s+(?:plan|forever|of charge)\b`, 'iu');

export type Ask = 'read' | 'contact' | 'sign-up' | 'buy';
/** What a call to action asks of the visitor; undefined when the words do not say. */
export function askOf(text: string): Ask | undefined {
  if (/\b(?:buy|purchase|order|check ?out|pay)\b/iu.test(text)) return 'buy';
  if (/\b(?:contact|talk|call|book|ask|question|message)\b/iu.test(text)) return 'contact';
  if (/^(?:learn|read|see|watch|view|explore|compare|discover|browse|find out)\b|\b(?:how it works|docs|tour|example)\b/iu.test(text)) return 'read';
  if (/^(?:start|try|join|register|subscribe|get|create)\b|\b(?:sign up|trial|account)\b/iu.test(text)) return 'sign-up';
  return undefined;
}

const FUNCTION_WORDS = new Set('the and your you with for of to our that this is are we it from a an in on at by or be can not have has what how when'.split(' '));
/** Function words that no large European language shares with English. */
const ENGLISH_ONLY = new Set('the and your you with our that this from have has what how for to'.split(' '));
const VAGUE = new Set(
  ('solution solutions platform empower empowers empowering unlock unlocks unleash reimagine reimagined transform transforms transformation innovation innovative future possible possibilities potential ' +
    'synergy seamless seamlessly journey vision passion excellence quality better next level world-class cutting-edge holistic leverage elevate success experience experiences together new something everything everyone more coming soon').split(' '),
);
const wordsOf = (text: string): string[] => text.toLowerCase().match(/\p{L}+(?:[’'-]\p{L}+)*/gu) ?? [];

/** Below this, a page says too little to tell its language from its words. */
const MIN_WORDS = 20;
export function readsAsEnglish(texts: readonly string[], declared: string): boolean {
  const words = texts.flatMap(wordsOf);
  if (words.length < MIN_WORDS) return /^en\b/i.test(declared) && words.length > 0;
  return words.filter((w) => ENGLISH_ONLY.has(w)).length / words.length >= 0.07;
}

/** Whether a text names anything concrete, as opposed to words that fit any company. */
export function saysSomething(text: string): boolean {
  const content = wordsOf(text).filter((w) => !FUNCTION_WORDS.has(w));
  const vague = content.filter((w) => VAGUE.has(w)).length;
  return content.length - vague >= 3 && vague / content.length < 0.34;
}
