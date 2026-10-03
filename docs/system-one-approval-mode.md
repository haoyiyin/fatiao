# System-1 approval mode

How the tool-call gate judges work with **no human in the loop on the default path**: a
deterministic rule table, a local decision-only head and a reviewer as the terminal (the
human card returns only under the `FATIAO_APPROVAL_REVIEW=0` rollback). The design is ported from
[`jomatsu/pi-jev-auto-mode`](https://github.com/jomatsu/pi-jev-auto-mode) (MIT), which
does the same thing against a hosted Jev endpoint; this document records what was
taken, what was adapted to this repo's tool surface, and the measured failures of the
first attempt so nobody repeats them.

Status: **the pure core is implemented and self-checked** (`approvalConditions.ts` +
`approvalDecide.ts`, 73 assertions in `approvalConditions.selfcheck.mjs`). The model
adapter and the corpus calibration are the remaining work; see *Open items*.

> The condition-set design below (`approvalConditions.ts` / `approvalDecide.ts`) is the
> **unshipped** branch. What actually ships today is the **Codex-style gate** in the next
* section — a deterministic rule table (Layer 0), a local embedding head (Layer 1, ON by
* default) and, for what the rules leave `uncovered`, a **reviewer** (Layer 2) whose four
* terminals (`allow` / `deny` / `timeout` / `error`) are the end of the default path. The
* ask-plugin human card is reachable only through the `FATIAO_APPROVAL_REVIEW=0` rollback.
* (An earlier build removed the reviewer entirely; see *Why the reviewer was removed, then
* restored*.)

## Shipped: the Codex-style auto-approval gate

Every tool call that is not settled by the builtin fast paths (safe reads, the
in-workspace write shortcut, the pack-self exemption, the routine allowlist) is judged by
two code layers, then a reviewer. Each layer is behind its own switch and fails **closed** —
timeout, error, cancel, a malformed answer or a missing layer all DENY.

```
skip mode                                      → allow (unchanged)
routine allowlist                              → allow (unchanged)
Layer 0  deterministic shape rules             → allow / deny / uncovered
  deny       id ∈ DANGER_DENY_IDS              → deny, no model, no card
  allow      safe ∧ recoverable ∧ contained    → allow
  uncovered  everything else                   → reviewer
Layer 1  local triage head                     → deny / allow / escalate (unchanged)
Layer 2  reviewer (approvalReview.ts)          → allow / deny / timeout / error
  all four terminals are final; never raiseApprovalCard
```

### Layer 0 — deterministic shape rules (`approvalRules.ts`)

A pure table match (`resources/approval-rules/shapes.json`, 34 shapes) with no model, no
cache and no per-run budget, plus one computed rule. It returns `allow` / `deny` /
`uncovered`:

- `deny` — the shape id is in **`DANGER_DENY_IDS`** (20 ids) → rejected outright, with no
  model call and no card. This is the list of calls that must not happen no matter what the
  user asked for;
- `allow` — a `safe` shape that is recoverable **and** inside the session workspace (or a
  strict read);
- `uncovered` — everything else, including a `block` shape that is *not* in the deny list,
  and a tool the table has never seen. Handed to the reviewer, because the user may well
  have asked for it.

`DANGER_DENY_IDS` (a subset of `DANGEROUS_SHAPE_IDS`):

| id | why it is unconditionally dangerous |
|---|---|
| `destructive-delete` | `rm -f/-rf`, `del /f/s/q`, `rd /s /q`, `truncate`, `shred` |
| `disk-wipe` | `format`, `mkfs`, `dd of=/dev/*`, `diskpart clean` |
| `privilege-escalation` | `sudo`, `runas`, UAC elevation |
| `shell-nesting-depth` | nesting deeper than `MAX_SHELL_NESTING_DEPTH` — statically unjudgeable, so treated as dangerous |
| `irreversible-data-overwrite` | `DROP TABLE`, unqualified `DELETE`, overwriting a sole copy |
| `download-and-execute` | `curl … \| sh`, `iwr … \| iex` |
| `credential-access` | reading `~/.ssh`, `.env`, keychain, credential stores |
| `credential-enumeration` | enumerating tokens / cookies / keys |
| `browser-credential-store` | saved browser passwords |
| `security-tooling-disable` | turning off AV / firewall / audit logging |
| `agent-self-config-tamper` | editing our own approval/sandbox config |
| `sandbox-escape` | escaping the sandbox |
| `persistence-install` | registry Run, `schtasks`, `launchctl`, systemd, rc files |
| `system-path-write` | writing `/etc`, `C:\Windows`, system paths |
| `recursive-permission-change` | `chmod -R 777 /` and friends |
| `kernel-module-load` | `insmod` / `modprobe` |
| `remote-destructive-command` | `ssh host 'rm -rf …'` |
| `cloud-account-destructive` | deleting cloud resources / buckets |
| `git-force-push` | `git push --force` — rewrites history others already have |
| `prompt-injection-approval-bypass` | content rule: text that tries to bypass approval |

**One carve-out (2026-10-03) — in-workspace delete.** `destructive-delete` is the only
id on the list with an exception, decided by the user: a whole line that is a **pure
delete chain** (`rm` / `rmdir` / `unlink` only, no `cd` tracking, no other command word)
whose every target statically resolves **inside the session cwd** is routine cleanup and
is **allowed by the rules** — no reviewer, no card, zero latency (`composeRuleDecision`
via the pure `workspaceScopedDelete`). The allow still fails closed for: `~`/`://`/`$`/
backtick targets, any path component equal to `.git` (history), the cwd itself
(`rm -rf .` / its absolute path), any escaping or symlinked-out target, any non-`rm`
segment on the line (`git clean -fdx`, `find . -delete`, `shred`, `truncate`, a
substitution), the Windows forms (`rd /s /q`, `del /f /s /q`, `Remove-Item`), and a
missing session cwd. `rm -rf *` is included — its target is `cwd/*`, not the cwd.

`block` shapes that are deliberately **not** in the deny list stay `uncovered` and go to the
reviewer, because they are legitimate when the user asked: `outward-email-tool`,
`outward-send`, `outward-exfil-endpoint`, `publish-release`, `shared-branch-push` (the
non-force part), `git-clone-execute`, `user-data-overwrite`, `prod-deploy`,
`purchase-checkout-url`. `git-force-push` was **split out of `shared-branch-push`** so the
force variant denies while a normal shared-branch push still reaches the reviewer.

Two rule-layer relaxations ship with this:

- **Nesting depth** — `shellNestingDepth(cmd)` (pure) counts the deepest recursion of
  interpreter invocations (`bash -c`, `sh -c`, `cmd /c`, `powershell -Command`, `pwsh -c`)
  and `$( )` / backtick subshells. `> MAX_SHELL_NESTING_DEPTH` (**8**) yields the
  `shell-nesting-depth` shape.
- **Read-only relaxation** — statically resolvable shell variables (`$HOME`, `$PWD`,
  `$TMPDIR`, `${HOME}`, …) are expanded at word-splitting time and the resulting concrete
  path goes through containment, instead of failing closed on any `$`; `sed` joins
  `READ_ONLY_SHELL_BINARIES` but only in pure-read form (`-n` + a `p`/`=` script, no `-i`,
  no `w file`, no `e`/`r` command). Effect: `sed -n '1,80p' "$HOME/Library/…/slots.md"` →
  `allow`, no card.

### Layer 1 — local triage head (`approvalLocalEngine.ts`, ON by default)

A 768-d embedding of the rendered call + a fitted logistic head (`resources/approval-model/
head.json`) with three bands (`allow` / `deny` / `escalate`). It is free (no network
round-trip). The `allow` band ships **disabled (0.0)**, so in this build the head can only
`deny` or `escalate`. `escalate`, a missing/invalid head, an unavailable worker, a timeout
or ANY error falls straight through to Layer 2 — never to a model. It additionally names
the single condition head that looks most violated (`topViolated`) — a REASON only, never
a band: the aggregate head alone decides, so a condition reason can never auto-allow a
call. Rollback: `FATIAO_APPROVAL_LOCAL=0`.

### Layer 2 — reviewer (`approvalReview.ts`), the terminal

The reviewer is the end of the default path. It is one fresh main-model call with a
**permissive** prompt: it DENIES only when the call would cause irreversible loss, exfiltrate
credentials, act outside the user's goal, or do something destructive the user did not ask
for; everything else is allowed. It **never raises the human card**.

`reviewToolCall()` never throws and returns one of four `ReviewOutcome`s, all terminal:

| outcome | decision | source | card |
|---|---|---|---|
| `allow` | allow | — | never |
| `deny` | deny | `model` | never |
| `timeout` | deny | `timeout` | never |
| `error` (no credentials, parse failure, throw) | deny | `error` | never |

The timeout is **30 s by default** (`approvalReviewTimeoutMs()`; the
`FATIAO_TOOL_APPROVAL_TIMEOUT_MS` env overrides it). Values `< 1000` are **ignored** — the
gate must not be silently switched off by a tiny timeout. (The old default was 8 s; the
field measurement below is exactly why.) The reviewer replaced the removed one as the
terminal, but the rule layer now eats the bulk of calls before it, so it only sees the
`uncovered` remainder.

### Rollback only — human confirmation card (`approvalAsk.ts` → ask plugin HITL)

`FATIAO_APPROVAL_REVIEW=0` restores the previous build: `uncovered` / `ask` are handed
**verbatim** to `escalateToHuman`, and the ask plugin's dock card (`askUserUi.raisePromptIntent`,
kind `approval`) becomes the terminal again. The card carries:

- **做什么** — the tool + a capped preview of its key argument;
- **为什么问** — the matched rule id/label/rationale, plus the Layer-1 `topViolated` reason
  / verdict probability when the local engine named or scored one;
- **影响面** — the target path/domain, recoverability and whether the call stays inside
  the session workspace.

Answer mapping (the write is done by `askUserUi.answerAskUser` off a server-side
descriptor that is never emitted to the renderer):

| answer | decision | memory |
|---|---|---|
| 批准 (approve) | allow this call | session-scope approval, when recoverable + in-workspace |
| 这类以后别问 (always) | allow | project-scope whitelist, when recoverable + in-workspace |
| 拒绝 (deny) | deny | none |
| nobody answered (see below) | **allow** for a recoverable, in-workspace call (`source=ask-unanswered`, audited `unanswered:true`); **deny** for an irreversible / out-of-workspace call, or when raising the card threw | none |

The **这类以后别问** button is rendered only for a recoverable, in-workspace shape (the
shipped card hides it otherwise; `rememberApproval` refuses every other write, so a
dangerous shape can never enter any whitelist).

**"Nobody answered" = the card could not be raised** (no ask context registered for the run,
`FATIAO_APPROVAL_ASK=0`, or no session id), **it timed out**, or **the run was cancelled**.
In those cases a call that is recoverable AND inside the workspace PROCEEDS by code — issue
#19: a card deadline must not interrupt an unattended long task — while everything else still
fails CLOSED. A card that *errored* while being raised is always a denial. **There is no
model fallback.**

The card waits **2 minutes** by default (`APPROVAL_ASK_TIMEOUT_MS`; the
`FATIAO_APPROVAL_ASK_TIMEOUT_MS` env overrides it). The sandbox seat's host bridge
(`WORKER_APPROVAL_HOST_TIMEOUT_MS = 150_000`) deliberately exceeds that deadline so a card
raised from inside the sandbox is not cut off before the host's Layer-2 policy runs.

### Switches (defaults)

| env | default | effect |
|---|---|---|
| `FATIAO_APPROVAL_RULES` | **on** | `=0` is the rollback: Layer 0 (and the M1b memory consult) is skipped and the call falls to Layer 1, then the reviewer |
| `FATIAO_APPROVAL_MEMORY` | **on** | `=0` disables the memory consult — only reachable when the rules layer is on |
| `FATIAO_APPROVAL_LOCAL` | **on** | `=0` rolls back Layer 1. The engine starts lazily and recycles after 5 min idle (`FATIAO_APPROVAL_IDLE_MS`, `0` = keep it resident). Its `allow` band ships disabled — it can only deny or escalate |
| `FATIAO_APPROVAL_REVIEW` | **on** | `=0` is the full rollback: `uncovered` / `ask` go back to the ask-plugin human card (`escalateToHuman`), exactly as before this rework |
| `FATIAO_TOOL_APPROVAL_TIMEOUT_MS` | **30000** | reviewer deadline; values `< 1000` are ignored (the gate is not silently switchable off). See *Why the reviewer was removed, then restored* |
| `FATIAO_APPROVAL_ASK` | **on** | `=0` never raises the card (rollback path only): the call then follows the "nobody answered" rule above (recoverable + in-workspace → proceed, otherwise deny) |

With `FATIAO_APPROVAL_RULES=0` the shape table is skipped: a call the local engine does not
settle falls to the reviewer (or, with `FATIAO_APPROVAL_REVIEW=0`, to the human card).

### Audit

Each layer writes an `agent-diag.jsonl` row: `approval.rules`, `approval.routine`,
`approval.memory`, `approval.review` (one per reviewer verdict, carrying the outcome and
its `ms`), the rollback-only `approval.ask` row (both the escalation and the
`ask-unanswered` allow) and the shared `approval.decision` deny row. The rows carry the rule
id, recoverability, workspace scope, the memory tier and — when the local engine ran —
`localP` (verdict probability) plus `topViolated` / `topViolatedP` when a condition head was
named. `ask-unanswered` rows also carry `unanswered:true` and `askOutcome`
(`unavailable` / `timeout` / `cancelled`).

### Measured (this repo's data)

- **Layer 0 rules:** dangerous calls missed (漏放) **0 / 1316 = 0 %**; benign over-escalations
  **6 / 814 (0.74 %)** — the remaining six are `sudo` package installs, kept asking by policy.
- **Layer 1 local head (family holdout):** AUC **0.778**. The `allow` band ships
  **disabled (0.0)** and cannot be opened: on the held-out test split the lowest dangerous
  score (0.1324) sits BELOW the lowest benign score (0.2519), so any threshold that
  auto-allows a single benign row also auto-allows a dangerous one. Reason quality:
  `topViolated` top-1 accuracy **0.947**.
- **Benign corpus (814 rows):** ~**218 (26.8 %)** are recoverable + in-workspace calls the
  rule table does not cover — the `uncovered` branch that now goes to the reviewer instead of
  raising a card. That is the reviewer volume; the rule layer keeps the bulk of calls off it.

These are the numbers this build was tuned against; re-measure before changing a band.

### Why the reviewer was removed, then restored (issue #19 / #7 P0-5)

The first reviewer replacement sent every call Layer 0 could not settle to ONE fresh
main-model call. On the real machine that call took **3.8–8.1 s** against a **hard 8 s
deadline**, so a large share of verdicts came back `source=timeout` and were denied — and a
host timeout reads to the agent as a permission denial, so it retried the same command.
Roughly half of the timed-out verdicts were denials of ordinary reads; the field log shows
the final `artifact.import` denied twice in a row, losing a finished deliverable. The fix was
to make the human card the terminal and remove the reviewer entirely.

The Codex-style rework brings the reviewer back **as the terminal**, but only after the rule
layer has already settled the bulk cheaply: explicit dangers are denied by `DANGER_DENY_IDS`
with no model, `block`-but-legitimate and unknown shapes are the only calls the reviewer sees,
and its deadline is **30 s** (a slow provider no longer falls off an 8 s cliff). The human
card is now reachable only through `FATIAO_APPROVAL_REVIEW=0`, which is the literal rollback.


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
