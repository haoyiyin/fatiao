# Block model — a slide is data, not just markup

> **Oracle-only tonight.** The block-JSON `emit` / `render` commands are dev/CI Python tools;
the product path is the five `deck.*` host tools. This file is the reference shape they map onto.

The fatiao-slides skill does not ask you to hand-write arbitrary HTML/CSS. Each
slide is **one family plus a list of positioned blocks** on a **fixed
1920×1080 canvas**. The HTML you author is one rendering of that data — the
engine also renders block JSON directly, and the block model is a **first-class
output**, not an alternative:

```sh
# HTML -> block JSON (geometry measured by a render state when given)
deck.py emit json deck.html --measured .review/render.json --out deck.json

# block JSON -> HTML (a page with `source` is patched in place; a source-less family page is built from its template)
deck.py render --from-json deck.json --out deck.html
```

The commands are implemented by `scripts/deckjson.py` (`emit` / `render`); the
`deck.py` subcommands are the wired front end. For an untouched document both
directions are lossless except for the page stamp §5 documents, so the JSON can be
the source of truth and HTML the derived artifact, or the other way round.

---

## 1. JSON shape

```jsonc
{
  "version": 2,
  "width": 1920, "height": 1080,
  "theme": "civic-riso",           // 128 themes — store the id, not the file (deck.py themes)
  "shell": { "head": "<!doctype html>…", "tail": "…</html>\n" },  // the document around the pages
  "slides": [
    {
      "id": "s_001",
      "page": 1,                    // data-page; the render writes it back
      "family": "hero-number",      // one of the 37 families, see layouts.md
      "prefix": "\n  ",             // whitespace before the section (round-trip fidelity)
      "source": "<section …>…</section>",  // the emitted markup; a hand-written JSON may omit it
      "blocks": [
        {
          "id": "b_001",
          "kind": "text",          // text | shape | image | table | chart
          "x": 5, "y": 12, "w": 90, "h": 18,   // percent (0–100) of 1920×1080
          "geom_source": "measured",  // measured | inline | unknown
          "lines": ["42%"],        // fallback plain lines (one string per line)
          "paras": [{              // rich text (optional; when present, engine uses it)
            "runs": [
              { "text": "42%", "color": "var(--accent)", "size": 200, "bold": true }
            ],
            "align": "l"          // l | c | r
          }],
          "fill": { "kind": "none" },   // none | solid | gradient | picture
          "line": { "none": true },     // { none:true } or { color, width }
          "geom": "rect"                // rect | roundRect | ellipse
        },
        {
          "id": "b_002",
          "kind": "table",
          "x": 5, "y": 40, "w": 90, "h": 35,
          "lines": [],
          "table": { "rows": 2, "cols": 2, "cells": [["渠道","获客成本"], ["内容投放","¥ 0.41"]] }
        },
        {
          "id": "b_003",
          "kind": "image",
          "x": 5, "y": 10, "w": 42, "h": 55,
          "lines": [],
          "mediaRef": "a1b2c3.png",   // local filename, already base64-inlined
          "alt": "主图占位"
        }
      ]
    }
  ]
}
```

### Field meanings

| field | meaning |
|---|---|
| `version` | schema `2` (current) |
| `width` / `height` | always `1920` / `1080` — the shell in `assets/base.css` (`--deck-w/h`) |
| `theme` | slides-wide theme id detected from the inlined stylesheet. Kept for reference; the CSS itself travels in `shell.head`, so a slide-level `theme` override is not re-resolved by the renderer |
| `slides[].id` | stable id (`s_…`) — not shown in markup; used by the editor for reordering |
| `slides[].page` | the `data-page` number the section carries (written back on render) |
| `slides[].family` | **required**, one of 20 slugs — see `references/layouts.md`. Used for rotation & review. A slide **without** `source` must name a shipped layout slug (any `templates/single-page/<slug>`, or `unknown`) — a typo fails closed instead of rendering an un-laid-out section; a slide with `source` is patched in place, so its family is informational |
| `slides[].prefix` / `shell` | the markup around the sections (`head`/`tail`) and the whitespace before each section — what makes `emit → render` byte-identical |
| `slides[].source` | the emitted markup for this slide. A JSON written by hand may omit it; render then builds the section from the blocks (a contract family from its template). When present, the render patches this markup in place - only changed slot texts are spliced, so extra markup and untouched bytes survive |
| `blocks[].id` | stable id (`b_…`, or the `data-slot` id on a slot family) |
| `blocks[].kind` | `text` (default) / `shape` (fill/line/geom matter) / `image` (`mediaRef`) / `table` (`table`) / `chart` (`chart.series`) |
| `blocks[].x/y/w/h` | **percent 0–100 of the canvas** (`pct = px / total * 100`), same origin as `deckMeasure.ts:MEASURE_JS`. `x=5` means `96px` from the left on a 1920 canvas; `w=90` means `1728px` wide |
| `blocks[].geom_source` | where the geometry came from: `measured` (a `review.py render` state), `inline` (a declared mark: `data-x/y/w/h` or `left/top/width/height` in the inline style), or `unknown` (nothing was measured or declared — the value is `null`, never invented) |
| `blocks[].lines` | fallback plain lines (one entry per visual line). The editor shows this when `paras` is absent |
| `blocks[].paras` | optional rich text. `runs[].text / color(var(--…)) / size(model px on 1280×720) / bold / italic / fill`; `align:l|c|r`. When present it replaces `lines` for rendering. On a slot family the slot fill is text-level: the paragraph text is used but the runs' styling is not carried (the slot's template styling applies); the generic path renders the runs |
| `blocks[].fill` | `shape` only: `{ kind:"none" }` or `{ kind:"solid", color }` or `{ kind:"gradient", stops }` or `{ kind:"picture", mediaRef }` |
| `blocks[].line` | border: `{ none:true }` or `{ color, width }` |
| `blocks[].geom` | `rect` (default) / `roundRect` / `ellipse` (with `rot`/`flipH`/`flipV` for rotation) |
| `blocks[].table` | `kind:table` only: `{ rows, cols, cells: string[][] }` — the emitted table carries the cell data, not just its text |
| `blocks[].chart` | `kind:chart` only: `{ kind:"bars\|trend", label, series:[{label,value}] }` — the numeric data lives here (R10's raw-axis rule reads it) |
| `blocks[].chartLabel` | `kind:chart` only: legacy label field for the placeholder chart (kept for the editor) |
| `blocks[].mediaRef` | `kind:image` only: local filename (already inlined to base64 before export). Emitted **decoded** (entities resolved once, like table cells), so `<img alt="R&amp;D's share">` emits the full `R&D's share` and an edit escapes it once — `&amp;` cannot compound and a `'` inside a double-quoted attribute cannot truncate the value |
| `blocks[].alt` | `kind:image` only: alt text, same decoded-once rule |
| `blocks[].spc` / `latin` / `ea` | advanced text knobs: letter-spacing, latin/CJK font picks — usually not set by hand |
| `blocks[].textFill` | text-level gradient (present in `DeckBlock` but **disabled** under H1 — authoring never emits it) |

---

## 2. Canvas, percents and sizes

- **Canvas:** `1920×1080`. Every coordinate in authoring is a **percent of this canvas**, not a pixel. The runtime scales the whole canvas with `transform:scale(var(--slides-scale))`; the PDF/PPTX pipelines read the canvas at its native size.
- **How percents map to pixels:** `px = pct / 100 * total`. `x:5, w:90` on the x-axis is `96px` from the left, `1728px` wide.
- **How HTML maps back to percents:** Fatiao's export measures every visible block in Chromium at its native canvas size, then `pct = px / total * 100` (`deckMeasure.ts:MEASURE_JS`). An HTML-authored `200px` figure and a JSON-authored `{ size:200 }` measure to the same rect.
- **Type sizes:** `size` in `paras.runs[].size` is **model px on the 1280×720 model canvas** (`DeckModel.width=1280`). The measure shim already does `pxScale = 1280 / canvasW` (1920→0.667), so a 200px figure on the desk records `~133` model px. Don't do this arithmetic by hand when authoring HTML — the engine measures for you.
- **Tokens vs hex:** `color:var(--accent)` is stored as a token in authoring and resolved to `#7aa2f7` by the engine at render/export time. Raw `#[0-9a-f]` is forbidden in authoring (H4).
- **One-line safety:** text that must not wrap gets `white-space:nowrap` + `padding-right:0.12em` in HTML so the substituted CJK font still fits the measured box — equivalently, make the text block slightly wider than its text.

---

## 3. Mapping to the engine's `DeckBlock` / `DeckModel`

Engine model lives in `packages/shared/src/office/model.ts` + `apps/desktop/src/main/artifact/*`:

```
DeckModel { version: 1|2, width:1280, height:720, slides: DeckSlide[] }
DeckSlide { bg, fg, blocks: DeckBlock[] }
DeckBlock { x,y,w,h, lines, color?, size?, latin?, ea?, spc?, textFill?,
            kind?, paras?, mediaRef?, alt?, table?, chartLabel?,
            fill?, line?, geom?, rot?, flipH?, flipV? }
```

| block-model field | engine field | notes |
|---|---|---|
| `x/y/w/h` (pct) | `x/y/w/h` (pct) | identical, no conversion |
| `lines` | `lines` | 1:1 fallback |
| `paras` | `paras` | 1:1 rich text (runs with `text/color/size/bold/italic/fill`) |
| `fill` | `fill` | 1:1 (`none/solid/gradient/picture` + `alpha/alpha2`) |
| `line` | `line` | 1:1 |
| `geom`/`rot`/`flipH`/`flipV` | `geom`/`rot`/`flipH`/`flipV` | shape geometry |
| `table` | `table` | row/col/cells |
| `mediaRef` / `alt` | `mediaRef` / `alt` | image reference (base64-inlined for export) |
| `chartLabel` | `chartLabel` | chart placeholder |
| `spc`/`latin`/`ea`/`textFill` | `spc`/`latin`/`ea`/`textFill` | advanced text — usually omitted in authoring |

**Result:** a block-model document can be **1:1 dropped into the existing `DeckModel` structure** without migrating `DeckModel`. The difference is only the authoring layer — new slides may be generated as block JSON and rendered by the engine's `renderDeck.ts`.

---

## 4. Generation rules (enforced at generation time, not by `lint-deck.py`)

Under the loosened policy these are **strong defaults for generators**; a human hand-editing a single page can deviate. Automated generators should follow them and only break them with an explicit note.

1. **One family per slide.** Every slide declares exactly one `family` (one of the 37 in `references/layouts.md`). The family documents the intent; the blocks implement it.
2. **Family rotation.** The generator must rotate families when building a full slides:
   - consecutive slides **should not share a family** (for programmatic slides you may want to hard-fail on violation; `lint-deck.py` does not check this — it is a generator concern);
   - for 8+ pages, use **≥4 distinct families** across any sliding window of 8;
   - `cover-split` only on page 1; `section-break` at most once per 3–4 pages; `bleed-image` at most once per slides.
3. **One idea per page.** The page heading must be a single claim that can be re-quoted. Sub-blocks are **evidence** (a number, a list ≤4 items, a sparse table 3–6×4, steps ≤5, timeline dots ≤6, roadmap ≤4 lanes × 2–3 items). If there are two claims, split the page.
4. **Density ceilings (GUIDANCE, not lint):**

   | what | ceiling |
   |---|---|
   | `lede` | `≤62ch` |
   | bullet/claim list | `≤4` items |
   | table | `≤6` rows × `4` cols |
   | steps / timeline | `≤5–6` nodes |
   | roadmap | `4` lanes × `2–3` items each |

5. **Numbers carry provenance.** Any page whose family is `hero-number` / `dual-compare` / `compare-weighted` / `table-sparse` must have a **source line** on the same page (`dim` / `mono` note with origin + `n=` + date). The hero number's DOM text is the **final number** (export prints whatever is in the DOM — never `data-to="0"` with JS counting).
6. **Hard rules still apply.** H1–H8 are enforced upstream of any generator (tokens, no gradient-text, export-safe type, the `.deck` canvas, the font whitelist, native chart data, slot-contract capacity). A block model with `#RRGGBB` inside a slide is a lint failure even if the family rotation is perfect.

### How rotation is checked

For automated pipelines: keep a `prev_family` and a window counter.

```js
const FAMILIES = ["cover-split","hero-number","dual-compare","asym-2-1","bleed-image","quote-large",
  "steps-vertical","timeline-h","compare-weighted","terminal","table-sparse","mosaic",
  "roadmap","cta-closing","flow-pipeline","section-break"]; // first 16 of the 37
const WINDOW_MIN_FAMILIES = 4; // per 8 pages

function nextFamily(prev, usedInWindow) {
  let pool = FAMILIES.filter(f => f !== prev);
  // Prefer families not yet used in the current window
  // Cap special families: cover-split only at page 1, bleed-image once per slides,
  // section-break ≤ 1 per 3–4 pages — filter before picking
  return pick(pool, usedInWindow);
}
```

`lint-deck.py` does **not** check rotation — rotation is a **generation concern**. The skill review samples slides visually for family repetition.

---

## 5. Two accepted generation outputs

### A. Block JSON (first-class, generated and consumed by the skill itself)

**Oracle-only tonight** — the product path uses the five `deck.*` tools; the JSON emit/render
commands below live in the dev/CI Python tree. `scripts/deckjson.py` emits the JSON document
described above and renders it back (`deck.py emit json …` and `deck.py render --from-json …`):

```sh
# emit (HTML -> JSON); pass --measured for real DOM geometry from a render state
deck.py emit json deck.html --measured .review/render.json --out deck.json
deck.py emit json deck.html --out deck.json   # inline/decimal geometry only

# render (JSON -> HTML)
deck.py render --from-json deck.json --out deck.html
```

**What geometry means.** A block's `x/y/w/h` is a percent of the canvas, from the
first source that exists in this order: an explicit mark already on the element
(`data-x/y/w/h`, or `left/top/width/height` in its inline style — that is what the
renderer writes), then the DOM measurement in a `review.py render` state, then
`null` (`geom_source:"unknown"`). The order is **per field**, so a block can take
`x/y` from an inline mark and `w/h` from the measurement; a declared mark wins even
when the measurement disagrees (an inline `left:5%` on a block whose layout ignores it
still emits `x:5` with `geom_source:"inline"` — that is what makes a round trip
stable). Nothing is ever invented; run `review.py render` first when you want real
numbers.

**Round-trip contract (verified by `tests/test_deckjson.py`).**

- `html → json → html'` is **byte-identical** for an untouched document whose
  sections already carry `data-page` (anything `assemble_deck.py` produced) and for a
  single-page source with no `data-page` (`templates/single-page/*.html` used on its
  own): the shell, the inter-section whitespace and each section travel in the JSON.
  This covers entity-encoded slot text (`A&nbsp;B`, `a<br/>b`) and markup the family
  contract does not name (an extra `<div class="brand">` on a slot page survives).
  Two deliberate exceptions, both additive and both pinned by
  `tests/test_deckjson.py`:
  - a **multi-page source whose sections have no `data-page`** (e.g. a hand-assembled
    multi-slide file) gets `data-page="N"` stamped on pages 2..N.
    Nothing else changes (text, markup and geometry stay byte-identical; editing one
    page still leaves the others untouched). The stamp exists because the editor's
    filmstrip and `review.py` page slicing address `section[data-page]`, so a render
    without it would produce a deck whose pages cannot be selected.
  - the emit **with `--measured`** records the real measurements in the JSON blocks
    (`geom_source:"measured"`); the renderer is what stamps them onto the elements as
    `data-x/y/w/h` (otherwise a re-emit could not read the geometry back).
- `html → json → html' → json'` has **identical block geometry** (exact float
  equality, no tolerance): an emitted block keeps its marks and a stamped/re-rendered
  page reads them back. This holds for the two families with filled contracts
  (`hero-number`, `asym-2-1`) and for the generic path.
- Measured geometry is matched by **browser DOM index**
  (`slide.querySelectorAll('*')` order), not by source order: a bare `<table><tr>`
  gets the parser's `<tbody>` counted, so the element after the table keeps its own
  rect. (Foster-parented table content and `<template>` bodies are the known
  exceptions; the families produce neither.)
- Editing one slide's `blocks[]` and re-rendering changes **only that page**: a page
  with `source` is patched in place - only the slot texts whose content changed are
  spliced, so untouched copy and non-slot markup stay byte-for-byte - and every other
  section is left untouched. That is the single-slide-refine path (Plus AI insert /
  Gemini per-page refine). `slotfit`'s template copy is the fallback for a JSON with
  no `source` at all. A page that carries `data-slot` elements is addressable only by
  its slot ids: a block whose `id` names no slot of that page is refused with the
  mismatch listed (`render` exits non-zero). Falling through to the positional generic
  patch would rewrite a nested-slot page's wrapper elements and silently delete every
  slot (asym-2-1, cover-split); a page with no slots at all takes the generic patch.
  Only **text** slots are fillable yet (`references/slots.md` reserves
  shape/image/table/chart): an edited non-text slot block (image `mediaRef`, table
  cells, chart series, shape fill) is refused with the block id and both kinds named,
  never accepted by the text-only splice and silently dropped. A geometry edit
  (`x/y/w/h`) on a slot block is applied - the renderer stamps it as `data-x/y/w/h`.
  Slot ids, `data-page`, `class` and `style` values are **entity-decoded** before they
  are read, the way the browser decodes an attribute value (`data-slot="met&#114;ic"`
  names `metric`, `class="sli&#100;e"` is a slide); comment content is not markup (a
  `data-slot` inside `<!-- … -->` neither duplicates a real slot nor swallows a page);
  and an **unclosed** or **nested** `data-slot` element is refused with the slot named
  (`render` exits non-zero) - an unclosed element cannot be spliced and a nested one
  would lose the inner edit, so neither may be accepted and dropped.
- A JSON without `source` (written by hand) still renders: the section is built from
  the blocks, geometry included; a contract family is rebuilt from its template. The
  family must be a shipped layout slug (or the `unknown` sentinel) — `render` exits
  non-zero otherwise, so a typo cannot quietly produce a bare page.
- `alt` / `mediaRef` and table cells are **data**: attributes are parsed as attributes,
  not matched as text - quote-aware (an apostrophe in a double-quoted value is kept,
  a `src=` inside another attribute's value is copy) and HTML5-unquoted values
  (`src=real.png`) are read the way the browser reads them - then entities are decoded
  once and escaped once on the way back. An edited image attribute is rewritten **in
  place**, never duplicated (a duplicate is ignored by the browser's first-wins rule,
  which would make the edit silently void); an untouched one keeps its exact bytes.

- `renderDeck.ts` turns `DeckBlock`s into HTML in the preview (single-page HTML after assembly is one rendering of the same model).
- `pptxOoxml.ts` / `pdf/generate.ts` read the same blocks — no separate export transform.

This is the "controlled block model" decision (c) from the frozen scope — bounded vocabulary, fully reviewable.

### B. HTML that passes the lint (preferred for humans, and valid for generators too)

Emit a single self-contained HTML file satisfying the **editor contract** (`SKILL.md`):

- one `<style>` (base + theme + animations + `@import` webfonts),
- `<script>` runtime at end of body,
- `1920×1080` fixed canvas,
- one `<section class="slide" data-page="n">` per page (or `data-title` when used via `templates/single-page`).

Then run:

```text
deck.check({ path: "slides.html" })   # the product gate; the oracle equivalent is `deck.py check`
```

and fix any H-rule hit. A correctly shaped deck **passes H1–H8 cleanly** and uses only tokens — no raw hex in slide markup. The `templates/single-page/<slug>.html` files are canonical examples of this form.

Either output is accepted for review — JSON is easier to validate structurally, HTML is easier to preview by opening the file in a browser.
