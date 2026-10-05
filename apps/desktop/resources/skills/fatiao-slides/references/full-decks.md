# Full-deck library — retired (history & migration)

`templates/full-decks/` used to hold **53 self-contained multi-slide decks** — one folder per
deck (`index.html` + a `.tpl-<deck>`-scoped `style.css` + `README.md`). **The directory was
removed in lane D13.** A slides is now assembled from the single-page block catalogue
(`templates/single-page/`, 80 blocks) plus a theme (`assets/themes/`, 128) — there is no
whole-deck template to copy any more. This page is the history of where that material went.

## What the 53 decks were

- 34 came from **[beautiful-html-templates](https://github.com/zarazhangrui/beautiful-html-templates)**
  (Zara Zhang, MIT) and 8 from the `html-ppt` corpus (also MIT) — see the upstream table in
  `THIRD-PARTY.md`. The other 11 were authored in-house as generic scenario scaffolds
  (`investor-pitch`, `launch-keynote`, `tech-talk`, `weekly-status`, `course-lesson`, `data-story`,
  `research-brief`, `business-case`, `case-study`, `competitive-teardown`, `roadmap-plan`).

## What they became

Two extractions ran over the corpus (both scripts are kept for the record but refuse cleanly, since
the source is gone):

1. **Skins → themes** (`apps/desktop/scripts/full-deck-skins-to-themes.mjs`, lanes D2/D7).
   Each deck's `style.css` had its `.tpl-*` structural rules stripped and only its palette + type
   + the frozen `--vp-*` language layer kept. **42** of the 53 became themes in `assets/themes/`;
   the other **11 were palette-and-display twins** of an older theme and were dropped — the deck
   pointed at the kept theme (the mapping is in `THIRD-PARTY.md`, the `TWIN_SKINS` table in the
   script, and `references/themes.md`).
2. **Pages → blocks** (`apps/desktop/scripts/extract-full-deck-blocks.mjs`, lane D3 + batches
   DB1–DB6). Every `<section class="slide">` was extracted into a page-order-independent block.
   **26** blocks were authored to cover pages no existing family handled; the catalogue is now
   **80 blocks** (71 primary / 9 heritage). **34** of them carry a
   `sourceDeck` + `sourcePageIndex` provenance stamp in
   `templates/single-page/blocks.index.json`.

Per-deck extraction evidence (page inventory, class outline, suggested vocabulary) is under
`docs/analysis/full-deck-blocks/` — `_index.json` is the roll-up, `<deck>.json` the per-deck detail,
and `sections/` the raw extracted section skeletons.

## Attribution

Deleting the source files does **not** remove the licence obligation. The upstream template → theme
and deck mapping, plus the full MIT text, live in `THIRD-PARTY.md`; the two upstream licences are
`LICENSE.beautiful-html-templates` and `LICENSE.html-ppt` beside this directory. Nothing in the
theme or block catalogue needs to be re-attributed when a deck is rebuilt from them.

## Authoring notes (still true for composed decks)

- Compose from blocks: copy the `<section class="slide">` from `templates/single-page/<slug>.html`,
  or let `deck.py scaffold` plan a page order.
- Block styles live in `assets/base.css` (D13 moved the last 8 templates' inline `<style>` there),
  so a copied section renders correctly without its original `<head>`.
- The shared runtime (`assets/runtime.js`) is inlined into the single output file: it fits the
  canvas to the viewport, keeps `.slide.is-active` in sync with the URL hash `#/N`, and manages the
  progress bar.
- Charts stay native inline `<svg>` built from the data (H7), with the real number in a `<text>`
  node or a `<table>` beside the figure. Do **not** swap them for `chart.js` / `echarts` (or any
  other CDN library): they render to `<canvas>`, which H2 rejects and the export cannot serialize —
  the numbers would reach neither the PDF nor the PPTX.
