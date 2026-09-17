# Block model — a slide is data, not just markup

The fatiao-slides skill no longer asks you to hand-write arbitrary HTML/CSS. Each
slide is **one family plus a list of positioned blocks** on a **fixed
1920×1080 canvas**. The HTML you author is one rendering of that data — the
engine can also render block JSON directly.

---

## 1. JSON shape

```jsonc
{
  "version": 2,
  "width": 1920, "height": 1080,
  "theme": "tokyo-night",           // 36 themes — store the id, not the file
  "slides": [
    {
      "id": "s_001",
      "family": "hero-number",      // one of the 16 families, see layouts.md
      "theme": null,                // null = follow slides theme; string = per-slide override
      "bg": "var(--bg)",           // slide background token (no raw hex)
      "blocks": [
        {
          "id": "b_001",
          "kind": "text",          // text | shape | image | table | chart
          "x": 5, "y": 12, "w": 90, "h": 18,   // percent (0–100) of 1920×1080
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
          "table": { "rows": 4, "cols": 4, "cells": [["渠道","获客成本"], ["内容投放","¥ 0.41"]] }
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
| `theme` | slides-wide theme id; each slide may override it with its own `theme` or inherit `null` |
| `slides[].id` | stable id (`s_…`) — not shown in markup; used by the editor for reordering |
| `slides[].family` | **required**, one of 16 slugs — see `references/layouts.md`. Used for rotation & review |
| `slides[].bg` | `var(--…)` token parsed to `#RRGGBB` by the engine at render time. Raw hex forbidden in authoring |
| `blocks[].id` | stable id (`b_…`) |
| `blocks[].kind` | `text` (default) / `shape` (fill/line/geom matter) / `image` (`mediaRef`) / `table` (`table`) / `chart` (`chartLabel`) |
| `blocks[].x/y/w/h` | **percent 0–100 of the canvas** (`pct = px / total * 100`), same origin as `deckMeasure.ts:MEASURE_JS`. `x=5` means `96px` from the left on a 1920 canvas; `w=90` means `1728px` wide |
| `blocks[].lines` | fallback plain lines (one entry per visual line). The editor shows this when `paras` is absent |
| `blocks[].paras` | optional rich text. `runs[].text / color(var(--…)) / size(model px on 1280×720) / bold / italic / fill`; `align:l|c|r`. When present it replaces `lines` for rendering |
| `blocks[].fill` | `shape` only: `{ kind:"none" }` or `{ kind:"solid", color }` or `{ kind:"gradient", stops }` or `{ kind:"picture", mediaRef }` |
| `blocks[].line` | border: `{ none:true }` or `{ color, width }` |
| `blocks[].geom` | `rect` (default) / `roundRect` / `ellipse` (with `rot`/`flipH`/`flipV` for rotation) |
| `blocks[].table` | `kind:table` only: `{ rows, cols, cells: string[][] }` |
| `blocks[].chartLabel` | `kind:chart` only: label for the placeholder chart |
| `blocks[].mediaRef` | `kind:image` only: local filename (already inlined to base64 before export) |
| `blocks[].alt` | `kind:image` only: alt text |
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

1. **One family per slide.** Every slide declares exactly one `family` (one of the 16 in `references/layouts.md`). The family documents the intent; the blocks implement it.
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
6. **Hard rules still apply.** H1–H4 are enforced upstream of any generator (tokens, no gradient-text, export-safe type). A block model with `#RRGGBB` inside a slide is a lint failure even if the family rotation is perfect.

### How rotation is checked

For automated pipelines: keep a `prev_family` and a window counter.

```js
const FAMILIES = ["cover-split","hero-number","dual-compare","asym-2-1","bleed-image","quote-large",
  "steps-vertical","timeline-h","compare-weighted","terminal","table-sparse","mosaic",
  "roadmap","cta-closing","flow-pipeline","section-break"];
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

### A. Block JSON (preferred for automated generators)

Emit the JSON document described above. The engine can render it directly:

- `renderDeck.ts` turns `DeckBlock`s into HTML in the preview (single-page HTML after assembly is one rendering of the same model).
- `pptxOoxml.ts` / `pdf/generate.ts` read the same blocks — no separate export transform.
- Hand the JSON to the editor or to `assemble_deck.py` (future) as the **source of truth**; HTML is derived.

This is the "controlled block model" decision (c) from the frozen scope — bounded vocabulary, fully reviewable.

### B. HTML that passes the lint (preferred for humans, and valid for generators too)

Emit a single self-contained HTML file satisfying the **editor contract** (`SKILL.md`):

- one `<style>` (base + theme + animations + `@import` webfonts),
- `<script>` runtime at end of body,
- `1920×1080` fixed canvas,
- one `<section class="slide" data-page="n">` per page (or `data-title` when used via `templates/single-page`).

Then run:

```bash
python scripts/lint-deck.py deck.html   # or per-template html
```

and fix any H-rule hit. A correctly shaped slides **passes H1–H4 cleanly** and uses only tokens — no raw hex in slide markup. The `templates/single-page/<slug>.html` files are canonical examples of this form.

Either output is accepted for review — JSON is easier to validate structurally, HTML is easier to preview by opening the file in a browser.
