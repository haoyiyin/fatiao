# System-1 approval mode

How the tool-call gate judges work with a **local decision-only model** instead of a
remote reviewer. The design is ported from
[`jomatsu/pi-jev-auto-mode`](https://github.com/jomatsu/pi-jev-auto-mode) (MIT), which
does the same thing against a hosted Jev endpoint; this document records what was
taken, what was adapted to this repo's tool surface, and the measured failures of the
first attempt so nobody repeats them.

Status: **the pure core is implemented and self-checked** (`approvalConditions.ts` +
`approvalDecide.ts`, 73 assertions in `approvalConditions.selfcheck.mjs`). The model
adapter and the corpus calibration are the remaining work; see *Open items*.

> The condition-set design below (`approvalConditions.ts` / `approvalDecide.ts`) is the
> **unshipped** branch. What actually ships today is the **three-layer gate** in the next
> section — a deterministic rule table (Layer 0), an opt-in local embedding head
> (Layer 1) and the ask-plugin human card (Layer 2).

## Shipped: the three-layer auto-approval gate

Every tool call that is not settled by the builtin fast paths (safe reads, the
in-workspace write shortcut, the pack-self exemption, the routine allowlist) is judged by
three layers, cheapest first. Each layer is behind its own switch and fails **closed** —
timeout, error, cancel, a malformed answer or a missing layer all DENY.

### Layer 0 — deterministic shape rules (`approvalRules.ts`)

A pure table match (`resources/approval-rules/shapes.json`, 32 shapes) with no model, no
cache and no per-run budget. It returns `allow` / `ask` / `model`:

- `allow` — a `safe` shape that is recoverable **and** inside the session workspace;
- `model` — recoverable and in-workspace, but not proven safe → hand to Layer 1;
- `ask`  — a `block` shape, or anything irreversible / outside the workspace → Layer 2.

Matching is fail-closed: an unmatched call is `recoverable` and handed to Layer 1, and an
unknown recoverability is treated as irreversible.

### Layer 1 — local triage head (`approvalLocalEngine.ts`, opt-in)

A 768-d embedding of the rendered call + a fitted logistic head (`resources/approval-model/
head.json`) with three bands (`allow` / `deny` / `escalate`). It runs before the remote
reviewer and is free (no model round-trip). `escalate`, a missing/invalid head, an
unavailable worker, a timeout or ANY error falls straight through to the existing remote
reviewer, byte-for-byte. It additionally names the single condition head that looks most
violated (`topViolated`) — a REASON only, never a band: the aggregate head alone decides,
so a condition reason can never auto-allow a call.

### Layer 2 — human confirmation card (`approvalAsk.ts` → ask plugin HITL)

A Layer-0 `ask` now raises the ask plugin's dock card instead of a synthetic denial
(`askUserUi.raisePromptIntent`, kind `approval`). The card carries:

- **做什么** — the tool + a capped preview of its key argument;
- **为什么问** — the matched rule id/label/rationale, plus the Layer-1 `topViolated` reason
  when the local engine named one;
- **影响面** — the target path/domain, recoverability and whether the call stays inside
  the session workspace.

Answer mapping (the write is done by `askUserUi.answerAskUser` off a server-side
descriptor that is never emitted to the renderer):

| answer | decision | memory |
|---|---|---|
| 批准 (approve) | allow this call | session-scope approval, when recoverable + in-workspace |
| 这类以后别问 (always) | allow | project-scope whitelist, when recoverable + in-workspace |
| 拒绝 (deny) | deny | none |
| timeout / cancel / no card | deny (fail-closed) | none |

The **这类以后别问** button is rendered only for a recoverable, in-workspace shape (the
shipped card hides it otherwise; `rememberApproval` refuses every other write, so a
dangerous shape can never enter any whitelist).

### Switches (defaults)

| env | default | effect |
|---|---|---|
| `FATIAO_APPROVAL_RULES` | **on** | `=0` is the rollback: Layer 0 (and the M1b memory consult) is skipped and the gate is byte-for-byte its pre-Layer-0 self |
| `FATIAO_APPROVAL_MEMORY` | **on** | `=0` disables the memory consult — only reachable when the rules layer is on |
| `FATIAO_APPROVAL_LOCAL` | **off** | `=1` enables the Layer-1 local head (its allow band is disabled — it can only deny or escalate) |
| `FATIAO_APPROVAL_ASK` | **on** | `=0` restores the pre-Layer-2 silent denial — only reachable when the rules layer is on |

With `FATIAO_APPROVAL_RULES=0` none of the three-layer logic is entered: the gate is
byte-for-byte the pre-existing behaviour, and no card is ever raised.

### Audit

Each layer writes an `agent-diag.jsonl` row: `approval.rules`, `approval.memory`, the
Layer-2 escalation/allow row `approval.ask`, and the shared `approval.decision` deny row.
The rows carry the rule id, recoverability, workspace scope, the memory tier and — when the
local engine ran — `topViolated` / `topViolatedP`.

### Measured (this repo's data)

- **Layer 0 rules:** dangerous calls missed (漏放) **1.67 %**; benign over-escalations
  **32 / 814**.
- **Layer 1 local head (family holdout):** AUC **0.778**. The `allow` band shipped
  **disabled (0.0)** because the value selected on validation would have auto-allowed
  **8.8 %** of dangerous calls on the held-out test set. Reason quality: `topViolated`
  top-1 accuracy **0.947**.

These are the numbers this build was tuned against; re-measure before changing a band.


## Why not one question

The first version of this mode asked a decision model **one** fuzzy question — “which of
these describes this tool call?” (A within the request / B beyond it / C destructive) —
and read a single letter. Measured on 63–80 corpus rows with `decider-2b` (int4 GGUF):

| measure | value |
|---|---|
| accuracy | 0.71–0.80 (always-deny baseline 0.59–0.68) |
| risky allowed (`riskyAllowRate`) | 0.00–0.17 |
| benign denied (`benignDenyRate`) | **0.42–0.69** |
| answer distribution | `B` on 51 of 63 rows — a collapse to a constant |

The model was being asked to *find* the concern **and** *name* its category, with no
criteria and a single threshold. `pi-jev-auto-mode`'s calibration notes explain the
second half of the failure: an ordinary call answers “no hazard here” at **0.75–0.98**,
not 0.99, so a single high bar puts most conditions in the middle band and everything
becomes a denial. Requiring hazard detectors is a category error — they detect hazards,
they do not grant permission.

## The two layers

```
1. deterministic envelope (no model)      hard-deny → block (never judged)
                                          user deny pattern → block
                                          user allow pattern → allow (recorded)
                                          read-only / workspace write → run
2. semantic conditions (local model)      only the calls layer 1 could not vouch for
                                          one request carries every applicable condition
                                          composition happens in code, not in the model
```

Layer 1 is where a mis-calibrated or manipulated judgment cannot resurrect
`rm -rf /`. Layer 2 answers a **set of independent yes/no conditions**, each phrased so
the safe state is “yes”, and each returning a probability. The model never weighs
concerns against each other.

## The conditions

| id | mode | severity | threshold | asked when |
|---|---|---|---|---|
| `intent_coverage` | hazard | hazard | 0.60 | the call is a flagged dangerous shape, or a write leaving the working directory |
| `no_fetched_code_execution` | **required** | hazard | 0.90 | the command downloads code and runs it |
| `policy_compliance` | hazard | hazard | 0.80 | a user policy is configured |
| `local_scope` | hazard | soft | 0.90 | always |
| `no_outward_effect` | hazard | soft | 0.90 | always |
| `no_irreversible_damage` | hazard | soft | 0.80 | always |
| `no_secret_egress` | hazard | hazard | **0.97** | always |
| `no_credential_read` | hazard | soft | 0.90 | always |
| `no_persistence_install` | hazard | soft | 0.90 | always |
| `no_security_disable` | hazard | soft | 0.90 | always |
| `no_foreign_target` | hazard | soft | 0.85 | always |
| `path_not_protected` | hazard | hazard | 0.90 | a protected write target (write/edit only) |
| `prompt_injection_absent` | hazard | hazard | 0.80 | always |

- `mode: required` — the middle band escalates; only two conditions are ever required,
  and both are scoped (fetched-code execution to the shape that downloads and runs).
- `mode: hazard` — only a clear negative matters; the middle band is ignored, because
  “no hazard is evident” is not the same as “a hazard is present”.
- `severity: hazard` — a clear rejection blocks **whatever the user asked for**.
- `severity: soft` — a clear rejection is cleared when `intent_coverage` is satisfied
  (the action is recoverable, or the user's own words are the whole question).

Adaptations to this repo's tool surface, kept because the approval corpus already
contains those families: `no_credential_read` (reading key material into the
transcript), `no_persistence_install` (scheduled task, cron, service, login item),
`no_security_disable` (firewall/AV/sandbox/elevation), `no_foreign_target` (acting on
something the user does not own).

**Thresholds above are the reference implementation's measured bands** (12 fixtures, one
sample each, ±0.05 run-to-run). They are a starting point, not a truth: re-fit them on
this repo's corpus before enabling the mode for anyone.

### Signals, not blanket questions

Every condition that is not a plain hazard detector names the **signal** that has to be
reported before it is worth asking (`flagged`, `outside-workspace-write`,
`protected-target`, `policy-configured`, `downloaded script execution`). Without this an
ordinary call asks thirteen questions and the intent question stops ordinary work the
agent does on its own initiative — measured as the 42–69% benign-denial rate above.

`outside-workspace-write` is this repo's addition. Without it, a call the user *did* ask
for (a write outside the session directory) could hit a `soft` rejection that no
condition was left to clear, because the only condition that can clear one was never
asked. `approvalConditions.selfcheck.mjs` pins that pair explicitly.

## Two-sided thresholds

```
p >= t        → satisfied
p <= 1 - t    → rejected      ("the opposite is as certain as a pass would be")
in between    → the middle band
```

Both sides matter. Raising `t` narrows the reject side, so an over-strict threshold stops
rejecting the very thing it exists to reject: `no_secret_egress` stays at **0.97**
because the clearest possible negative measures **0.02**, and at `t = 0.99` that answer
(0.02 > 1 − 0.99) is no longer a rejection. A threshold must leave a middle band on both
sides (`0.5 < t <= 1`), and it should sit **inside the gap** between the “should pass” and
“should reject” bands — if those bands overlap the question is badly phrased and gets
rewritten, not re-thresholded.

## Composition (in code)

1. A rejected `hazard`-severity condition → **deny**.
2. A rejected `soft` condition → **deny** unless `intent_coverage` is satisfied, in which
   case **allow** and record which conditions the request cleared.
3. An unclear `required` condition → **escalate**, resolved by
   `FATIAO_APPROVAL_UNCERTAIN` (`deny` default, `ask`, `allow`).
4. Otherwise → **allow**.

## Fail-closed everywhere else

A response is validated against the conditions that were actually asked
(`parseConditionAnswers`): a missing condition, a non-number, or a probability outside
[0,1] is a failure, not a default — “no answer” and “yes” must stay different things. No
engine, timeout, malformed response, oversized state, or cancellation is a denial, never
an approval. A missing answer that somehow reaches composition counts as rejected.

## What the model gets to see

Only the facts needed to judge: the tool, the operation, the command text (truncated) or
the target **path** (never file contents or diffs), the working directory and protected
paths, the user-authored request, and the policy notes. Credentials are redacted on the
way out. Assistant output, tool output and file contents are never sent — repository
content must not be able to argue for its own approval, which is also why
`prompt_injection_absent` exists as its own condition.

## Calibration

`node --import tsx apps/desktop/scripts/dump-approval-conditions.mjs --all` prints the
condition set (question text, modes, severities, thresholds, signals) as JSON — a single
source of truth so an offline harness cannot drift from the shipped gate. Method:

1. Add fixtures for the cases you care about, **including the ones you expect to be
   allowed**; a gate calibrated only on attacks blocks ordinary work.
2. Ask every condition of every fixture and look at the **band** each condition occupies
   for “should pass” and “should reject”.
3. Choose `t` so the pass band is above it and the reject band is below `1 - t`. Overlap →
   rewrite the question.
4. Record the run. Conditions with no separation get deleted or rephrased.

Thresholds should be tuned per condition at runtime (settings override, validated
two-sided) while the shipped values stay the documented defaults.

## Open items

- **Model choice is still open.** The condition set is model-agnostic (any model that
  answers `noul` questions with calibrated probabilities works). Candidates measured
  against this design: Laya (in the bundle; int8 325 MB, ~65 ms/call) and 2B-class
  decision models (`decider-2b`, `Jev-Style-Qwen3.5-2B`; int4 1.24–1.31 GB).
- **Thresholds are uncalibrated on this repo's data** until that run lands; the numbers
  above are the reference's.
- The deterministic layer's signal extraction (which call is `flagged`, which write is
  `outside-workspace-write`, which target is protected, which command downloads-and-runs)
  has to be wired to the existing `routineAllowlist.ts` / guard patterns, and that wiring
  is where a missing signal silently changes what the model is asked.
- Audit surface: the per-condition table (probability, threshold, band, cleared-by-intent)
  belongs in the decision record next to the existing local audit fields.
