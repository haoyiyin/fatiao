# Layouts catalog — 37 families

Every layout lives in `templates/single-page/<slug>.html` as a fully
functional standalone page (1920×1080). Open any file directly in Chrome to
see it working. To compose slides: open the file, copy the
`<section class="slide">…</section>` block into your slides HTML, and replace
the demo copy. Shared CSS is already wired by `deck.html` (`assets/base.css` +
theme + fonts).

Demo copy is intentionally generic — no fake-precise numbers claimed as facts.

`deck.scaffold` plans one family per page from **all 37**, with no repeats, no adjacent
repeats, cover/closing fixed and ≥6 distinct families in the starter. The **theme is picked
separately** — the user chooses a visual-style category and a theme via `deck.themes` /
`deck.preview` (SKILL.md §Style), and the optional **narrative emphasis**
(`data` / `story` / `process` / `compare`) only biases which semantic families lead a body
page. Neither locks the skeleton: the family sequence is composed live by `planPages`, so the
same skin + emphasis still produces a different arrangement per brief. `deck.check`'s **Q3**
gate enforces that diversity on the written deck (no repeated family, no adjacent twins, ≤1
equal-card `.grid` and not on page 2, ≤2 kicker pages, adjacent pages not equally dense).
Keep the plan's families; re-pick when you hand-edit pages.

## The 37

| # | slug | name | family | when to use | anti-example |
|---|---|---|---|---|---|
| 1 | `cover-split` | Split Cover | cover | Opening page only — the slides's thesis | Centred kicker + giant title + four pills; says nothing |
| 2 | `hero-number` | Hero Number | stat | One number that **is** the claim | Three equal KPI cards with one enlarged |
| 3 | `dual-compare` | Dual Compare | compare | Two numbers that only make sense together (before/after, A/B) | Two equal cards side by side like a photocopy |
| 4 | `asym-2-1` | Asymmetric 2:1 | split | Thesis on the left, evidence on the right | Two equal columns with headers + three lines |
| 5 | `bleed-image` | Bleed Image | media | One photo sets the mood — use once per slides | Image on top, title below, like a web screenshot |
| 6 | `quote-large` | Large Quote | quote | A sentence in a human voice that carries the chapter | Quote trapped in a card with equal padding on all sides |
| 7 | `steps-vertical` | Steps Vertical | process | 3–5 linear steps, each with a title + one line | Four cards in a row, flattening a vertical sequence |
| 8 | `timeline-h` | Timeline Horizontal | timeline | 4–6 past events (future goes to *Roadmap*) | Five equal cards in a line, same dot size |
| 9 | `compare-weighted` | Weighted Compare | compare | A/B where the new option gets ~62% visual weight | Equal pros/cons cards pretending neutrality |
| 10 | `terminal` | Terminal | code | 12 lines of code or shell output — never a full file | Pasting the whole file in `code` at 10px |
| 11 | `table-sparse` | Sparse Table | table | 3–6×4 comparison using spacing, not per-cell borders | Every cell bordered and centred like an Excel screenshot |
| 12 | `mosaic` | Mosaic | gallery | 3–6 images where one drives the rhythm, others support | A 3×2 uniform grid, six equal thumbnails |
| 13 | `roadmap` | Roadmap | plan | 4 lanes: NOW / NEXT / LATER / VISION, 2–3 items each | Timeline + four equal cards posing as a roadmap |
| 14 | `cta-closing` | CTA Closing | closing | Last page: verb + price/promise + QR/contact placeholder | Centered "Thank you" with gradient + confetti |
| 15 | `flow-pipeline` | Flow Pipeline | process | 5-stage pipeline, current node enlarged | Five equal cards + icon per node |
| 16 | `section-break` | Section Break | divider | Chapter marker — large folio number + one-line remit | Second cover with full-screen gradient |
| 17 | `chart-bars` | Bars | chart | A handful of quantities against each other; one is the point | Three equal KPI cards; bars whose heights do not match the values |
| 18 | `chart-trend` | Trend | chart | Change over 6–8 periods, with a bend worth naming | A bar chart pretending to be a trend; a line with no axis labels |
| 19 | `matrix-2x2` | Matrix | diagram | A trade-off on two axes; where each option lands | Four equal cards labelled "opportunity/threat" |
| 20 | `stack-layers` | Layers | diagram | Layered architecture and its dependency direction | Boxes nested three deep like a folder tree |
| 21 | `agenda` | Agenda | agenda | A 2–4 topic contents page, the first one owned | An evenly numbered list with no emphasis, or a full slide per topic |
| 22 | `kpi-row` | KPI Row | stat | Several metrics of unequal importance on one baseline | Three/four equal KPI cards with the same box |
| 23 | `funnel` | Funnel | process | Conversion stages that narrow, each with its own count | Bars that do not match the values |
| 24 | `pyramid` | Pyramid | diagram | A hierarchy read bottom-up (tool → process → strategy → goal) | Nested boxes three deep, or a stack with equal widths |
| 25 | `quote-portrait` | Quote Portrait | quote | A sentence in a named person's voice, next to their portrait frame | A quote trapped in an equal-padding card |
| 26 | `timeline-vertical` | Timeline Vertical | timeline | 3–5 past events read top to bottom, present emphasised | A horizontal row of equal cards |
| 27 | `code-diff` | Code Diff | code | One before/after pair of short code or config lines | Two full files side by side |
| 28 | `cover` | Cover | cover | Alternate title page — editorial left column, keeps the title alone | Centred kicker + giant title + four pills |
| 29 | `cta` | CTA | closing | Alternate closer — one verb, one link, no confetti | "Thank you" wallpaper |
| 30 | `table` | Table | table | A dense 5–6×6 table — numbers you need to compare | Every cell bordered and centred like an Excel screenshot |
| 31 | `comparison` | Comparison | compare | Before → after, two leaning columns | Two identical cards pretending to be neutral |
| 32 | `big-quote` | Big Quote | quote | One pull-quote plus its attribution | A quote trapped in an equal-padding card |
| 33 | `mindmap` | Mindmap | diagram | A centre concept with 3–8 branches | Four equal cards labelled "theme/layout/runtime" |
| 34 | `process-steps` | Process Steps | process | 2–4 numbered steps in a horizontal row | A vertical four-card list |
| 35 | `pros-cons` | Pros / Cons | compare | An honest two-column trade-off | A table pretending to be neutral |
| 36 | `todo-checklist` | Checklist | list | A 1–8 item launch checklist with states | Bullets with no state |
| 37 | `gantt` | Gantt | timeline | 1–6 parallel tracks over 12 weeks | A bar chart with no time axis |

**File map** (slug → theme used for the demo render):

`cover-split`→`candy-block`, `hero-number`→`corporate-clean`, `dual-compare`→`editorial-serif`,
`asym-2-1`→`aurora`, `bleed-image`→`minimal-white`, `quote-large`→`swiss-grid`,
`steps-vertical`→`catppuccin-mocha`, `timeline-h`→`blueprint`, `compare-weighted`→`dracula`,
`terminal`→`terminal-green`, `table-sparse`→`arctic-cool`, `mosaic`→`japanese-minimal`,
`roadmap`→`soft-pastel`, `cta-closing`→`catppuccin-latte`, `flow-pipeline`→`pitch-deck-vc`,
`section-break`→`magazine-bold`.

Eighteen of them ship a slot contract, a `data-family` marker and the same house
rules as the rest (1920×1080, token colours only, no animation, no `<link>`/script).


## How to pick

- **Opener** → `cover-split` or `cover`
- **One number** → `hero-number`
- **Two numbers / before-after** → `dual-compare`, `comparison` or `compare-weighted` (equal weight vs. two leaning columns vs. weight toward the new)
- **Claim + proof** → `asym-2-1`
- **Mood photo** → `bleed-image`
- **Human voice** → `quote-large` or `big-quote`
- **Steps / pipeline** → `steps-vertical`, `process-steps` or `flow-pipeline`
- **Past** → `timeline-h` / `timeline`; **Plan over time** → `gantt`; **Future** → `roadmap`
- **N images** → `mosaic` (one big) vs. `bleed-image` (full-bleed single)
- **Table** → `table-sparse` (airy) or `table` (dense)
- **Contents / agenda** → `agenda`
- **Several metrics, unequal** → `kpi-row`
- **Conversion stages** → `funnel`
- **Hierarchy** → `pyramid`
- **Named voice + portrait** → `quote-portrait`
- **Events down the page** → `timeline-vertical`
- **Code** → `terminal` (one block) or `code-diff` (before/after)
- **Trade-off** → `pros-cons`
- **Checklist** → `todo-checklist`
- **Concept map** → `mindmap`
- **Chapter break** → `section-break`
- **Closer** → `cta-closing` or `cta`

## Roles

A role is what a page does in the argument, not what it looks like — the planner (`deck.scaffold`)
picks a family per role (the `emphasis` bias reorders the body-page candidates). `assemble_deck.ROLE_CANDIDATES` is the
machine-readable table; this is the
human one. Every role names **at least two** different families (a role with one family is not a
role, it is a family), so a planner can never fall back to the same page twice.

| role | what the page does | candidate families (best fit first) |
|---|---|---|
| `cover` | opens the deck with the thesis | `cover-split`, `cover` |
| `agenda` | lists what is coming | `agenda`, `roadmap`, `steps-vertical` |
| `claim` | states the one thing to remember | `asym-2-1`, `section-break`, `quote-large`, `dual-compare` |
| `evidence` | proves the claim (table, code, list) | `table-sparse`, `terminal`, `code-diff`, `steps-vertical`, `mosaic`, `table`, `process-steps`, `todo-checklist` |
| `diagram` | draws a relationship | `stack-layers`, `matrix-2x2`, `funnel`, `pyramid`, `chart-trend`, `chart-bars`, `mindmap`, `process-steps` |
| `metric` | one number or several, weighted | `hero-number`, `kpi-row`, `chart-bars`, `chart-trend` |
| `comparison` | holds two things side by side | `dual-compare`, `matrix-2x2`, `table-sparse`, `table`, `pros-cons`, `comparison` |
| `timeline` | orders events in time | `timeline-h`, `timeline-vertical`, `roadmap`, `funnel`, `pyramid`, `gantt` |
| `quote` | a human voice | `quote-large`, `quote-portrait`, `section-break`, `big-quote` |
| `closing` | lands the action | `cta-closing`, `cta`, `quote-large` |

A chapter divider (`section-break`) is deliberately **not** a `cover` or `closing` candidate: its
copy is a chapter remit, so a deck that opens or closes on it has no thesis and no call to action.
`tests/test_slotfit.py` asserts page 1 and the last page of every generated plan are never it.

## Slot contracts (constrained copy)

Eighteen families ship a **slot contract** under `templates/slots/<family>.json`: the text
elements carry `data-slot` ids, each has a copy ceiling, and the dev/CI oracle
(`deck.py fit list|report|validate|counts`) answers whether the copy still fits the box it is
typed into. **Slot capacity (H8) is oracle-only tonight** — `deck.check` does not enforce it, so
keep the copy inside the template's boxes by hand and use the oracle in dev/CI to prove it.
Each contract may also declare `counts` (how many cards/stages/nodes the page carries, with a
min/max/default) and `fixed` (slots that may not be dropped); `deck.py fit counts <family>
counts.json` fails when a length is outside its range.
Contract shape, engine semantics and the fix order: `references/slots.md`.
`deck.py fit list` prints the families that have a contract today.

## Working with images

The `image-*` heritage layouts in this folder use `.img-frame` from `assets/base.css`:

| token | meaning |
|---|---|
| `.img-frame` | frame owns the aspect ratio + crop; `<img>` fills with `object-fit: cover` |
| `.img-frame.contain` | letterbox instead of crop — **use for screenshots/diagrams/logos** |
| `--img-ratio` | frame aspect ratio, default `16/10` |
| `--img-pos` | `object-position`, e.g. `top` |
| `.img-scrim` | bottom gradient so white text stays readable over a photo |
| `.img-cap` | caption line under the frame |
| `.img-tag` | small pill in the frame's top-left corner |

The 16 primary layouts use token fills and empty-frame placeholders so they render
offline. Replace the placeholder with an inline `<img src="data:…">` (4 MB / 24 MB)
before export — the static gate fails a local reference.

## Deprecated (keep, do not use as default)

These layouts remain for compatibility but are **not** part of the 16 and should
not be used as the first page or as a repeating pattern:

| file | why deprecated as a default |
|---|---|
| `kpi-grid.html` | Four equal KPI cards — replaced by the **1 hero + 3 small** pattern; now asymmetric |
| `three-column.html` | Equal `g3` pillars with icons — replaced by the **1.6 : 1** asymmetric split |
| `bullets.html` | Generic card-wrapped list — prefer a purpose-shaped layout (`asym-2-1`, `steps-vertical`) |
| `stat-highlight.html` | Single stat pasted over a gradient panel — prefer `hero-number` (the family with a slot contract and the measured type scale) |
| `image-grid.html` | Uniform bento — prefer `mosaic` (asymmetric) or `bleed-image` |
| `chart-bar.html` / `chart-line.html` / `chart-pie.html` / `chart-radar.html` | Hand-drawn `div` bars/lines — PPTX cannot carry values from them. Prefer the inline SVG charts (`chart-bars`, `chart-trend`) from `references/graphics.md` |
| `code.html` | Generic `pre` — prefer `terminal` for demo copy |
| `thanks.html` | Gradient headline — prefer the editorial `cta-closing` / `cta` closers |

If you must use a deprecated file for a legacy slides, correct the hard violations first:
replace `gradient-text` with `color:var(--accent)`, remove `box-shadow` / `backdrop-filter` duplicates, remove raw hex in slide markup, and fix type with `line-height≥1.15` for `≥48px`.

## Naming / structure conventions

- Each slide is `<section class="slide" data-title="…">` (or `data-page` when used via `assemble_deck.py`).
- Header: `<p class="eyebrow">…</p>` (utility) or `<p class="kicker">…</p>`.
- Titles: `<h1 class="h1">` / `<h2 class="h2">` / `<h3>` / `<h4 class="h4">`.
- Lede: `<p class="lede">…</p>`. Variants: `.dim`, `.dim2`, `.mono`.
- Cards: `<div class="card">` (`card-soft`, `card-outline`, `card-accent`).
- Grids: `.grid.g2` / `.g4` — `.g3` equal thirds is deprecated as a default.
- Families live in `references/blocks.md` — the block model puts one `family` per slide.
