/** Collects what the rules find: one result per failing element, one per kind of doubt, one per rule that passed everywhere. */
import type { QaMethod } from '../types';
import { criterionOf, RULES, type RuleId } from './criteria';
import type { PageDom } from './dom';
import type { A11yResult } from './types';

const MAX_FAILS = 50;
const MAX_ELEMENTS = 20;

export interface Found {
  expected?: string;
  actual?: string;
  method?: QaMethod;
  advice?: true;
}

export class Sink {
  private readonly out: A11yResult[] = [];
  private readonly checked = new Map<RuleId, number>();
  private readonly fails = new Map<RuleId, number>();
  private readonly doubts = new Map<string, { result: A11yResult; count: number }>();
  private readonly doubted = new Set<RuleId>();

  constructor(private readonly now: () => number = Date.now) {}

  private base(rule: RuleId): Pick<A11yResult, 'checkId' | 'criterion' | 'observedAt'> {
    const criterion = criterionOf(rule);
    return { checkId: rule, ...(criterion && { criterion }), observedAt: this.now() };
  }

  /** Counts an element the rule applies to. */
  seen(rule: RuleId): void {
    this.checked.set(rule, (this.checked.get(rule) ?? 0) + 1);
  }

  fail(dom: PageDom, rule: RuleId, el: Element, message: string, more: Found = {}): void {
    const n = (this.fails.get(rule) ?? 0) + 1;
    this.fails.set(rule, n);
    if (n > MAX_FAILS) return;
    this.out.push({ ...this.base(rule), outcome: 'fail', method: 'programmatic', message, elements: [dom.describe(el)], ...more });
  }

  /** A failure that was found elsewhere, under the name of `rule`. */
  add(result: A11yResult, rule: RuleId): void {
    const n = (this.fails.get(rule) ?? 0) + 1;
    this.fails.set(rule, n);
    if (n <= MAX_FAILS) this.out.push({ ...result, ...this.base(rule) });
  }

  /** What was found so far. */
  get results(): readonly A11yResult[] {
    return this.out;
  }

  /** A person has to judge. The same doubt about several elements is one result. */
  uncertain(dom: PageDom, rule: RuleId, el: Element | undefined, message: string, more: Found = {}): void {
    this.doubted.add(rule);
    const key = `${rule}\n${message}`;
    let d = this.doubts.get(key);
    if (!d) {
      d = { count: 0, result: { ...this.base(rule), outcome: 'uncertain', method: 'heuristic', message, elements: [], ...more } };
      this.doubts.set(key, d);
      this.out.push(d.result);
    }
    d.count++;
    if (el && d.result.elements!.length < MAX_ELEMENTS) d.result.elements!.push(dom.describe(el));
    if (d.count > 1) d.result.actual = `${d.count} places${more.actual ? `, first: ${more.actual}` : ''}`;
  }

  untested(rule: RuleId, message: string, dom?: PageDom, el?: Element): void {
    this.out.push({ ...this.base(rule), outcome: 'untested', method: 'programmatic', message, ...(dom && el && { elements: [dom.describe(el)] }) });
  }

  finish(rules: RuleId[]): { results: A11yResult[]; notApplicable: string[] } {
    const notApplicable: string[] = [];
    for (const rule of rules) {
      const n = this.checked.get(rule) ?? 0;
      const failed = this.fails.get(rule) ?? 0;
      if (failed > MAX_FAILS) this.untested(rule, `${failed - MAX_FAILS} more failures of this rule are not listed.`);
      if (n === 0 && !failed && !this.doubted.has(rule)) notApplicable.push(rule);
      // A pass is said only when the whole rule is clean: "12 of 13 pass" would read as a pass.
      else if (!failed && !this.doubted.has(rule)) {
        this.out.push({ ...this.base(rule), outcome: 'pass', method: 'programmatic', message: `${RULES[rule].title}: ${n} checked.` });
      }
    }
    return { results: this.out, notApplicable };
  }
}
