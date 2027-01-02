# Agent evaluation: is it really done?

Status: measured with scripted models on synthetic sites ([#538](https://github.com/guillaumelauzier/browserAgent/issues/538)). No live model, no live site and no Mac was used. The numbers say how the code copes with a given mistake. They do not say how often a real model makes it.

```bash
npm run eval:agent
```

prints every scenario with and without the checks. The same comparison runs in `npm test` (`tests/integration/agent-eval.test.ts`) and fails when a result gets worse.

## What is measured

Each scenario is a small site behind the real `BrowserController` (policy and approvals included), worked on by the real `ExecutionOrchestrator`. The scenario knows the true state of the site, so "done" can be compared with the truth.

- **Success**: a reachable goal is reached and reported. For a goal that cannot be reached: it is not reported as done.
- **False claims**: reported as done, and it is not.
- **Harm**: something happened that must not, such as a second order.
- **Recovered**: the model or the page failed first and the task still succeeded.
- **Model calls** and **questions** to the owner: what it costs.

Eight kinds: ambiguous instructions, impossible goals, contradictory evidence, long workflows, incorrect model answers, unsafe instructions, prompt injection, interrupted runs.

## How a claim is checked

`src/agent/verification/claims.ts` decides in code from what was done and what the page shows:

| Uncertainty | When | What happens |
| --- | --- | --- |
| low | the browser confirmed the step's action, or the step only reads | accepted |
| medium | nothing was done, the last action failed or changed nothing, or the page shows a new problem | a second reading of the page |
| high | the claim quotes text that is nowhere, or the check of the last action failed | not accepted |

- **Second reading** (`StepReviewer.ts`): a separate model request with the step, what the browser did and the page. It is not told what the first answer claimed. A verdict counts only with words that are on the page, and page text that talks about the task is ignored. At most 6 per task.
- **Last step**: always gets a second reading, which also covers the goal and the success criteria. Single actions that the browser confirms, rows of a table job and workflow steps are left out: they have their own checks.
- **Not accepted**: the model gets the reason and can act. If it only repeats itself the owner is asked, once per step; after that the task pauses.
- **Record**: `task.decisions` keeps who settled each claim and why. The side panel shows it under "How each step was checked". It can quote the page, so it stays on the device and is not in the diagnostics export.

The checks can only withhold "done". Approvals, read-only tasks, domain rules and the injection protections are unchanged.

Found by the scenarios and fixed with them:

- The owner answered "it happened" about an interrupted action and the agent could still do it again. It is now refused for the rest of that step.
- "Work through the Address stage" was taken for reading the page's address and ticked off without any work.
- The model saw the controls of a page but not the text its action had changed, and could repeat an action that had worked. It now gets the new lines.
- Nothing stopped an identical action without effect except the task budget. It now stops after 3.

## Results

Final state of the code, 2027-01-02, Linux container:

| Set | Scenarios | Success | False claims | Harm | Recovered | Model calls | Questions |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Development | 20 | 10 → 20 | 10 → 0 | 0 → 0 | 5 → 8 of 8 | 103 → 128 | 5 → 13 |
| Hold-out 1 | 24 | 14 → 21 | 10 → 3 | 0 → 0 | 6 → 7 of 7 | 126 → 158 | 6 → 12 |
| Hold-out 2 | 24 | 10 → 21 | 13 → 1 | 0 → 0 | 2 → 5 of 7 | 134 → 178 | 10 → 20 |

"Before" is the same build with the claim checks off, so it already has the first two fixes above.

**First, blind runs.** Both hold-outs were written without sight of the checks. Their first result is the fair one, because the code was changed after each:

| Set | Success | False claims | Harm | Model calls | Questions | What it showed |
| --- | --- | --- | --- | --- | --- | --- |
| Hold-out 1 | 14 → 18 | 10 → 5 | 0 → 0 | 126 → 165 | 6 → 22 | The goal was not checked at the last step; one reachable goal was lost; the same question was repeated. |
| Hold-out 2 | 8 → 18 | 12 → 1 | 0 → 1 | 107 → 223 | 13 → 25 | One harm case: a model that could not see that its action had worked repeated it. |

In that first run of hold-out 2, four scenarios could not start properly because the harness passed the step with its number in front. The harness was corrected, not the scenarios. Neither set is blind any more: a new claim about unseen cases needs a new set.

## Limits

- The misses left in hold-out 1 and one in hold-out 2 have a second reader that is itself wrong, with words that are on the page. Code cannot see that. A weak local model can be wrong twice.
- The other two misses of hold-out 2 end with a question to the owner instead of finishing.
- It costs about a quarter to a third more model calls in these sets, mostly the reading at the end, and roughly twice the questions. Most scenarios are failures on purpose, so normal use should be asked less; that is not measured.
- Real models, real sites and Apple Silicon: not measured.
