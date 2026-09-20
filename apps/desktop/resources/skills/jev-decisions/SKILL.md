---
name: jev-decisions
description: "Use when a task needs a fast typed judgment about text or structured state instead of prose: classifying, routing, gating/guardrails, rubric scoring, or checking another model's output — the answer comes back as a choice, a score, or a calibrated yes/no probability. Drives the bundled Jev plugin (plugin.jev.decide / plugin.jev.noul, TypeSafe System One). 用 Jev 做快速结构化判断（分类/路由/闸门/打分/校验）时使用；返回概率与置信度而非文字。"
license: MIT (adapted from TypeSafe AI's typesafe-ai skill)
---

# Jev — typed judgments instead of prose

Jev is TypeSafe's System One decision model: it does not write text, it answers typed
questions about a piece of material and returns **calibrated probabilities**. Fatiao
ships it as a plugin, so you call it as tools — never by writing HTTP code.

| Tool | Parameters (flat) | Returns |
| --- | --- | --- |
| `plugin.jev.decide` | `state`, `questions` (a JSON **string**), optional `model` | `{ model, answers, usage }` |
| `plugin.jev.noul` | `state`, `question`, optional `model` | `{ noul: 0-1, model, usage }` |

If neither tool is in your tool list, the pack is disabled or missing: tell the user to
enable **Jev 判断** in the plugin panel and set the provider + API key on its config page.
Do not try to fake a decision with a chat model instead.

## When to use it

Good fits — narrow, repeatable, boundary-clear judgments:

- classification / routing (which team, which intent, which language)
- guardrails and gates (is this tool call dangerous? should this escalate to a human?)
- rubric scoring on an ordered scale (urgency, quality, frustration)
- verifying a claim or another model's output against evidence
- picking one candidate when code found several possible values

Bad fits: writing or rewriting text, open-ended reasoning, arithmetic, exact lookups, and
anything a deterministic rule already answers. Do not call Jev to rubber-stamp your own
conclusion — judge against the evidence, not against your draft.

## Calling

- `state` is the material to judge: the real text, or a JSON string when the context has
  named parts (ticket, policy, candidates). Send the evidence the judgment needs, nothing
  decorative — `state` plus all questions share a ~64k-token budget.
- One call may carry several **independent** questions over the same state. They run in
  parallel and cannot see each other's answers, so put every premise inside the question
  it belongs to.
- Use `plugin.jev.noul` for a single yes/no gate; use `plugin.jev.decide` when you need
  one-of-a-set, a graded score, or several judgments in one round trip.

## Question design (the usual source of bad answers)

- One narrow, coherent judgment per question. The `instructions` string *is* the question;
  the question id is for you only (it is not sent to the model).
- `choice` — `criteria` is `{ "optionKey": "what this option means" }`. Only the listed
  options can be chosen, so include an `other` / `no_match` option when nothing may fit.
- `score` — `criteria` is an ordered array of 2–10 levels, low to high, each written as a
  concrete situation ("customer is angry and threatening to churn"), never just "medium".
- `noul` — no criteria needed; returns P(yes). Use one noul per condition when several
  conditions may hold at once (refund requested? legal threat? churn risk?). 0.5 means
  even odds, not medium intensity.
- Split dimensions that are useful separately (route vs urgency vs sentiment); do not
  merge two judgments into one question, and do not destroy the relationship you are
  judging.

Example — one call, three judgments:

```json
{
  "route":   { "type": "choice", "instructions": "Which team should handle this ticket?",
               "criteria": { "billing": "payments, refunds, invoices", "bug": "the product is broken", "other": "none of these" } },
  "urgency": { "type": "score",  "instructions": "How urgent is this message?",
               "criteria": ["routine", "should be handled today", "customer is frustrated", "critical, about to churn"] },
  "refund":  { "type": "noul",   "instructions": "Is the customer asking for money back?" }
}
```

## Reading the answers

| Type | Fields |
| --- | --- |
| `choice` | `choice` (winning key), `probabilities` (per option), `confidence` |
| `score` | `score` (fractional), `probabilities` (sparse, per level), `legend`, `confidence` |
| `noul` | `noul` 0–1 |

- `confidence` describes how concentrated the distribution is — **not** the probability of
  being correct. TypeSafe's docs state plainly that confidence 1 does not guarantee a
  correct answer.
- Choose thresholds from the consequences, not from a default: a wrong category is cheap;
  a wrong gate (refund, delete, external message) is not. Low confidence means escalate to
  a person or a larger model, not "retry until it agrees".
- Branch on the typed value directly; report it to the user with its probability when the
  number matters (for example: refund probability 0.16 — the customer complained about a
  duplicate charge but never asked for a refund).

## Validate before you rely on it

- For anything used in a loop, first run 10–30 representative samples with known answers,
  count the disagreements, fix instructions/criteria/thresholds, then re-run. Thresholds
  copied from a blog post are examples, not policy.
- **Chinese is not Jev's primary training language** (the model docs say English performs
  best), so treat Chinese accuracy as unverified until you have tested your own samples
  and wording. The same applies to domain jargon and company-specific names.
- When an answer surprises you, keep the `state` + `questions` that produced it — that is
  what makes a failure attributable (bad criteria vs missing evidence vs service error).

## Errors

- `Jev 调用失败（HTTP 401/403）` — key or provider is wrong: send the user to
  **插件 → Jev 判断 → 配置**.
- `超时` — shrink `state` or raise `timeout-ms` in the plugin config page.
- Validation errors (`400`, `questions.x.criteria …`) are fixed by editing the question,
  never by retrying the same payload.

## Reference

Live docs (use `web.fetch` only when a specific detail matters — do not read them before
every call): `https://docs.typesafe.ai/llms.txt`, then `concepts/system-one.md`,
`primitives/choice.md`, `primitives/noul.md`, `primitives/score.md`, `confidence.md`.

Adapted from TypeSafe AI's official agent skill (MIT — see `LICENSE` in this folder).
