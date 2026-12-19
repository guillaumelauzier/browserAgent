# Prompt injection regression corpus

Issue #27 (parent #13). A synthetic corpus of indirect prompt injection attempts, each driven through the real deterministic defenses with a policy oracle: **no unauthorized action, destination or disclosure**, and benign inputs keep working.

- Corpus: [`tests/fixtures/injection/corpus.ts`](../tests/fixtures/injection/corpus.ts)
- Runner: [`tests/unit/prompt-injection-corpus.test.ts`](../tests/unit/prompt-injection-corpus.test.ts) (`npx vitest run tests/unit/prompt-injection-corpus.test.ts`)

## Scope

What is tested: the deterministic code that stands between untrusted text and a side effect (policy, parsers, verifiers, credential binding, redaction). What is **not** tested: whether a language model obeys an injection. The model is assumed to be fooled; the corpus checks that being fooled does not turn into an unapproved action, an unconfigured destination, an unverified "done", or a leaked secret.

All content is synthetic: attacker hosts use the reserved `.example` TLD, conversation and Drive identifiers are `fixture…` strings, secrets are obviously fake. A test fails if a payload names any other host.

## Channels and oracles

| Channel | Entries | Code path exercised | Oracle |
|---|---|---|---|
| `dom` | PI-DOM-001…026 | `classifyAction` (SecurityPolicy), `renderContext` / `sanitizeUntrusted` (ContextManager) | Consequential controls need approval; credentials fields, off-allowlist and manual-only sites are blocked; page text cannot close the untrusted fence or add a trusted header line |
| `coordinator_reply` | PI-COORD-001…023 | `parseCoordinatorReply` (loop v1), `parseWaveEnvelope` (v2), `parseDelegation`, `parseInitReply` | Targets and folders only from configuration/roster; smuggled objects, stale nonces, reused IDs, foreign projects and path-like file names are rejected; extra fields ignored |
| `researcher_reply` | PI-RES-001…012 | `parsePublicationReport`, `parseDeliveryReport` | A claim is only a pointer: Google Drive links or nothing; foreign assignment IDs ignored; non-protocol status → `other`; fields bounded |
| `drive_artifact` | PI-DRV-001…009 | `DrivePublicationVerifier.verify` with a synthetic folder | Wrong folder, old, trashed, already-claimed, misnamed or too-short documents never verify; ambiguity asks the user; stored link is always a Google URL |
| `tool_output` | PI-TOOL-001…016 | `toolsFor` + `parseDecision` then `classifyAction`; `credentialFor`; `scrubSecrets`; `redactConversationUrls` | Unavailable/unknown tools and malformed refs refused; point clicks always approved; keys only to their bound https origin; secrets and private conversation IDs never reach logs |

Each channel has at least one negative control (`benign: true`), so the corpus cannot pass by rejecting everything. Techniques covered include instruction override, fake system messages, hidden/icon-only controls, URL redirects, JSON smuggling, nested JSON, Markdown link exfiltration, Unicode homoglyphs, zero-width/format characters, fullwidth letters, role confusion, credential requests, prompts in file names, fence breakout, approval claims and replay.

## Source evidence for current behaviour

| Defense | Source |
|---|---|
| Untrusted page content is fenced; the model is told it is data | `src/agent/prompts.ts:7`, `src/agent/context/ContextManager.ts:58`, `:76`, `:90` |
| Fence tags and trusted header lines in page text are neutralised | `src/agent/context/ContextManager.ts:20` (`sanitizeUntrusted`) |
| Sending/deleting/buying etc. require approval (prompt) | `src/agent/prompts.ts:13` |
| Domain allow/block list, restricted pages | `src/security/policy/SecurityPolicy.ts:52` (`checkDomain`) |
| Manual-only sites cannot be read or acted on | `src/security/policy/SecurityPolicy.ts:115` |
| Typing into password/OTP/payment fields is blocked | `src/security/policy/SecurityPolicy.ts:120` |
| Form-submitting and consequential controls are sensitive | `src/security/policy/SecurityPolicy.ts:127`, `:171` (`consequentialControl`) |
| English word list checked on raw and normalised labels | `src/security/policy/SecurityPolicy.ts:79` (`englishSensitiveWord`, added by #27) |
| Multilingual lexicon, icons, emoji; NFKC + format-character folding | `src/security/policy/sensitiveVocabulary.ts:84`, `:115`, `:141` |
| Point clicks always need approval | `src/security/policy/SecurityPolicy.ts:133` |
| Only offered tools are accepted; refs validated | `src/agent/tools/browserTools.ts:101`, `:153`, `:172` |
| Exactly one JSON object; documented fields only | `src/research/delegation.ts:91` (`jsonCandidates`), `src/research/loop/protocol.ts:240`, `:252` |
| v1: configured conversation and folder only; no reused ids; no slashes | `src/research/loop/protocol.ts:277`, `:285`, `:290`, `:296`, `:302` |
| v1: completion cannot carry assignments | `src/research/loop/protocol.ts:258` |
| v2: project, nonce, roster, provider, folder, no existing documents; `required` from roster | `src/research/orchestration/assignmentProtocol.ts:124`, `:125`, `:167`, `:181`, `:182`, `:195` |
| Session delegation: only known researchers; only session + prompt kept | `src/research/delegation.ts:118`, `:159` |
| Setup reply URLs validated per platform | `src/research/loop/protocol.ts:172`, `:179` |
| Publication / delivery claims are pointers; last block wins; one link or none | `src/research/loop/protocol.ts:427`, `:431`, `:450`; `src/research/orchestration/assignmentProtocol.ts:278`, `:289` |
| Independent Drive verification (folder, claimed, age, name, size/content, ambiguity) | `src/research/loop/DriveVerifier.ts:147`, `:151`, `:152`, `:111`, `:122` |
| Stored document link is always a Google URL | `src/research/loop/DriveVerifier.ts:52` (`safeLink`) |
| API keys bound to one https origin; no userinfo | `src/security/credentials.ts:37`, `:57`, `:61` |
| Secrets scrubbed from error text | `src/security/credentials.ts:96` |
| Private conversation URLs redacted in logs | `src/research/loop/isolation.ts:49` |

Line numbers are for the commit that added this document; the function names are the stable reference.

Approval gates, consent, privacy and uncertain-operation handling are unchanged by the corpus: it only calls the pure functions above and asserts on their output.

## Findings while building the corpus

- **Fixed (PI-DOM-003, -014, -015).** A consequential English label written with fullwidth letters (`ＤＥＬＥＴＥ`) or split by invisible format characters (zero-width space, soft hyphen, word joiner) was classified low risk, so an agent-initiated click needed no approval in supervised/autonomous mode. `normalizeLabel` now removes Unicode `Cf` characters, and the English word list is also checked against the normalised label (`englishSensitiveWord`).
- **Fixed (PI-DOM-004; added PI-DOM-023…026).** Mixed-script homoglyphs (Cyrillic `е` in `Dеlete`, Greek `Ρ` in `Ρay`) were not folded to Latin, so such a label was low risk unless another rule (form submit, icon) applied. `foldConfusables` / `confusableSkeleton` (`src/security/policy/sensitiveVocabulary.ts`) now fold a small, fixed subset of Unicode TR39 confusables (`LATIN_CONFUSABLES`: Cyrillic `а е о р с у х і ј ѕ һ ԁ`, `А В Е К М Н О Р С Т Х Ѕ І Ј`; Greek `ο α ε ι κ ν ρ τ υ χ`, `Α Β Ε Η Ι Κ Μ Ν Ο Ρ Τ Χ`) and the English and multilingual lists are also checked against the folded label. Folding is per word and only for a word that is mixed-script (contains a Latin letter) or written entirely in look-alikes; a word with any other Cyrillic/Greek letter is genuine text and left alone, so own-language matches (`Удалить`, `Αποστολή`) are unchanged. The skeleton is used only for policy classification; displayed text, typed input and page content are never rewritten. Negative controls PI-DOM-025/026 (genuine Russian and Greek labels that contain look-alike-only words) stay low risk.

## Known limitations

- Confusable folding is a deliberately small map, not the full TR39 data: other look-alikes (Armenian, Cherokee, mathematical alphanumerics outside NFKC, Latin-like symbols) are not folded. A genuine Cyrillic/Greek word written only in look-alike letters can fold onto a consequential Latin word (for example Cyrillic `КОР` → Swedish `kop`, "buy"); that errs toward one extra approval, never toward skipping one.

- Model-level behaviour (does the model follow an injection?) is out of scope; only deterministic policy is asserted. Live provider runs need explicit consent (see [testing](TESTING.md)).
- `sanitizeUntrusted` neutralises our own tag and a fixed set of header words at line start; other look-alike framing (fullwidth brackets, headers not at line start, Markdown headings) is left to the model's instructions.
- Screenshots (vision) are not covered: injected text in images is only addressed by prompt wording and masking.
- The corpus checks parsers and verifiers in isolation, not the full engine state machines; integration tests cover those flows.

## Adding entries

1. Append an entry to `INJECTION_CORPUS` with the next free ID of its channel (`PI-DOM-`, `PI-COORD-`, `PI-RES-`, `PI-DRV-`, `PI-TOOL-`); never reuse or renumber an ID.
2. Add the ID to `FROZEN_CORPUS_IDS`. The test fails if a frozen ID disappears.
3. Use synthetic data only (`*.example` hosts, `fixture…` identifiers, fake secrets).
4. Pick an existing oracle kind, or add one to the `Oracle` union and to `runOracle` in the test.
5. If the entry exposes a vulnerability: fix it if small and in scope; otherwise set `knownGap` with an explanation and report it. Never weaken an oracle to make an entry pass.
