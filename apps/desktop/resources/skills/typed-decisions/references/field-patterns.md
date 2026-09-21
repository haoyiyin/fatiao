# Patterns from the field

Distilled from the community directory **[awesome-jev](https://github.com/hellogumbo/awesome-jev)**
— projects where a System One model does the judging. Read this when you need to
recognize a *shape* ("this is a confidence gate", "this is one step per tick") and
to copy the loop structure instead of inventing one.

## The rule all of them share

**Code owns the world; the model owns the judgment point.** Everywhere in that
directory, the program ticks the world, enumerates candidates, computes the facts,
validates the result and performs the side effect — and the model answers one typed
question per decision point.

| owned by your code | owned by the model |
|---|---|
| state, legality, arithmetic, tie-breaks, verification, side effects, retries, deadlines | the branch: pick one / rate one / is-it-true |

Corollary: if you cannot enumerate the candidates, or the decision needs planning
across heterogeneous options, the model is the wrong place — plan it yourself and
let the model judge the final fork.

## 1. Per-tick steering (games, simulators, robot arms)

A control loop calls the model **once per tick**, with a small candidate set and
facts computed in code. One choice comes back, the engine applies and validates it.

```
facts = buildFacts(world)                     # in code: legality, distances, risk
ans   = decide(state: facts, preset|questions) # 1 call per tick
applyValidated(ans, world)                     # in code, never trust blindly
```

- [typesafe-snake](https://github.com/sorrycc/typesafe-snake) — "one System One
  choice per tick, legal moves and facts generated in code" (this is the shape our
  `references/action-loops.md` documents, including the measured traps).
- [jev-snake](https://github.com/iammusham/jev-snake) — same split: engine owns the
  rules, model decides the step from structured state.
- [Jev Tetris](https://jev-omega.vercel.app) / [jev-tetris](https://github.com/MachineLearning-Nerd/jev-tetris)
  — features in (`holes`, `stack height`, `bumpiness`), placement out, and the
  placement is **verified** before it is played.
- [jev-libero](https://github.com/Dimweaker/jev-libero),
  [jev-askable-arm](https://github.com/TarunTomar122/jev-askable-arm) — robot arms:
  English goal → choice among *hardcoded primitives*; the primitives are the
  candidate list.
- [tsai-sc](https://github.com/phyous/tsai-sc) — the same loop driven through
  keyboard and mouse on a real game, with every action's probability recorded.

## 2. Reflex + strategy split

The fast model runs the tight loop; a slower planner (you, or a full LLM) sets the
goal and re-plans every N ticks. Keep them separate — mixing them per tick is what
makes loops drift.

- [jev-reflex-autonomy-lab](https://github.com/khordoo/jev-reflex-autonomy-lab) —
  "reflex decisions with optional System 2 strategy guidance".

With our tools: `plugin.decisions.decide` per tick, and your own plan (or the
skill's harness plan) re-evaluated every few ticks — do not ask for a plan per tick.

## 3. Deterministic rules first, model for the residue, fail closed

The cheapest and most repeated production shape. Rules handle everything you can
state exactly; only the *unmatched* cases reach the model; the model's answer can
allow / ask / block, and **failure defaults to safe**.

- [jev-firewall](https://github.com/Koushik890/jev-firewall) — shell-aware rules
  first, unmatched tool calls → Jev allow/ask/block, fails closed.
- [jev-engineering](https://github.com/eugeniughelbur/jev-engineering) —
  "deterministic rules before any model call, then one Jev request".
- [jev-gates](https://github.com/rashedInt32/jev-gates) — six hook gates: broken
  rules, out-of-scope edits, unfinished asks, false claims.

With our tools: a `guard`-preset call (or your own noul questions) is the *residue*
path, and the caller must still treat a missing/threshold-failing answer as "ask the
user", never as "allowed".

## 4. Confidence gate → review queue

A calibrated probability is only useful if the low-confidence answers go somewhere
different. Set `gate`; report `answers` for the confident part and `review` for the
rest.

- [n8n-nodes-jev](https://github.com/vibe-with-me-tools/n8n-nodes-jev) —
  "a probability for every answer so unsure items can go to review".
- [jev-harness](https://github.com/AntonioCoppe/jev-harness) — confidence gates,
  shadow mode, recipes; the same row-filter job went from **48.9s (CLI) to 1.3s**.
- [jevcal](https://github.com/abhixhek/jevcal) — do not guess thresholds; measure
  them on labelled examples first (our table: `references/questions.md`).

## 5. Re-rank a shortlist

Cheap retrieval/recall first (grep, SQL, embeddings, DOM order), then the model
ranks the 5-20 survivors. Never ask it to search; ask it to choose.

- Official patterns: speculative fan-out, confidence-gated routing, composite
  scoring, intent routing ([docs.typesafe.ai/patterns](https://docs.typesafe.ai/patterns)).
- [jsort](https://github.com/keltokhy/jsort) — sort lines along a plain-English
  dimension by **pairwise** comparisons (use this when score anchors are hard to
  write).
- [jev-bfs](https://github.com/komikat/jev-bfs) — direct ranking of candidate links.

## 6. Score to triage a review list

Run a `score` question per item to rank findings, hypotheses or options; or a noul
per item to filter. This is a *bulk independent judgment*: one state, many
questions, or many states, one question each.

- [claude-jev](https://github.com/buchmark/claude-jev) — scores review findings,
  debug hypotheses and design options.
- [jev-review](https://github.com/thiago-ss/jev-review) and
  [jev-as-a-judge](https://github.com/danielgshea/jev-as-a-judge) — verdicts over a
  produced artifact.
- [jev-organize](https://github.com/nexibeo/jev-organize) — a pile of files →
  classified by department, type, sensitivity, date.

## 7. One GUI step at a time

The model picks **one** action on an indexed element table whose rows already carry
your computed verdict; the host validates and applies it.

- [tsai-sc](https://github.com/phyous/tsai-sc) — real keyboard/mouse control with
  recorded probabilities.
- [heist-one](https://github.com/AbdelStark/heist-one) — "Jev makes typed guard
  judgments while deterministic code owns the world" (browser stealth game).
- Ours: `plugin.decisions.gui-step` +
  [references/gui-actions.md](gui-actions.md). The measured boundary holds: it
  judges among similar candidates, it does not plan a multi-field flow.

## 8. Consensus or abstain

Ask the same question more than once (different seeds/samples, or as separate
questions) and act only on agreement; otherwise abstain and escalate. This is the
cheapest way to make a small model safe for irreversible steps.

- [jev-labs](https://github.com/copyleftdev/jev-labs) — "Never confidently wrong":
  a consensus kernel, 1,680 chaos-tested pharmacy decisions, zero wrong verdicts.
- [typesafe-oracles](https://github.com/trophee-bot/typesafe-oracles) — where a
  typed oracle beats an LLM call, and where it does not.

## 9. Shadow mode: keep score on your own judge

Before a judgment path can act, run it *beside* the existing one and record
(prediction, ground truth). Only promote it when the numbers hold. Two cheap scores:
accuracy at the gate you use, and Brier for noul/score questions.

- [jev-harness](https://github.com/AntonioCoppe/jev-harness) — shadow mode is a
  first-class feature, with recipes and evals.
- [jev-plays-pokemon-red](https://github.com/valentynkit/jev-plays-pokemon-red) —
  code owns the route and the arithmetic, the model only picks at branches, and
  every faint prediction is scored by **Brier against the emulator's RAM state**.
- [tsai-sc](https://github.com/phyous/tsai-sc) — every action probability recorded.
- [jev-capability-atlas](https://github.com/Zaious/jev-capability-atlas) — an
  evidence-based map of when this class of model holds up and where it breaks.

## Where it does not hold up

- **Fine-grained tactics that compound** (chess-like): [Typesafe_chess_eval](https://github.com/AliceRoselia/Typesafe_chess_eval)
  — "the AI isn't doing really well even though chess is not a particularly
  open-ended game". Our own measurement agrees: 2-5 similar candidates are fine,
  planning across heterogeneous options is near chance.
- **Generated text, arithmetic, dates, counting, exact string rules, authorization**
  — code or an LLM, not a decision checkpoint.
- **Anything you cannot enumerate as candidates** — build the candidate list first.
- **Cost-insensitive one-shot work** — if it happens once and latency does not
  matter, a plain LLM call is simpler; the win here is per-item frequency
  ([jev-column-race](https://github.com/goodrahstar/jev-column-race): 4.1× faster,
  7× cheaper on 1,000 labelled rows).

## Related approaches worth knowing

- **Local weights / self-hosted**: [typesafe-local](https://github.com/aabolfazl/typesafe-local),
  [system-one](https://github.com/sgoedecke/system-one),
  [openjev](https://github.com/zhihz/openjev) and the other replicas listed in the
  directory — this is the same idea with your own checkpoint.
- **Visual decisions**: [PocketJev](https://github.com/NullPo-jp/PocketJev) — a
  screenshot becomes the state and the options are candidate descriptions; with our
  tools, describe what you see (or use `computer-use`'s tree/screenshot) and let
  `decide` pick.
- **Routing by judgment**: [jev-model-router](https://github.com/Mandrilsquad1441/jev-model-router),
  [frost](https://github.com/marcus/frost) — "best model and effort for this task"
  as a typed question, which is the same shape as intent routing.
