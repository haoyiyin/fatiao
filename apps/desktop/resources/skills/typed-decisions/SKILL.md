---
name: typed-decisions
description: 'Typed judgment engine: questions in, probabilities out. Reach for it at a branch point you can already enumerate — routing, triage, guardrails, re-ranking a shortlist, filtering or sorting a list, grading your own findings, one GUI step at a time, one judgment per tick in a loop. Use plugin.decisions.decide instead of asking an LLM to classify. Runs either a local model (no network, no key) or cloud Jev; no generated text.'
version: 0.1.1
author: Fatiao
license: Apache-2.0
platforms: [windows, macos, linux]
metadata:
  hermes:
    tags: [Decisions, Routing, Triage, Guardrails, Local, Calibration]
    related_skills: [email-inbox-triage, agent-browser, fatiao-docs]
---

# Typed judgment, calibrated

`plugin.decisions.decide` answers **typed questions** about a state and returns
**probability distributions**, not prose. No generated text to parse, nothing to
hallucinate. Use it wherever you would otherwise ask a model to classify, route,
score or flag — and where you need a number you can threshold.

Two engines run behind the same tools, and the user picks in the plugin
settings:

| engine | what runs | notes |
|---|---|---|
| **local** (default) | the Laya multilingual checkpoint (mmBERT, Apache-2.0) on this machine | no network, no key, ~0.1-0.6s per call, ~1s model load; probabilities are temperature-calibrated on our own multilingual probes (ECE ≈ 0.03 per bucket) |
| **cloud** | TypeSafe Jev over an OpenAI-compatible endpoint | needs the user's API key, billed per call, stronger on planning-shaped decisions |

Call `plugin.decisions.status` if you need to know which engine is active, or if
a call failed and you want to see whether it is a configuration problem. **Never
assume which engine is running** when you describe the result to the user, and
never claim probabilities are calibrated without checking the engine — the local
calibration numbers below are ours, not the cloud's.

## When to use it

- **Routing / triage** — which queue, which team, which handler.
- **Flags with a threshold** — spam, phishing, churn risk, refund request,
  jailbreak, prompt injection, sensitive data.
- **Checkpoints in your own loop** — is the goal still the user's goal, did the
  last step actually succeed, is this result good enough to ship.
- **Bulk independent judgments** — one call answers every question about one
  state; a loop over states is cheap and parallel.

- **Re-rank a shortlist** — do the recall in code (grep, SQL, embeddings, DOM
  order), then let it choose among the 5-20 survivors. Never ask it to search.
- **Filter / sort a list along a stated dimension** — one judgment per row; pass
  `gate` so the unsure rows land in `review` instead of being guessed.
- **Triage your own output** — grade review findings, order debug hypotheses,
  score draft options before showing them.
- **One step at a time in a GUI or desktop flow** — `plugin.decisions.gui-step`
  with an indexed element table (see [references/gui-actions.md](references/gui-actions.md)).
- **One judgment per tick in a loop** — a game, a simulator, a robot, a watchdog;
  the loop structure and its traps are in
  [references/action-loops.md](references/action-loops.md).

Do **not** use it for arithmetic, dates, counting, exact string rules or
authorization. Those belong in code. Laya is advisory evidence, not a security
boundary and not a permission system. It also does not hold up on fine-grained
tactics that compound (chess-like play), on planning across heterogeneous
options, or on anything whose candidates you cannot enumerate first — see
[references/field-patterns.md](references/field-patterns.md).

## Methods that come up again and again

**Code owns the world; the model owns the judgment point.** Every project in the
community directory works this way: your code ticks the world, enumerates
candidates, computes the facts, applies and verifies the action — the model answers
one typed question per decision point. Five shapes cover most of what it is used
for, each with a loop structure worth copying:

| shape | code owns | the model answers |
|---|---|---|
| **rules first, residue to the model** | everything you can state exactly | allow / ask / block on the unmatched cases, **failing closed** |
| **reflex + strategy** | the tight loop, and re-planning every N ticks | the next step |
| **re-rank a shortlist** | recall + validation | which of the survivors |
| **gate → review** | the threshold action per bucket | is-it-true / which-class, with a confidence you can threshold |
| **consensus or abstain** | asking twice, comparing, escalating | the same question, until the answers agree |

Before a judgment path is allowed to act, run it in **shadow mode** beside what you
do today, record (prediction, ground truth) and score it — accuracy at the gate you
use, and Brier for `noul`/`score`. Evidence, loop code and the known weak spots:
[references/field-patterns.md](references/field-patterns.md).

## How to call it

Prefer a preset, and pass the user's language:

```
plugin.decisions.decide { state: <text or JSON>, preset: "triage", lang: "zh" }
```

| preset | questions it returns |
|---|---|
| `triage` | `intent` (choice), `urgency` (score), `churn` (noul), `refund` (noul) |
| `email` | `category` (choice), `spam`, `phishing`, `needs_reply` (noul) |
| `guard` | `jailbreak`, `injection`, `sensitive` (noul), `harm` (score) |

Presets exist in `zh`, `zh-hant`, `en`, `ja`, `ko`, `es`, `ru`, `vi`, `ar`. Their
wording was selected by measurement, not taste — see the phrasing rules below.

Author your own only when no preset fits:

```
plugin.decisions.decide {
  state: "...",
  "questions-json": "{\"escalate\":{\"type\":\"noul\",\"instructions\":\"Does this need a human right now?\"}}"
}
```

If the plugin is missing or its runtime is not installed, call
`plugin.decisions.status` (with `action: "install"` if needed) and tell the user what
you are waiting for. **Never invent Laya output.** If the model stays
unavailable, say so and make the judgment yourself, labelled as your own
judgment — do not present it as a calibrated probability.

## Phrasing rules that came from measurement

Wording moves accuracy far more than language does. On the same Chinese
sentence, one wording scored the cancellation intent at **0.278** and a reworded
version of the same question scored **0.996**.

1. Reference the state as `state` in backticks; do not paste it into the
   instructions.
2. For `noul`, ask about **intent, request or need** — never as a
   `threaten to ...` relative clause.
3. Never attach `{true, false}` criteria to a `noul` question: it turned a calm
   message into a 0.80 false positive in our sweep.
4. Keep `choice` criteria as short noun phrases and **≤ 20 options** — options
   share a fixed 256-token head budget, so long labels starve every option.
5. One question per decision. Split compound questions ("is it spam and
   urgent?") into two.
6. Put the goal and the acceptance criteria into `state` when the decision
   depends on them; the model does not inherit this conversation.

## Reading the answer

```json
{ "answers": { "intent": { "type": "choice", "choice": "billing",
                           "probabilities": {...}, "confidence": 0.69 },
               "churn":  { "type": "noul", "noul": 0.74 } },
  "usage": { "latency_ms": 301, "batch": 4, "calibrated": true } }
```

- `choice` → `choice` + per-option probabilities + `confidence` (1 - normalized
  entropy). `score` → expected level + legend. `noul` → `noul` = P(yes).
- Pass `gate` (0-1) to have low-confidence answers moved into a `review` object
  instead, so you can report or escalate them separately.
- Thresholds are task-dependent; the measured accuracy-at-gate table lives in
  [references/questions.md](references/questions.md). `noul` is the weakest
  primitive: at gate 0.8 only ~10% of answers qualify but they are ~0.86
  accurate, whereas at 0.6 you keep ~66% at ~0.73. Pick deliberately.

## Acting on it

Decide the action and the verification in your own code or plan; use the
probability to choose between actions you already consider acceptable. When a
judgment gates something irreversible (sending, deleting, paying), route it to
`plugin_ask_question` instead of acting on a threshold alone.

- **Threshold deliberately** — a gate is a product decision, not a default. Report
  the two buckets separately (`answers` vs `review`) rather than pretending the
  unsure ones do not exist.
- **Ask twice when the step is irreversible** — act on agreement, abstain and
  escalate otherwise. Cheaper than being confidently wrong.
- **Keep score** — in a loop, log every prediction with what actually happened
  (outcome, `score` continuation, a later observation) so the next tuning round is
  evidence instead of taste.

For step-by-step control loops (browser, desktop, a game or a simulator) see
[references/action-loops.md](references/action-loops.md) and, for real pages and
apps, [references/gui-actions.md](references/gui-actions.md). The short version:
compute every verdict in code, hand the model **sentences** ("Safe. Best progress
toward food." / "Unsafe route. Risk of trapping the snake."), never numbers to
compare, keep the harness as the intervener — and remember the measured boundary:
this checkpoint picks well among **2-5 similar candidates** but scores near chance
when a decision needs **planning** across heterogeneous options, so plan yourself
and let it judge.
