# Question design, presets and thresholds

Everything here describes the **local engine**, measured on our own multilingual
probes with `mizchi/laya-multilingual-onnx` (mmBERT-base, 322M, ONNX fp16).
Re-run with `apps/desktop/resources/plugins/decisions/calibrate.py`; the raw
numbers live in `probe_report.md` next to it. The **cloud engine** is a different
model with its own calibration that we have not measured — re-tune thresholds on
your own data before gating on them.

## The three question types

| type | shape | returns | notes |
|---|---|---|---|
| `choice` | `criteria`: object of `{label: meaning}` (or a list of labels) | label + probabilities per label + `confidence` | 2-20 options; meanings are optional but help |
| `score` | `criteria`: ordered list of levels, low → high | `score` = expected level, `legend`, probabilities | ordinal; weakest primitive (3-level probe acc 0.462) |
| `noul` | no criteria | `noul` = P(true) | true/false; most phrasing-sensitive |

Questions are batched: every question about one state is answered in a single
forward pass, so adding a fourth question costs far less than a second call.

## Presets

`presets.json` in the plugin pack holds the wording for `triage`, `email` and
`guard` in `zh`, `zh-hant`, `en`, `ja`, `ko`, `es`, `ru`, `vi`, `ar`. Each
locale has its own wording because the sweep showed native-language instructions
beat English instructions on non-English text (ja/ko/es/ar were the clearest
cases). The plugin falls back to `en` when the requested locale is missing.

Edit `presets.json` (in the pack, or in the app data root copy) to add a
workflow. Keep the wording rules from SKILL.md; they are not stylistic.

## Phrasing: what the sweep showed

Same state (Chinese), same intent, different instruction wording:

| instruction | threat text | calm text |
|---|---|---|
| `Does the user threaten to cancel or leave?` | 0.278 (wrong) | 0.001 |
| `Does the sender intend to cancel their subscription?` | 0.996 | 0.007 |
| `发件人是否有取消订阅的意图？` | 0.996 | 0.046 |
| `客户会取消订阅吗？` | 0.996 | 0.085 |
| `body 是否说明客户将取消或停止使用该服务？` + true/false criteria | 0.991 | **0.795 (false positive)** |

Takeaways: intent forms work, "threaten to" clauses do not, and attaching
true/false criteria to `noul` causes false positives.

State wording matters too — `or we cancel our plan` scored 0.26 where
`or we will cancel our plan` scored 0.97. When a `noul` answer contradicts
obvious evidence, restate the state in the user's own words before concluding
that the model disagrees with the evidence.

## Calibration and thresholds

The multilingual checkpoint ships uncalibrated (`temperature = [1,1,1]`, authors:
"systematically over-confident"). The plugin ships refitted temperatures:

| bucket | n | accuracy | ECE @ T=1 | T | ECE |
|---|---|---|---|---|---|
| `choice:2` | 540 | 0.844 | 0.070 | 1.691 | 0.025 |
| `choice:3-5` | 540 | 0.711 | 0.164 | 2.124 | 0.035 |
| `choice:6-10` | 540 | 0.602 | 0.239 | 2.287 | 0.055 |
| `noul:2` | 1000 | 0.651 | 0.244 | 5.050 | 0.034 |
| `score:3-5` | 1000 | 0.462 | 0.153 | 2.401 | 0.014 |

Accuracy of the answers you would actually act on:

| bucket | gate 0.6 | gate 0.7 | gate 0.8 | gate 0.9 |
|---|---|---|---|---|
| `choice:2` | 91% cov / 0.868 | 79% / 0.911 | 69% / 0.944 | 51% / 0.982 |
| `choice:3-5` | 68% / 0.847 | 59% / 0.887 | 48% / 0.931 | 31% / 0.976 |
| `choice:6-10` | 56% / 0.834 | 46% / 0.864 | 33% / 0.910 | 15% / 0.976 |
| `noul:2` | 66% / 0.725 | 32% / 0.782 | 10% / 0.856 | 1% / 0.714 |
| `score:3-5` | 8% / 0.631 | 2% / 0.722 | — | — |

Set the plugin option `calibration=raw` to use the model's own (over-confident)
probabilities instead — useful when ranking matters more than the absolute
number, since the ranking is unchanged by temperature.

## Per-language accuracy (raw, T=1, probe split)

| lang | choice (18-way, localized names) | score (3-level) |
|---|---|---|
| zh | 0.806 | 0.750 |
| es | 0.750 | 0.767 |
| en | 0.739 | 0.817 |
| ar | 0.739 | 0.683 |
| ja | 0.733 | 0.717 |
| ru | 0.722 | 0.800 |
| zh-hant | 0.706 | 0.650 |
| ko | 0.700 | 0.600 |
| vi | 0.578 | 0.700 |

`choice` here is a deliberately hard 18-way topic task with localized option
names; real routing with 4-6 options scores higher. `vi` is the weakest locale —
review its answers more often. The model covers 100+ languages, but the presets
and this table only cover the nine locales fatiao ships.

## Limits worth remembering

- Text only, 1024 tokens per question (longer states are right-truncated).
- The model does not browse, remember previous calls, or read this conversation.
- `score` is the weakest primitive; prefer `choice` when the rubric is really
  categorical.
- It never authorizes anything: probabilities inform the action, they are not
  the permission for it.
