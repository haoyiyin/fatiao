# Slot contracts — constrained composition (issue #7 R06)

A layout family used to be a suggestion: the agent opened
`templates/single-page/<family>.html`, copied the `<section>`, and replaced the copy
by hand. Nothing checked that the new copy still fit the box it was typed into, so a
page could overflow — or read as an empty shell — while `lint-deck.py` printed PASS.

A **slot contract** closes that gap. It names the text elements a family exposes, the
maximum copy each one takes, and the fill band the whole page must land in. The engine
(`scripts/slotfit.py`) then answers the questions mechanically:

| call | question |
|---|---|
| `validate(content, family)` | does this copy fit? (`required` / `kind` / `max_chars` / `max_lines` / family fill) |
| `fill(family, content)` | write the copy into a **deep copy of the template section** (verbatim, one slot at a time) |
| `capacity_report(html)` | what does one filled section actually carry, per slot? |
| `capacity_reports(html)` | the same **per page**, for a whole deck: `[{index, family, slots}]` |
| `section_problems(html)` | capacity findings for one filled page, in `validate()`'s rule/severity shapes |
| `deck_problems(html)` | capacity findings per page for a whole deck — the lint seam |
| `slots_listing()` | every contract, for tools and docs |

## The contract

```
templates/slots/<family>.json
```

```json
{
  "family": "hero-number",
  "template": "templates/single-page/hero-number.html",
  "slots": [
    {"id": "metric", "required": true, "kind": "text", "max_chars": 12,
     "max_lines": 1, "role": "metric", "token": "--accent"}
  ],
  "capacity": {"fill_ratio_min": 0.35, "fill_ratio_max": 0.85}
}
```

| key | meaning |
|---|---|
| `id` | the `data-slot="<id>"` attribute in the template. One element per id. |
| `required` | `true` = the page has no meaning without it; a missing value is a **blocker**. |
| `kind` | `text` today (`shape`/`image`/`table`/`chart` are reserved for the R08 block model and are not fillable yet). |
| `max_chars` | character ceiling for the copy, whitespace collapsed. |
| `max_lines` | rendered-line ceiling; a line is estimated at `max_chars // max_lines` characters and every `\n` in the value starts a new line. |
| `role` | what the slot says (`headline` / `metric` / `lede` / `point` / `label` / `value` / `source` / `support` / `eyebrow`). Docs and fix hints use it. |
| `token` | the design token the template styles it with (`--accent`, `--text-3`, …) — documentation, not a second source of truth. |
| `capacity.fill_ratio_min` / `_max` | the family's total copy (chars) over its total capacity must land in this band once every required slot has copy. |

The template keeps the geometry: `data-family="<family>"` on the `<section>`, and
`data-slot="<id>"` on each text element the contract names. **`data-slot` is a pure
addition** — no size, colour or layout attribute may change with it, and `fill()` only
ever splices the text between the open and close tags.

## Engine semantics

- `fill(family, content)` returns a `FillResult` (`.html`, `.degraded`, `.problems`).
  A value that is present replaces that slot's text; an **absent** slot keeps the
  template's placeholder copy. Values accept `"text"` or `{"kind": "text", "text": "…"}`.
  A supplied value is spliced into its own element **verbatim** (HTML-escaped, `\n` →
  `<br>`): copy that contains `{{…}}` is kept as typed — the engine never re-scans the
  inserted text, so nothing is silently deleted and one slot's text can never be pulled
  into another. A blank value — `""`, `"  "` or `{"kind": "text", "text": ""}` —
  counts as absent in both `validate()` and `fill()`.
- **Validation never degrades geometry.** Content that fails still emits the template's
  boxes byte-for-byte; `degraded` is `true` when any `blocker`/`major` problem exists.
  A caller that ignores it gets exactly the template geometry, plus the reasons.
- `capacity_report(html)` takes the family from its `data-family` attribute (or an
  explicit `family=`), and reports `{slot: {chars, lines, est_fill}}`. `est_fill` is
  `chars / max_chars`, so `> 1` means over capacity. It measures **one** section: a
  document with several slot-contract pages raises `ValueError` instead of silently
  merging them by slot id (the later page used to overwrite the earlier). Use
  `capacity_reports(html)` for a per-page report and `deck_problems(html)` for per-page
  findings. Both measure the **emitted markup**: a missing required slot reports the
  placeholder's size, while `validate()` / `section_problems()` name the missing copy as
  the blocker.
- `chars` / `lines` are **contract-derived estimates**, not browser metrics. They gate
  copy length; they are no substitute for a render.

Fix order for an out-of-capacity page — always in this order:

1. **Shrink the type** (keep the boxes; step the type scale down).
2. If it still overflows, **shorten the copy** (the tool prints the ceiling and the
   current count).
3. If the claim genuinely needs the words, **pick a different family**.
4. Resizing the template's boxes is *not* part of this engine — that is how the families
   drifted and overlapping exports came back.

Lint reports capacity problems as `major` (issue #7 R06); the engine's `Problem.rule`
values (`slot.required`, `slot.max_chars`, `slot.max_lines`, `slot.fill_max`, …) are what
a caller maps them from. The mapping is a call, not a reimplementation:

```python
for page in slotfit.deck_problems(deck_html):      # [{section, family, problems}]
    for p in page["problems"]:                     # validate()'s Problem tuples
        severity = p.severity                      # blocker/major fail, minor advises
```

`section` is the 1-based page number the linter already uses, and only pages with
findings appear. `tests/test_slotfit.py` covers the seam; wiring the `lint-deck.py` call
site is the linter's change.

## Reverse-check — no drift

Every contract is checked against its template by `tests/test_slotfit.py`:

- the JSON slot **ids, in order**, equal the `data-slot` elements in the template;
- no duplicate ids; every id has a `data-slot` element and vice versa;
- `required` is a boolean and at least one slot is required;
- every `kind` is known; capacity bounds satisfy `0 ≤ min < max ≤ 1`;
- the **shipped placeholder copy itself validates clean** (the template can never
  advertise a page it cannot fill);
- `fill()` with the placeholder copy round-trips **byte-identical** to the template,
  and a filled section diffs only inside slot text nodes;
- a supplied value comes back **verbatim** (braces kept, no cross-slot interpolation),
  and blank copy means the same thing to `validate()` and `fill()`;
- a filled multi-page deck is reported **page by page** (`deck_problems()` / 
  `capacity_reports()`), never merged by slot id.

## Adding a family

1. Pick the family's template in `templates/single-page/<family>.html`; add
   `data-family="<family>"` to the `<section>` and `data-slot="<id>"` to each text
   element the contract will name. Nothing else in the file may change.
2. Write `templates/slots/<family>.json` with the same ids **in document order**, the
   required set, and honest ceilings measured against the template's own boxes.
3. Check the shipped copy fits: `"$PY" scripts/slotfit.py validate <family> copy.json`
   (or just run `tests/test_slotfit.py`, which does exactly that for every family).
4. Add one test expectation for the family in `tests/test_slotfit.py`.

`"$PY"` is the interpreter `deck.py doctor` prints (`deck.ps1` / `deck.sh` resolve it —
the target machine has no `python` on PATH):

```bash
"$PY" "$SKILL/scripts/slotfit.py" list                        # the contracts, human-readable
"$PY" "$SKILL/scripts/slotfit.py" list --json                 # machine-readable
"$PY" "$SKILL/scripts/slotfit.py" report slides.html          # one page: flat {slot: …}; several: per-page list
"$PY" "$SKILL/scripts/slotfit.py" validate hero-number copy.json
```

Scripts use the same functions instead of re-parsing HTML:

```python
import sys; sys.path.insert(0, "<skill>/scripts")
import slotfit

problems = slotfit.validate({"metric": "12ms", "headline": "冷启动"}, "hero-number")
result = slotfit.fill("hero-number", {"metric": "12ms", "headline": "冷启动"})
if result.degraded:                      # geometry still the template's; problems say why
    ...
open("page.html", "w", encoding="utf-8").write(f'<div class="deck">\n{result.html}\n</div>')
```

The engine reuses `assemble_deck.py`'s `data-slot` regex and section extractor on
purpose: there is exactly one implementation of "what a slot element is", so the
assembler, the linter and this engine cannot disagree.
