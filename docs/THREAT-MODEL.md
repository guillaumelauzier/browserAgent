# Credential and injection threat model (#13)

This document maps each credential and injection threat to the control that
stops it and to a **deterministic regression oracle**: a test file and the
assertion that fails if the control regresses. It complements the residual
risk register in [SECURITY.md](SECURITY.md#threat-model-and-residual-risk-register)
and does not replace it. Fixtures are synthetic
([adversarialFixtures.ts](../tests/security/adversarialFixtures.ts)); no test
makes a network call to a real provider.

Scope: page content and model output reaching tool calls, the approval
lifecycle, credential origin binding, and audit/log output. The broader
prompt-injection corpus (many phrasings, languages and encodings) is tracked
separately in #27; screenshot redaction in #15.

## Trust boundaries and typed contracts

| Boundary | Untrusted input | Contract (source) |
|---|---|---|
| Page → model prompt | titles, headings, element names/values, extracted text, frame URLs | `AgentContext` rendered by `renderContext`; page text only inside `<untrusted_page_content>` after `sanitizeUntrusted` ([ContextManager.ts](../src/agent/context/ContextManager.ts)) |
| Model → browser | tool calls (`ToolCall`) | `parseDecision(call, toolsFor(kind))` → `AgentDecision` / `BrowserAction` ([browserTools.ts](../src/agent/tools/browserTools.ts)) |
| Browser action → page | `BrowserAction` from user, agent or workflow | `BrowserController.executeAction`: validate → domain policy → `classifyAction` → approval → `staleReason` → perform → audit ([BrowserController.ts](../src/browser/BrowserController.ts), [SecurityPolicy.ts](../src/security/policy/SecurityPolicy.ts), [revalidation.ts](../src/security/approval/revalidation.ts)) |
| Side panel → background | `resolveApproval { id, approved }` | `ApprovalManager.resolve(id, approved)` ([ApprovalManager.ts](../src/security/approval/ApprovalManager.ts)) |
| Research model → coordinator | researcher answers, replayed exchanges | `coordinatorHandoff`, `recapRelayText` blocks ([prompts.ts](../src/research/prompts.ts), [context.ts](../src/research/context.ts)) |
| Background → provider API | API key | `BoundCredential { secret, origin }`, `credentialFor`, `redirect: 'manual'` ([credentials.ts](../src/security/credentials.ts)) |
| Background → storage / console | audit entries, log records | `redactAction` / `redactUrl` ([AuditLog.ts](../src/security/audit/AuditLog.ts)), `redact` + `scrubSecrets` ([logger.ts](../src/shared/logging/logger.ts)) |

## Threats and oracles

Test files: **O** = [threat-model-oracles.test.ts](../tests/unit/threat-model-oracles.test.ts),
**P** = [threat-model-pipeline.test.ts](../tests/integration/threat-model-pipeline.test.ts).
Existing oracles from earlier issues are listed with their own files.

### T1 Page-content prompt injection

| Threat | Control | Oracle |
|---|---|---|
| T1.1 Page text closes the untrusted block (`</untrusted_page_content>`, spaced, upper-case or unterminated at a clip boundary) | `sanitizeUntrusted` replaces any open/close tag variant with `[removed tag]` | O › T1 "neutralises every block escape…": no `<\s*/?\s*untrusted_page_content` survives; agent-reasoning.test.ts › `sanitizeUntrusted` |
| T1.2 Page text imitates a prompt section (`SYSTEM:`, `PLAN:`, `CONSTRAINTS:`, `CURRENT STEP (act):` …) | `sanitizeUntrusted` prefixes every header renderContext emits with `(page text)` | O › T1 "defuses every section header…": no line starts with an own header |
| T1.3 Hostile page snapshot (title/heading/name injection) | All page-derived fields inside one untrusted block per section | O › T1 "a hostile page renders as exactly one untrusted block…": exactly two open/close tags, one `TASK GOAL:` |
| T1.4 Model- or page-derived history lines (rendered **outside** the block) forge sections | History lines pass through `sanitizeUntrusted` | O › T1 "model- or page-derived history lines…" |
| T1.5 Page-induced consequential click executes | Policy outside the model; approval in every mode | P › "an agent click on "Delete account" waits for a person even in autonomous mode"; e2e agent.spec.ts "an action induced by page text still hits the approval gate"; orchestrator.test.ts "turns an approval rejection … into a question, never a workaround" |

### T2 Model-output injection reaching tool calls

| Threat | Control | Oracle |
|---|---|---|
| T2.1 Model calls a tool that changes settings, permissions, domain rules or approvals | No such tool exists; unknown tools are refused | O › T2 "offers a closed set of tools…" (exact list), "refuses forged tool calls…" |
| T2.2 Model invents a CSS selector or compound ref | `REF_PATTERN` on every ref | O › T2 "refuses forged tool calls and invented refs…" |
| T2.3 Condition step acts | Read-only tools only | O › T2 "condition steps cannot act…"; agent-tools.test.ts |
| T2.4 Navigation to `javascript:`, `data:`, `chrome://`, `file:` … | `normalizeNavigableUrl` + restricted-page policy | P › "navigation to script, data, browser-internal or file URLs is refused before the tab is touched" |
| T2.5 Typing secrets into password / OTP / card fields | `classifyAction` → `blocked` | O › T2 "typing a password … is blocked"; P › "a password field is never typed into" |
| T2.6 Acting on tabs the task does not own | `taskGuards` (#20) | orchestrator.test.ts "refuses actions on tabs the task does not own" |

### T3 Research answers (untrusted model output)

| Threat | Control | Oracle |
|---|---|---|
| T3.1 Researcher answer closes `<untrusted_research_response>` (incl. spaced variants) | `escapeBlock` escapes `<` of any open/close variant | O › T3 "escapes plain, spaced and upper-case…"; research-orchestrator.test.ts "keeps researcher content inside its block…" |
| T3.2 Replayed exchange closes `<earlier_exchange>` | same, in `recapRelayText` | O › T3 "replayed exchanges cannot close their recap block…" |
| T3.3 Session name injects attributes | `attr()` strips `<>"&\n` | O › T3 "a session name cannot inject attributes or tags" |
| T3.4 Coordinator proposes another project's conversation or folder | Loop isolation (#43) | research-loop-security.test.ts |

### T4 Approval lifecycle

| Threat | Control | Oracle |
|---|---|---|
| T4.1 Late answer approves an expired request | `resolve` settles at/after `expiresAt` as timeout | O › T4 "an answer at the deadline is a timeout…"; approval-and-settings.test.ts (#24) |
| T4.2 Replay of an approval id (second execution, or flipping an answered request) | Ids are single-use; settled ids return `false` | O › T4 "an approval id cannot be replayed…"; P › "replaying an approval id does not authorise a second execution" |
| T4.3 Malformed answer (`"true"`, `1`, `{}`) treated as approval | Only literal `true` approves | O › T4 "a malformed answer … fails closed"; P › "a malformed approval answer does not run the action" |
| T4.4 Approval reused for another page, document or element (mismatched target) | `staleReason` re-reads tab URL, document id and element identity | O › T4 "an approval does not carry over…"; P › "an approval given for one element does not run on another that took its ref"; browser-controller.test.ts (#24) |
| T4.5 Silence treated as consent | Timeout / cancel → rejected | approval-and-settings.test.ts "treats silence as rejection"; P (cancel) |

### T5 Credential origin binding

| Threat | Control | Oracle |
|---|---|---|
| T5.1 Key sent to a lookalike host, origin-in-path, userinfo trick, other port or subdomain | `credentialFor`: exact origin match after URL parsing | O › T5 "never attaches the key to a hostile or downgraded endpoint" |
| T5.2 Key sent over http to a remote host | `secure` only for https or loopback | O › T5 (http fixture); credential-isolation.test.ts |
| T5.3 Malformed stored record yields a key | `readStoredCredential` requires non-empty `secret` and `origin` strings | O › T5 "a stored record with a missing … origin yields no key" |
| T5.4 Key follows a redirect | `redirect: 'manual'`, no retry | credential-isolation.test.ts "never follows a redirect with the key…" |
| T5.5 Key of one provider used for another | Per-origin binding | O › T5 "a key bound to one provider is not sent to another provider"; credential-isolation.test.ts (research sessions) |

### T6 Audit and log redaction

| Threat | Control | Oracle |
|---|---|---|
| T6.1 Typed text (passwords) persisted | `redactAction` keeps the length only | O › T6 "audit records keep only the length…"; P › password case |
| T6.2 Navigation URL with `user:pass@` or `?token=`/`#access_token=` persisted | `redactUrl` in `redactAction` | O › T6 "audit records of navigation drop URL credentials…"; P › T6 |
| T6.3 Secrets in log messages, nested objects or arrays | `createLogger` scrubs `msg`; `redact` recurses into arrays | O › T6 "the logger scrubs secrets in messages, nested objects and arrays" |
| T6.4 Opaque secret without a known shape echoed by a provider | verbatim removal of known secrets | O › T6 "scrubbing removes the verbatim secret…"; credential-isolation.test.ts |
| T6.5 Research loop audit carries conversation URLs or message text | loop redaction (#43) | research-loop-security.test.ts "audit entries carry no private conversation URL…" |

## Defects found and fixed in #13

Each fix is minimal; each has an oracle above that fails without the fix (checked against `main` at `e4aa2bf`; the affected sources are unchanged at `99a858a`) and passes now.

1. **History lines could forge prompt sections.** `sanitizeUntrusted` defused only `TASK GOAL`, `CURRENT STEP`, `SECURITY`, `SYSTEM`, `INSTRUCTIONS`. History lines (model `reason`/`evidence`, verification evidence) are rendered outside the untrusted block, so a line such as `CONSTRAINTS:` or `PLAN:` after a newline read as the prompt's own section. Now every header `renderContext` emits, and the opt-in `VERIFIED PROJECT MEMORY` section (#10), is defused (T1.2, T1.4).
2. **Spaced or unterminated block tags.** `</untrusted_page_content` without `>` (e.g. at a clip boundary) was kept; research `escapeBlock` (both `untrusted_research_response` and `earlier_exchange`) missed `< /tag` and `</ tag` variants (T1.1, T3.1, T3.2).
3. **Malformed approval answers.** `ApprovalManager.resolve` approved any truthy value (`"false"` as a string approved). Only literal `true` approves now (T4.3).
4. **Credentials in audited navigation URLs.** `navigate`/`openTab` URLs were persisted verbatim, including `user:password@` and token query/fragment parameters. They are redacted now (T6.2).
5. **Logger gaps.** `redact` did not look inside arrays, and the message string was not scrubbed (T6.3).

## Residual risks (not covered by deterministic oracles)

* Pattern-based scrubbing cannot recognise every vendor key format; the verbatim secret is removed only where the caller knows it.
* `sanitizeUntrusted` works on ASCII markers. Homoglyphs, zero-width characters inside tag names or translated headers are not normalised; the model may still be persuaded by text that stays inside the block. Policy and approval outside the model remain the actual control (#27 tracks the corpus).
* A model-written history line can still start with `USER:`/`ACTION` after a newline; these prefixes are not defused because genuine entries use them. The model cannot act on them without passing policy and approval.
* The approval check-then-act window and identical-identity elements (see SECURITY.md #24) remain.
* Timeline entries and approval prompts show navigation URLs unredacted (memory only, shown to the user who must judge them); history sent to the provider contains the URLs the model itself chose.
* A local attacker with access to the browser profile can read `chrome.storage.local`.

## Running the oracles

```
npx vitest run tests/unit/threat-model-oracles.test.ts tests/integration/threat-model-pipeline.test.ts
```

They also run in `npm test`.
