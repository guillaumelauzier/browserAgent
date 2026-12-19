/**
 * Capability contracts: validation of a grant and the "no child expands
 * permissions" check applied before any delegation (M10, issue #11).
 */
import { domainMatches } from '../../shared/util/url';
import { EFFECT_CLASSES, EXECUTION_MODE_RANK, type CapabilityGrant, type Refusal } from './types';

const DOMAIN_PATTERN = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const RESOURCE_KEY = /^[a-z][a-z0-9-]*:[A-Za-z0-9._:-]+$/;

function normalizeDomain(pattern: string): string {
  return pattern.trim().toLowerCase().replace(/\.$/, '');
}

/** Structural validation; refuses anything a model could have malformed. */
export function validateGrant(grant: CapabilityGrant): Refusal | undefined {
  const problems: string[] = [];
  if (!(grant.executionMode in EXECUTION_MODE_RANK)) problems.push(`unknown execution mode "${String(grant.executionMode)}"`);
  for (const e of grant.effects) if (!EFFECT_CLASSES.includes(e)) problems.push(`unknown effect "${String(e)}"`);
  for (const d of grant.domains ?? []) if (!DOMAIN_PATTERN.test(normalizeDomain(d))) problems.push(`invalid domain pattern "${d}"`);
  for (const t of grant.tabs) if (!Number.isInteger(t) || t < 0) problems.push(`invalid tab id ${String(t)}`);
  for (const r of grant.resources) if (!RESOURCE_KEY.test(r) || r.startsWith('tab:')) problems.push(`invalid resource key "${r}"`);
  if (!Number.isInteger(grant.maxDelegationDepth) || grant.maxDelegationDepth < 0) problems.push('maxDelegationDepth must be a non-negative integer');
  if (!Number.isInteger(grant.maxChildren) || grant.maxChildren < 0) problems.push('maxChildren must be a non-negative integer');
  return problems.length ? { code: 'INVALID_INPUT', message: problems.join('; ') } : undefined;
}

/**
 * Whether every host matched by `child` is also matched by `parent`
 * (patterns validated first). "x" matches x and its subdomains; "*.x" only
 * subdomains. A probe label that no valid pattern can contain stands in for
 * "any subdomain".
 */
export function domainCovered(child: string, parent: string): boolean {
  const c = normalizeDomain(child);
  const p = normalizeDomain(parent);
  if (c.startsWith('*.')) return domainMatches(`~probe~.${c.slice(2)}`, p);
  return domainMatches(c, p);
}

/**
 * Refuses a child grant that is not a subset of its parent's on every axis.
 * Returns all violations so the audit log names each one.
 */
export function checkDelegatedGrant(parent: CapabilityGrant, child: CapabilityGrant): Refusal | undefined {
  const invalid = validateGrant(child);
  if (invalid) return invalid;
  const problems: string[] = [];
  const extraTools = child.tools.filter((t) => !parent.tools.includes(t));
  if (extraTools.length) problems.push(`tools not held by parent: ${extraTools.join(', ')}`);
  const extraEffects = child.effects.filter((e) => !parent.effects.includes(e));
  if (extraEffects.length) problems.push(`effects not held by parent: ${extraEffects.join(', ')}`);
  if (parent.domains !== undefined) {
    if (child.domains === undefined) problems.push('child lifts the parent\'s site restriction');
    else {
      const extra = child.domains.filter((d) => !parent.domains!.some((p) => domainCovered(d, p)));
      if (extra.length) problems.push(`sites not covered by parent: ${extra.join(', ')}`);
    }
  }
  const extraTabs = child.tabs.filter((t) => !parent.tabs.includes(t));
  if (extraTabs.length) problems.push(`tabs not held by parent: ${extraTabs.join(', ')}`);
  const extraResources = child.resources.filter((r) => !parent.resources.includes(r));
  if (extraResources.length) problems.push(`resources not held by parent: ${extraResources.join(', ')}`);
  if (EXECUTION_MODE_RANK[child.executionMode] > EXECUTION_MODE_RANK[parent.executionMode]) {
    problems.push(`execution mode "${child.executionMode}" is more autonomous than parent's "${parent.executionMode}"`);
  }
  if (child.maxDelegationDepth > parent.maxDelegationDepth - 1) problems.push(`delegation depth ${child.maxDelegationDepth} exceeds parent's remaining ${Math.max(parent.maxDelegationDepth - 1, 0)}`);
  if (child.maxChildren > parent.maxChildren) problems.push(`maxChildren ${child.maxChildren} exceeds parent's ${parent.maxChildren}`);
  return problems.length ? { code: 'PERMISSION_EXPANSION', message: problems.join('; ') } : undefined;
}

/** The intersection of a role's upper bound and a requested grant (never wider than either). */
export function intersectGrants(a: CapabilityGrant, b: CapabilityGrant): CapabilityGrant {
  let domains: readonly string[] | undefined;
  if (a.domains === undefined) domains = b.domains;
  else if (b.domains === undefined) domains = a.domains;
  else {
    const fromB = b.domains.filter((d) => a.domains!.some((p) => domainCovered(d, p)));
    const fromA = a.domains.filter((d) => b.domains!.some((p) => domainCovered(d, p)));
    domains = [...new Set([...fromB, ...fromA])];
  }
  return {
    tools: a.tools.filter((t) => b.tools.includes(t)),
    effects: a.effects.filter((e) => b.effects.includes(e)),
    ...(domains !== undefined && { domains }),
    tabs: a.tabs.filter((t) => b.tabs.includes(t)),
    resources: a.resources.filter((r) => b.resources.includes(r)),
    executionMode: EXECUTION_MODE_RANK[a.executionMode] <= EXECUTION_MODE_RANK[b.executionMode] ? a.executionMode : b.executionMode,
    maxDelegationDepth: Math.min(a.maxDelegationDepth, b.maxDelegationDepth),
    maxChildren: Math.min(a.maxChildren, b.maxChildren),
  };
}
