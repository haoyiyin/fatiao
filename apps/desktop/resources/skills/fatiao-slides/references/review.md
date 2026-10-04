# Review — check, render, finalize (the delivery gate)

Static lint answers "did the markup break a rule". It cannot answer "does the page
look right". This file covers the second half: the engine renders every page in the
app's own Chromium, the geometry is measured, and **`deck.finalize` is the only thing
allowed to say "safe to import"**.

```
deck.status → (picker §Style: deck.themes → deck.preview → confirm) → deck.scaffold → write pages
        → deck.check (the static gate, `deck.py check` in the dev oracle)
        → deck.render → deck.finalize → artifact.import
```

Nothing here needs a shell, a Python interpreter or a system browser: the renderer is the
Chromium the app already ships.

---

## 1. Commands

```text
deck.check({ path: "slides.html" })      # static + computed gates, no screenshot
deck.render({ path: "slides.html" })     # screenshot + measure every page -> .review/
deck.finalize({ path: "slides.html" })   # the gate: ok:true = safe to import
```

`deck.render` writes **into the session cwd** by default (`.review/`), never into the skill
folder: the skill directory is not writable at delivery time, and evidence must not leak
between sessions.

A `degraded`/`ok:false` result is a **stop-and-report** (SKILL.md §Hard rule): the engine
could not run, so retrying or falling back to a shell/Python/system browser is wrong.

## 2. What lands in `.review/`

| File | Contents |
|---|---|
| `render.json` | `deckSha`, `canvas`, `createdAt`, `engine`, `findings[]`, and per page: `page`, `file` (relative to `.review/`), `pngSha1`, `pngBytes`, `metrics` (`slideRect`, `blocks[]`, `overflowBlocks[]`, `occupancy{blankBands[],richness}`, `fontsReady`), `findings[]` |
| `pages/page-N.png` | the screenshot you actually look at |

`deck.render` fails closed: the previous evidence is not touched until **every** page has
been screenshotted and measured, so a run that fails on page 3 leaves the old
`pages/page-N.png` and `render.json` exactly as they were and re-running the same call is
always safe.

## 3. What the two tools enforce

`deck.check` runs the static + computed rules (H5 canvas / self-contained refs / inlined
images / no animation, Q1 contrast, Q2 type scale, Q3 diversity–density, the three ported
Q4 content checks, and Q5–Q8 Chinese/Latin typography). `deck.render` re-runs those and
adds the measurements a static pass cannot make: a block that clips its own content or
overflows the canvas, two text blocks overlapping, a hollow card, a blank band that leaves
a page half empty. Every finding carries its rule id plus a suggested fix.

The **exact ported-vs-oracle split** is the table in SKILL.md §Gates and
`references/constraints.md`; night one does not port H1, H2, H3, H4, H6, H7, H8 or
Q9–Q15 (see §7).

## 4. `deck.finalize` — evidence, not verdicts

`deck.finalize` is the delivery gate and it is **evidence-based**:

- every page's PNG must be present and its sha1 must match the one recorded in `render.json`;
- the recorded page list and canvas must match the deck that is on disk;
- no `blocker` or `major` finding may remain in `render.json`.

Editing the deck after a render invalidates the evidence: re-run `deck.render` before
`deck.finalize`. Editing shared CSS (theme tokens, base CSS, a font import) or a page's copy
is the same story — the recorded PNG hashes change, so the old evidence no longer describes
the file.

The old per-page **`record`** semantics ("look at page 3, write a pass/fail verdict") are
**not ported tonight**. `deck.finalize` does not look for, and does not consume, a
`reviews.jsonl`; do not write one. If a page is wrong, fix the page and re-render — the
evidence is the screenshot, not a verdict string.

## 5. Finding categories the renderer proves by itself

| category | trigger | prescription |
|---|---|---|
| page did not render | a page's `section` measured 0×0 | fix the page's hiding rule and re-render — a blank screenshot is never evidence |
| clipped | a box's scroll size exceeds its client size on a non-`visible` axis | shorten the copy, raise the box or lower the font-size — do **not** unlock overflow on `.deck` or `section.slide` |
| out of canvas | an element sits outside the 1920×1080 canvas | move or resize it back inside; `.slide` clips at the edge |
| overlap | two text blocks overlap by more than the tolerance | separate them, or make the page a single-block layout |
| hollow card | a `.card`-classed block covers a large area with no text and no children | put real content in it, drop the border, or delete it |
| blank band | a large empty band sits between text bands on a page with several text blocks | move the groups together, add the missing middle content, or split the page |

The render writes `occupancy` (text blocks, blank bands, richness) into `render.json`
alongside the screenshots, so you can steer on numbered feedback instead of guessing.

Tolerances are tuned to zero false positives on the shipped corpus. If you hit a false
positive, the fix is a real layout change, not a bypass. `deck.finalize` re-derives the
findings from the recorded block measurements, so editing `render.json` to empty a
`findings` list is detected and blocked.

## 6. Self-contained files only

`artifact.import` ships one HTML file and the renderer works from that same content, so
`deck.render` (and `deck.finalize`, as defense in depth) refuses a deck that references a
local file: `<img src>` / `srcset`, an SVG `<image href>`, `<input type=image src>`,
`<video src|poster>`, `<source src|srcset>`, a local `<script src>`, a local
`<link rel=stylesheet>`, a legacy `background=`, a relative `data-logo`, and a CSS
`url()` / local `@import` in a style block or `style=` attribute. Any of these renders as a
broken glyph or an empty box, so the screenshot you approve would not be the artifact.
Inline it as a `data:` URL (the same rule the H5/static gate applies in `deck.check`).

## 7. Not ported tonight (dev/CI oracle only)

These live in the Python tree under `scripts/` and are **not** part of the product path. The old
full-oracle pipeline was `deck.py check → deck.py review render → deck.py review record → deck.py review finalize`,
then the export check; the product replacement for the middle steps is `deck.check → deck.render → deck.finalize`:

- the per-page `record` verdict workflow and `reviews.jsonl`;
- `deck.py review render|record|finalize` as a standalone delivery flow;
- the **export regression** (`deck.py regress`): read an exported `.pptx` back and compare
  every text block against the render measurements (`off-by` / `text-changed` /
  `missing-in-export` / `text-wrap`);
- the human export verdict and `finalize --after-export`;
- the H1, H2, H3, H4, H6, H7, H8 and Q9–Q15 rules listed as "oracle only" in SKILL.md §Gates.

When the deck was exported (PPTX/PDF), the export is **not** covered by tonight's
`deck.finalize`: say so instead of implying the export was regression-checked.

Honest ceiling: the render measurement is the app's Chromium at 1920×1080; an exported
`.pptx` is re-laid out by the viewer's own renderer, so a text-dense page can still re-wrap
after export even when `deck.finalize` returned `ok: true`.
